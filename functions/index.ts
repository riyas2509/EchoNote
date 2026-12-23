/**
 * EchoNote Cloud Functions (Conceptual Design)
 * 
 * These functions handle the heavy lifting asynchronously to ensure
 * the frontend remains responsive.
 */

import 'dotenv/config';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onObjectFinalized } from 'firebase-functions/v2/storage';
import * as admin from 'firebase-admin';
import { GoogleGenAI } from '@google/genai';
import { Resend } from 'resend';
import * as crypto from 'crypto';
import axios from 'axios';
import { db, firebaseConfig, DEFAULT_LOCAL_DEV_BUCKET, KNOWN_PRODUCTION_BUCKET } from '../lib/firebaseAdmin.ts';
import {
  encryptSecret,
  decryptSecret,
  isIntegrationEncryptionConfigured,
  EncryptedPayload
} from '../lib/integrationSecurity.ts';
import {
  assertPurgeGuardAllowsWrite,
  assertRecordingLifecycleWritable,
  assertValidLifecycleId,
  isRecordingPurgeFrozenState,
  isValidLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.ts';

let aiClient: GoogleGenAI | null = null;
function getAiClient(): GoogleGenAI {
  if (aiClient) return aiClient;
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable is required for Gemini AI operations.');
  }
  aiClient = new GoogleGenAI({ apiKey });
  return aiClient;
}

let resendClient: Resend | null = null;
function getResendClient(): Resend {
  if (resendClient) return resendClient;
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('RESEND_API_KEY environment variable is required for email operations.');
  }
  resendClient = new Resend(apiKey);
  return resendClient;
}

const PLAN_LIMITS = {
  free: 60,
  pro: 600,
  team: 1000,
  enterprise: 10000,
};

/**
 * Validates that the event bucket is present and strictly matches the authoritative configured trigger bucket.
 * Rejects mismatches and missing payloads fail-closed before any Storage operations.
 */
export function validateEventBucket(eventBucket: string | undefined | null, authoritativeBucket: string): string {
  const bucket = eventBucket?.trim();
  if (!bucket) {
    throw new Error("[Storage Event Security]: Event payload missing or empty bucket name. Rejecting event before Storage access.");
  }
  if (bucket !== authoritativeBucket) {
    throw new Error(
      `[Storage Event Security]: Event bucket mismatch! Incoming event bucket '${bucket}' does not match authoritative configured bucket '${authoritativeBucket}'. Refusing Storage access.`
    );
  }
  return bucket;
}

export function resolveFunctionsStorageBucket(): string {
  const rawFirebaseStorageBucket = process.env.FIREBASE_STORAGE_BUCKET?.trim();
  const rawStorageBucket = process.env.STORAGE_BUCKET?.trim();
  if (rawStorageBucket && rawFirebaseStorageBucket && rawStorageBucket !== rawFirebaseStorageBucket) {
    throw new Error(
      `[Functions Configuration Error]: Conflicting storage bucket configuration: STORAGE_BUCKET='${rawStorageBucket}' and FIREBASE_STORAGE_BUCKET='${rawFirebaseStorageBucket}' do not match. When both are configured, their values must be identical.`
    );
  }
  const envBucket = rawFirebaseStorageBucket || rawStorageBucket;
  const nodeEnv = process.env.NODE_ENV?.trim();
  const isProduction = nodeEnv === 'production';
  const isStaging = process.env.STAGING_ISOLATION_REQUIRED === 'true' || nodeEnv === 'staging';
  const isTest = nodeEnv === 'test';
  const allowProduction = process.env.ALLOW_PRODUCTION_RESOURCES === 'true';

  const kService = process.env.K_SERVICE?.trim();
  const functionTarget = process.env.FUNCTION_TARGET?.trim();
  const kRevision = process.env.K_REVISION?.trim();
  const isDeployed = Boolean(kService || functionTarget || kRevision);

  const hasEmulator = Boolean(
    process.env.FUNCTIONS_EMULATOR === 'true' ||
    process.env.FIRESTORE_EMULATOR_HOST?.trim() ||
    process.env.FIREBASE_STORAGE_EMULATOR_HOST?.trim()
  );

  // --- 1. Conflicting Environment Checks ---
  if (isProduction && isStaging) {
    throw new Error(
      "[Functions Configuration Error]: Conflicting environment configuration: both production and staging modes are indicated."
    );
  }
  if (allowProduction && isStaging) {
    throw new Error(
      "[Functions Configuration Error]: ALLOW_PRODUCTION_RESOURCES=true cannot be combined with staging mode."
    );
  }
  if (allowProduction && hasEmulator) {
    throw new Error(
      "[Functions Configuration Error]: ALLOW_PRODUCTION_RESOURCES=true cannot be combined with active Firebase emulators."
    );
  }
  if (allowProduction && isTest) {
    throw new Error(
      "[Functions Configuration Error]: ALLOW_PRODUCTION_RESOURCES=true cannot be combined with test mode."
    );
  }
  if (isDeployed && hasEmulator) {
    throw new Error(
      "[Functions Configuration Error]: Deployed Cloud Functions runtime cannot run with local emulator indicators."
    );
  }

  // --- 2. Bucket Provided ---
  if (envBucket) {
    if (isStaging && envBucket === KNOWN_PRODUCTION_BUCKET) {
      throw new Error(`[Functions Configuration Error]: Staging cannot target production bucket '${KNOWN_PRODUCTION_BUCKET}'.`);
    }
    if ((isDeployed || isStaging) && envBucket === DEFAULT_LOCAL_DEV_BUCKET) {
      const runtimeContext = isStaging ? "Staging" : "Deployed Cloud Functions";
      throw new Error(
        `[Functions Configuration Error]: ${runtimeContext} runtime cannot target local development bucket '${DEFAULT_LOCAL_DEV_BUCKET}'. An authoritative non-development bucket must be explicitly configured.`
      );
    }
    if (envBucket === KNOWN_PRODUCTION_BUCKET && (!isProduction || !allowProduction)) {
      throw new Error(
        `[Functions Configuration Error]: Implicit or unauthorized selection of production bucket '${KNOWN_PRODUCTION_BUCKET}' is prohibited in non-production environments.`
      );
    }
    return envBucket;
  }

  // --- 3. Missing Bucket: Staging Mode Priority ---
  if (isStaging) {
    throw new Error(
      "[Functions Configuration Error]: Staging isolation is required, but STORAGE_BUCKET or FIREBASE_STORAGE_BUCKET is missing or empty. Fail-closed: refusing fallback to development bucket in staging mode."
    );
  }

  // --- 4. Missing Bucket: Deployed Runtime Priority ---
  if (isDeployed) {
    const serviceIdentifier = kService || functionTarget || kRevision || "unknown";
    throw new Error(
      `[Functions Configuration Error]: Deployed Cloud Functions runtime detected (identifier: '${serviceIdentifier}'), but STORAGE_BUCKET or FIREBASE_STORAGE_BUCKET is not configured. Fail-closed: refusing fallback to development bucket.`
    );
  }

  // --- 5. Missing Bucket: Production Mode ---
  if (isProduction) {
    if (allowProduction) {
      return KNOWN_PRODUCTION_BUCKET;
    }
    throw new Error("[Functions Configuration Error]: Production mode requires ALLOW_PRODUCTION_RESOURCES=true.");
  }

  // --- 6. Missing Bucket: Genuine Local Emulator Mode ---
  if (hasEmulator) {
    return DEFAULT_LOCAL_DEV_BUCKET;
  }

  // --- 7. Missing Bucket: Local Automated Test Mode ---
  if (isTest) {
    return DEFAULT_LOCAL_DEV_BUCKET;
  }

  // --- 8. Missing Bucket: Local Development Mode ---
  if (nodeEnv === 'development') {
    return DEFAULT_LOCAL_DEV_BUCKET;
  }

  // --- 9. Missing Bucket: Unspecified Mode ---
  throw new Error(
    "[Functions Configuration Error]: STORAGE_BUCKET or FIREBASE_STORAGE_BUCKET must be explicitly configured. Fail-closed: refusing fallback to development bucket in deployed mode."
  );
}

export const STORAGE_BUCKET = resolveFunctionsStorageBucket();

/**
 * Core audio upload processing handler, extracted for testability and transactional fence enforcement.
 */
export async function processAudioUploadEvent(params: {
  dbInstance?: any;
  storageBucket?: string;
  object: { name?: string; bucket?: string; contentType?: string; size?: number | string };
  downloadAudioBytes?: (bucketName: string, filePath: string) => Promise<Buffer>;
  transcribeAudio?: (base64Audio: string, mimeType: string) => Promise<{
    summary?: any;
    actionItems?: any;
    segments?: any;
  }>;
}): Promise<{ processed: boolean; reason?: string; transcriptionId?: string }> {
  const firestoreDb = params.dbInstance ?? db;
  const bucketName = params.storageBucket ?? STORAGE_BUCKET;
  const object = params.object;

  if (!object) {
    console.error("[Storage Event Security]: Event data payload is missing. Rejecting event.");
    return { processed: false, reason: 'MISSING_EVENT_DATA' };
  }

  // Validate event bucket before ANY storage access or status mutation
  validateEventBucket(object.bucket, bucketName);

  const filePath = object.name; // e.g., recordings/{uid}/{recordingId}/{fileName}
  if (!filePath?.startsWith('recordings/')) {
    return { processed: false, reason: 'IGNORED_PATH' };
  }

  const parts = filePath.split('/');
  const uid = parts[1];
  const recordingId = parts[2];
  if (!uid || !recordingId) {
    return { processed: false, reason: 'INVALID_STORAGE_PATH' };
  }

  const recordingRef = firestoreDb.collection('recordings').doc(recordingId);
  const guardRef = firestoreDb.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);
  const usageRef = firestoreDb.collection('usage').doc(uid);

  let capturedLifecycleId: string | undefined;

  try {
    // 0. Check Usage
    const usageDoc = await usageRef.get();
    const usageData = usageDoc?.data?.();
    if (usageData && usageData.minutesUsed >= usageData.monthlyLimit) {
      throw new Error("Monthly usage limit exceeded");
    }

    // 1. Transactionally verify recording exists, has valid lifecycleId, is not frozen, and mark status = 'processing'
    await firestoreDb.runTransaction(async (tx: any) => {
      const [recSnap, guardSnap] = await Promise.all([tx.get(recordingRef), tx.get(guardRef)]);
      const guardData = guardSnap?.exists ? guardSnap.data() : null;
      const recData = recSnap?.exists ? recSnap.data() : null;

      assertPurgeGuardAllowsWrite(guardData, recordingId, recData?.lifecycleId);
      if (!recSnap?.exists || !recData) {
        throw new RecordingLifecycleError(
          'RECORDING_NOT_FOUND',
          `Recording "${recordingId}" does not exist; aborting onAudioUpload.`
        );
      }
      if (recData.lifecycleId === undefined || recData.lifecycleId === null || recData.lifecycleId === '') {
        throw new RecordingLifecycleError(
          'MISSING_LIFECYCLE_ID',
          `Recording "${recordingId}" is missing authoritative lifecycleId; failing closed.`
        );
      }
      const authoritativeLifecycleId = assertValidLifecycleId(
        recData.lifecycleId,
        `recording "${recordingId}"`
      );
      if (isRecordingPurgeFrozenState(recData.purgeState)) {
        throw new RecordingLifecycleError(
          'RECORDING_FROZEN',
          `Recording "${recordingId}" is frozen for deletion (purgeState="${recData.purgeState}").`
        );
      }
      capturedLifecycleId = authoritativeLifecycleId;
      if (typeof tx.update === 'function') {
        tx.update(recordingRef, { status: 'processing' });
      } else {
        tx.set(recordingRef, { status: 'processing' }, { merge: true });
      }
    });

    // 2. Fetch file from Storage using verified authoritative bucket
    const buffer = params.downloadAudioBytes
      ? await params.downloadAudioBytes(bucketName, filePath)
      : (await admin.storage().bucket(bucketName).file(filePath).download())[0];
    const base64Audio = buffer.toString('base64');

    // 3. Call Gemini AI
    let aiOutput: { summary?: any; actionItems?: any; segments?: any };
    if (params.transcribeAudio) {
      aiOutput = await params.transcribeAudio(base64Audio, object.contentType || 'audio/mpeg');
    } else {
      const ai = getAiClient();
      const prompt = `Analyze this audio. Provide a speaker-wise transcript, summary, and action items in JSON format.`;
      const result = await ai.models.generateContent({
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        contents: [
          { inlineData: { data: base64Audio, mimeType: object.contentType || 'audio/mpeg' } },
          { text: prompt }
        ]
      });
      aiOutput = JSON.parse(result.text);
    }

    // 4-6. Atomically re-verify deletion guard & lifecycle before publishing transcription + completion
    const transcriptionId = firestoreDb.collection('transcriptions').doc().id;
    const transcriptionRef = firestoreDb.collection('transcriptions').doc(transcriptionId);

    await firestoreDb.runTransaction(async (tx: any) => {
      const { lifecycleId: verifiedLifecycleId } = await assertRecordingLifecycleWritable(
        tx,
        firestoreDb,
        recordingId,
        capturedLifecycleId
      );

      tx.set(transcriptionRef, {
        transcriptionId,
        recordingId,
        recordingLifecycleId: verifiedLifecycleId,
        userId: uid,
        summary: aiOutput.summary,
        actionItems: aiOutput.actionItems,
        segments: aiOutput.segments,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      const recPatch = {
        status: 'completed',
        duration: object.size
      };
      if (typeof tx.update === 'function') {
        tx.update(recordingRef, recPatch);
      } else {
        tx.set(recordingRef, recPatch, { merge: true });
      }

      tx.set(usageRef, {
        minutesUsed: admin.firestore.FieldValue.increment(1)
      }, { merge: true });
    });

    return { processed: true, transcriptionId };
  } catch (error) {
    if (error instanceof RecordingLifecycleError) {
      console.warn(`[onAudioUpload] Rejected due to lifecycle/freeze guard (${error.code}):`, error.message);
      return { processed: false, reason: error.code };
    }
    console.error("Cloud Function Error:", error);
    // Only record error status if recording still exists and is NOT frozen
    try {
      await firestoreDb.runTransaction(async (tx: any) => {
        const [recSnap, guardSnap] = await Promise.all([tx.get(recordingRef), tx.get(guardRef)]);
        const guardData = guardSnap?.exists ? guardSnap.data() : null;
        const recData = recSnap?.exists ? recSnap.data() : null;
        if (
          guardData ||
          !recSnap?.exists ||
          isRecordingPurgeFrozenState(recData?.purgeState) ||
          !isValidLifecycleId(recData?.lifecycleId) ||
          !capturedLifecycleId ||
          recData.lifecycleId !== capturedLifecycleId
        ) {
          return;
        }
        const errPatch = {
          status: 'error',
          errorMessage: error instanceof Error ? error.message : "Internal processing error"
        };
        if (typeof tx.update === 'function') {
          tx.update(recordingRef, errPatch);
        } else {
          tx.set(recordingRef, errPatch, { merge: true });
        }
      });
    } catch {
      // Never throw from error-status recording
    }
    return { processed: false, reason: error instanceof Error ? error.message : 'INTERNAL_ERROR' };
  }
}

/**
 * Triggered when a new audio file is uploaded to Storage.
 * This is the primary entry point for AI processing.
 */
export const onAudioUpload = onObjectFinalized({ bucket: STORAGE_BUCKET }, async (event) => {
  await processAudioUploadEvent({ object: event.data });
});

// NOTE: All Razorpay payment operations (Subscriptions, Orders, Payment Verification,
// and Webhooks) are authoritatively unified and handled by the Express backend running
// on Google Cloud Run (server.ts). Legacy duplicate Cloud Functions have been retired.

/**
 * API Endpoint: Create Project
 */
export const createProject = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'User must be logged in');

  const { name } = request.data;
  const projectRef = db.collection('projects').doc();
  
  await projectRef.set({
    projectId: projectRef.id,
    name,
    userId: request.auth.uid,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  // Add owner as admin member
  await db.collection('projectMembers').doc(`${request.auth.uid}_${projectRef.id}`).set({
    projectId: projectRef.id,
    userId: request.auth.uid,
    email: request.auth.token.email,
    role: 'admin',
    joinedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  return { projectId: projectRef.id };
});

/**
 * API Endpoint: Send Invitation
 */
export const sendInviteEmail = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'User must be logged in');

  const { email, projectId, role, origin } = request.data;
  
  // Verify inviter is project admin
  const memberRef = db.collection('projectMembers').doc(`${request.auth.uid}_${projectId}`);
  const memberDoc = await memberRef.get();
  if (!memberDoc.exists || memberDoc.data()?.role !== 'admin') {
    throw new HttpsError('permission-denied', 'Only project admins can invite others');
  }

  const inviteRef = db.collection('invitations').doc();
  await inviteRef.set({
    id: inviteRef.id,
    email,
    projectId,
    role,
    status: 'pending',
    invitedBy: request.auth.uid,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  const inviteLink = `${origin}/accept-invite?id=${inviteRef.id}`;

  try {
    const resend = getResendClient();
    await resend.emails.send({
      from: 'EchoNote <invites@echonote.ai>',
      to: [email],
      subject: 'You are invited to collaborate on EchoNote',
      html: `
        <div style="font-family: sans-serif; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
          <h2>Collaboration Invite</h2>
          <p>You have been invited to join a project on EchoNote.</p>
          <p>Click the link below to accept the invitation:</p>
          <a href="${inviteLink}" style="display: inline-block; padding: 10px 20px; background: #000; color: #fff; text-decoration: none; border-radius: 5px;">Accept Invitation</a>
          <p style="margin-top: 20px; font-size: 12px; color: #666;">If you did not expect this, you can safely ignore this email.</p>
        </div>
      `
    });
  } catch (error) {
    console.error("Email Error:", error);
    throw new HttpsError('internal', 'Failed to send invite email');
  }

  return { success: true };
});

/**
 * API Endpoint: Accept Invitation
 */
export const acceptInvite = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'User must be logged in');

  const { inviteId } = request.data;
  const inviteRef = db.collection('invitations').doc(inviteId);
  const inviteDoc = await inviteRef.get();

  if (!inviteDoc.exists) throw new HttpsError('not-found', 'Invitation not found');
  
  const inviteData = inviteDoc.data();
  if (inviteData?.status !== 'pending') throw new HttpsError('failed-precondition', 'Invitation already processed');
  if (inviteData?.email !== request.auth.token.email) throw new HttpsError('permission-denied', 'Email mismatch');

  // 1. Add to projectMembers
  await db.collection('projectMembers').doc(`${request.auth.uid}_${inviteData.projectId}`).set({
    projectId: inviteData.projectId,
    userId: request.auth.uid,
    email: request.auth.token.email,
    role: inviteData.role,
    joinedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  // 2. Update invitation status
  await inviteRef.update({ status: 'accepted' });

  return { projectId: inviteData.projectId };
});

/**
 * Helper to check whether Jira OAuth 2.0 credentials are configured.
 * Rejects undefined, empty, or placeholder values.
 */
export function isJiraOAuthConfigured(): boolean {
  const clientId = process.env.JIRA_CLIENT_ID?.trim();
  const clientSecret = process.env.JIRA_CLIENT_SECRET?.trim();
  const redirectUri = process.env.JIRA_REDIRECT_URI?.trim();

  const isPlaceholder = (val?: string) =>
    !val ||
    val.startsWith('[') ||
    val === 'your_jira_client_id' ||
    val === 'your_jira_client_secret';

  return !isPlaceholder(clientId) && !isPlaceholder(clientSecret) && Boolean(redirectUri);
}

/**
 * API Endpoint: Get Jira Auth URL
 */
export const getJiraAuthUrl = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'User must be logged in');

  const clientId = process.env.JIRA_CLIENT_ID?.trim();
  const redirectUri = process.env.JIRA_REDIRECT_URI?.trim();

  if (!clientId || clientId.startsWith('[') || clientId === 'your_jira_client_id') {
    throw new HttpsError(
      'failed-precondition',
      'Jira integration is not configured. JIRA_CLIENT_ID is missing or unconfigured on the server.'
    );
  }

  if (!redirectUri || redirectUri.startsWith('[')) {
    throw new HttpsError(
      'failed-precondition',
      'Jira integration is not configured. JIRA_REDIRECT_URI is missing or unconfigured on the server.'
    );
  }

  const state = crypto.randomBytes(16).toString('hex');

  // Store state in Firestore to verify later
  await db.collection('jiraStates').doc(request.auth.uid).set({
    state,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  const scopes = [
    'read:jira-work',
    'write:jira-work',
    'read:jira-user',
    'offline_access'
  ].join(' ');

  const authUrl = `https://auth.atlassian.com/authorize?audience=api.atlassian.com&client_id=${encodeURIComponent(clientId)}&scope=${encodeURIComponent(scopes)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&response_type=code&prompt=consent`;

  return { authUrl };
});

/**
 * Helper to safely extract and decrypt a Jira token (access or refresh).
 * If the value is an EncryptedPayload, decrypts it using the versioned keyring.
 * If the value is legacy plaintext string, logs a security warning and returns it
 * without printing the token value.
 * Throws HttpsError if decryption fails or required key version is unavailable.
 */
function resolveJiraToken(rawToken: any, tokenType: 'access' | 'refresh'): string {
  if (!rawToken) {
    throw new HttpsError('failed-precondition', `Jira ${tokenType} token is missing.`);
  }

  // Case 1: Versioned EncryptedPayload
  if (
    typeof rawToken === 'object' &&
    typeof rawToken.ciphertext === 'string' &&
    typeof rawToken.iv === 'string' &&
    typeof rawToken.tag === 'string' &&
    typeof rawToken.keyId === 'string'
  ) {
    try {
      return decryptSecret(rawToken as EncryptedPayload);
    } catch (err: any) {
      console.error(`🔒 Failed to decrypt Jira ${tokenType} token:`, err?.message || 'Decryption error');
      throw new HttpsError(
        'internal',
        `Failed to decrypt stored Jira credentials (${err?.message?.split(':')[0] || 'DECRYPTION_ERROR'}).`
      );
    }
  }

  // Case 2: Legacy Plaintext String (Backward compatibility)
  if (typeof rawToken === 'string') {
    // Audit warning without printing or leaking the raw token
    console.warn(`⚠️ [SECURITY NOTICE] Unencrypted legacy plaintext Jira ${tokenType} token detected in storage. Re-encryption recommended.`);
    return rawToken;
  }

  throw new HttpsError('internal', `Corrupt or unrecognized Jira ${tokenType} token format.`);
}

/**
 * API Endpoint: Exchange Jira Code for Token
 */
export const exchangeJiraCode = onCall({
  secrets: ['INTEGRATION_ENCRYPTION_KEY']
}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'User must be logged in');

  const { code, state } = request.data || {};
  if (!code || typeof code !== 'string' || !state || typeof state !== 'string') {
    throw new HttpsError('invalid-argument', 'Missing or invalid code or state parameter');
  }

  // Fail safely BEFORE calling Atlassian if encryption configuration is missing or invalid
  if (!isIntegrationEncryptionConfigured()) {
    console.error("🔒 Cannot persist Jira credentials: INTEGRATION_ENCRYPTION_KEY is missing or invalid.");
    throw new HttpsError(
      'failed-precondition',
      'Integration credential encryption is not configured on the server. Set INTEGRATION_ENCRYPTION_KEY to persist credentials.'
    );
  }
  
  // Atomically verify and consume OAuth state to prevent replay attacks and race conditions
  const stateRef = db.collection('jiraStates').doc(request.auth.uid);
  await db.runTransaction(async (transaction) => {
    const stateDoc = await transaction.get(stateRef);
    if (!stateDoc.exists || stateDoc.data()?.state !== state) {
      throw new HttpsError('invalid-argument', 'Invalid state parameter');
    }
    // Delete state record atomically upon consumption
    transaction.delete(stateRef);
  });

  // Fail safely BEFORE calling Atlassian if Jira OAuth credentials are unconfigured or placeholder
  if (!isJiraOAuthConfigured()) {
    throw new HttpsError(
      'failed-precondition',
      'Jira integration is not configured. JIRA_CLIENT_ID and JIRA_CLIENT_SECRET must be configured.'
    );
  }

  const clientId = process.env.JIRA_CLIENT_ID?.trim();
  const clientSecret = process.env.JIRA_CLIENT_SECRET?.trim();
  const redirectUri = process.env.JIRA_REDIRECT_URI?.trim();

  try {
    const response = await axios.post('https://auth.atlassian.com/oauth/token', {
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri
    });

    const { access_token, refresh_token, expires_in } = response.data;

    // Encrypt sensitive tokens using versioned AES-256-GCM keyring
    const encryptedAccessToken = encryptSecret(access_token);
    const encryptedRefreshToken = encryptSecret(refresh_token);

    // Store encrypted tokens and non-secret metadata in private userIntegrations collection
    await db.collection('userIntegrations').doc(request.auth.uid).set({
      jira: {
        accessToken: encryptedAccessToken,
        refreshToken: encryptedRefreshToken,
        _secretsEncrypted: true,
        expiresAt: Date.now() + (expires_in * 1000),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }
    }, { merge: true });

    // Get accessible resources (Cloud ID)
    const resourcesResponse = await axios.get('https://api.atlassian.com/oauth/token/accessible-resources', {
      headers: { Authorization: `Bearer ${access_token}` }
    });

    if (resourcesResponse.data && resourcesResponse.data.length > 0) {
      const cloudId = resourcesResponse.data[0].id;
      await db.collection('userIntegrations').doc(request.auth.uid).set({
        jira: { cloudId }
      }, { merge: true });
    }

    return { success: true };
  } catch (error: any) {
    if (error instanceof HttpsError) throw error;
    console.error("Jira Token Exchange Error:", error.response?.data?.error || error.message);
    throw new HttpsError('internal', 'Failed to exchange Jira code');
  }
});

/**
 * API Endpoint: Sync to Jira
 */
export const syncToJira = onCall({
  secrets: ['INTEGRATION_ENCRYPTION_KEY']
}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'User must be logged in');

  const { title, description, projectKey, issueType } = request.data;
  
  const integrationDoc = await db.collection('userIntegrations').doc(request.auth.uid).get();
  const jiraData = integrationDoc.data()?.jira;

  if (!jiraData || !jiraData.accessToken || !jiraData.cloudId) {
    throw new HttpsError('failed-precondition', 'Jira integration not configured');
  }

  // Safely resolve and decrypt access token in server memory only
  let accessToken = resolveJiraToken(jiraData.accessToken, 'access');

  // Refresh token if expired or expiring within 60 seconds
  if (Date.now() >= jiraData.expiresAt - 60000) {
    // Verify encryption is available before attempting refresh
    if (!isIntegrationEncryptionConfigured()) {
      throw new HttpsError(
        'failed-precondition',
        'Cannot refresh Jira token: server integration encryption is not configured.'
      );
    }

    // Verify Jira OAuth credentials are configured before attempting refresh
    if (!isJiraOAuthConfigured()) {
      throw new HttpsError(
        'failed-precondition',
        'Cannot refresh Jira token: Jira OAuth credentials are not configured on the server.'
      );
    }

    const currentRefreshToken = resolveJiraToken(jiraData.refreshToken, 'refresh');

    try {
      const refreshResponse = await axios.post('https://auth.atlassian.com/oauth/token', {
        grant_type: 'refresh_token',
        client_id: process.env.JIRA_CLIENT_ID?.trim(),
        client_secret: process.env.JIRA_CLIENT_SECRET?.trim(),
        refresh_token: currentRefreshToken
      });

      accessToken = refreshResponse.data.access_token;
      const newRefreshToken = refreshResponse.data.refresh_token;

      // Encrypt new tokens before persisting
      const encryptedAccessToken = encryptSecret(accessToken);
      const encryptedRefreshToken = encryptSecret(newRefreshToken);

      await db.collection('userIntegrations').doc(request.auth.uid).set({
        jira: {
          accessToken: encryptedAccessToken,
          refreshToken: encryptedRefreshToken,
          _secretsEncrypted: true,
          expiresAt: Date.now() + (refreshResponse.data.expires_in * 1000),
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }
      }, { merge: true });
    } catch (error: any) {
      if (error instanceof HttpsError) throw error;
      console.error("Jira Token Refresh Error:", error.response?.data?.error || error.message);
      throw new HttpsError('internal', 'Failed to refresh Jira token');
    }
  }

  try {
    const issueResponse = await axios.post(`https://api.atlassian.com/ex/jira/${jiraData.cloudId}/rest/api/3/issue`, {
      fields: {
        project: { key: projectKey || 'PROJ' }, // Default to PROJ if not provided
        summary: title,
        description: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [
                {
                  type: 'text',
                  text: description
                }
              ]
            }
          ]
        },
        issuetype: { name: issueType || 'Task' }
      }
    }, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    });

    return { success: true, issueKey: issueResponse.data.key, issueUrl: `https://${jiraData.cloudId}.atlassian.net/browse/${issueResponse.data.key}` };
  } catch (error: any) {
    console.error("Jira Sync Error:", error.response?.data || error.message);
    throw new HttpsError('internal', 'Failed to create Jira issue');
  }
});
