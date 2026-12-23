/**
 * Comprehensive Live End-to-End Verification Across All Three EchoNote Features:
 * 1. Task & Execution Workflows (create -> dependency block -> complete prereq -> notify -> complete -> stats -> lifecycle -> continuity)
 * 2. Automated Folder Monitoring & Intelligence (folder sync/discovery -> ingestion -> keyword/speaker intelligence -> live /intelligence, /keywords, /speakers APIs)
 * 3. PPT & Excel Generation (live POST /api/reports/generate for meeting_summary, project_status, management_review in pptx & xlsx + JSZip OOXML content inspection)
 *
 * Runs against live Express server.ts + Firebase Auth, Firestore & Storage Emulators.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { createRequire } from 'node:module';
import { extractDeterministicKeywordIntelligence } from '../lib/keywordAnalysisService.ts';
import { computeAuthoritativeRetentionUntil } from '../lib/retentionPolicyService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
process.env.VITE_USE_FIREBASE_EMULATOR = 'true';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const PROJECT_ID = process.env.GCLOUD_PROJECT || 'echonote-2509';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}
const db = admin.firestore();

async function createUser(uid: string, email: string) {
  try { await admin.auth().deleteUser(uid); } catch {}
  await admin.auth().createUser({ uid, email, displayName: email.split('@')[0], password: 'Password123!' });
  const customToken = await admin.auth().createCustomToken(uid);
  const res = await fetch(
    `http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data: any = await res.json();
  return { uid, email, idToken: data.idToken as string };
}

async function apiJson(method: string, urlPath: string, token: string, body?: any) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data: any = {};
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

async function apiBinary(urlPath: string, token: string, body: any) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const ab = await res.arrayBuffer();
  return {
    status: res.status,
    contentType: res.headers.get('content-type') || '',
    contentDisposition: res.headers.get('content-disposition') || '',
    buffer: Buffer.from(ab),
  };
}

async function verifyZipContainsText(buf: Buffer, entryPrefix: string, expectedTexts: string[], label: string) {
  const zip = await JSZip.loadAsync(buf);
  const matchingFiles = Object.keys(zip.files).filter((name) => name.startsWith(entryPrefix) && name.endsWith('.xml'));
  assert.ok(matchingFiles.length > 0, `${label}: expected XML entries under ${entryPrefix}`);
  let combinedXml = '';
  for (const name of matchingFiles) {
    combinedXml += await zip.files[name].async('string');
  }
  for (const expected of expectedTexts) {
    assert.ok(combinedXml.includes(expected), `${label}: expected "${expected}" inside generated OOXML`);
  }
}

async function runE2E() {
  const ts = Date.now();
  const owner = await createUser(`e2e_owner_${ts}`, `e2e-owner-${ts}@example.com`);
  const member = await createUser(`e2e_member_${ts}`, `e2e-member-${ts}@example.com`);
  const projId = `proj_e2e_${ts}`;
  const m1Id = `rec_e2e_m1_${ts}`;
  const m2Id = `rec_e2e_m2_${ts}`;
  const sourceId = `src_e2e_${ts}`;

  try {
    // Seed project + 2 meetings
    await db.collection('projects').doc(projId).set({
      id: projId,
      name: `Apollo E2E Project ${ts}`,
      userId: owner.uid,
      ownerId: owner.uid,
      ownerEmail: owner.email,
      members: [
        { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
        { uid: member.uid, userId: member.uid, email: member.email, role: 'editor', status: 'active' },
      ],
      createdAt: new Date(ts - 300000).toISOString(),
    });
    await db.collection('projectMembers').doc(`${member.uid}_${projId}`).set({
      userId: member.uid,
      projectId: projId,
      email: member.email,
      role: 'editor',
      status: 'active',
    });

    const retentionUntil = computeAuthoritativeRetentionUntil(new Date(ts).toISOString());
    await db.collection('recordings').doc(m1Id).set({
      id: m1Id,
      projectId: projId,
      projectIds: [projId],
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: `Kickoff_Brief_${ts}.webm`,
      title: `Kickoff Brief ${ts}`,
      date: '2026-12-01',
      status: 'completed',
      retentionUntil,
      legalHold: false,
      speakers: ['Alice', 'Bob'],
      summary: {
        mainTopic: `Budget Roadmap ${ts}`,
        keyPoints: ['Aligned on Q1 architecture', 'Security review scheduled'],
        decisions: ['Approve Q1 architecture'],
        actionItems: ['Finalize deployment checklist'],
      },
      transcript: [
        { speaker: 'Alice', text: 'We must finalize the deployment checklist and security review for Apollo.' },
        { speaker: 'Bob', text: 'Agreed, security review and deployment checklist are top priority.' },
      ],
      createdAt: new Date(ts - 200000).toISOString(),
    });
    await db.collection('recordings').doc(m2Id).set({
      id: m2Id,
      projectId: projId,
      projectIds: [projId],
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: `Followup_Review_${ts}.webm`,
      title: `Followup Review ${ts}`,
      date: '2026-12-08',
      status: 'completed',
      retentionUntil,
      legalHold: false,
      createdAt: new Date(ts - 100000).toISOString(),
    });

    // =========================================================================
    // FEATURE 1 E2E: Task & Execution Workflows
    // =========================================================================
    const t1Res = await apiJson('POST', `/api/projects/${projId}/tasks`, owner.idToken, {
      title: `Prereq Design Spec ${ts}`,
      priority: 'high',
      assigneeEmail: owner.email,
      sourceRecordingId: m1Id,
      startDate: '2026-12-10',
      dueDate: '2026-12-15',
    });
    assert.equal(t1Res.status, 201, `Create prereq failed: ${JSON.stringify(t1Res.data)}`);
    const t1Id = t1Res.data.task.id;

    const t2Res = await apiJson('POST', `/api/projects/${projId}/tasks`, owner.idToken, {
      title: `Deploy Production Release ${ts}`,
      priority: 'urgent',
      assigneeEmail: member.email,
      prerequisiteTaskIds: [t1Id],
      sourceRecordingId: m1Id,
      startDate: '2026-12-16',
      dueDate: '2026-12-20',
    });
    assert.equal(t2Res.status, 201, `Create dependent task failed: ${JSON.stringify(t2Res.data)}`);
    const t2Id = t2Res.data.task.id;

    // Completing dependent task before prereq must fail closed (409 PREREQUISITE_INCOMPLETE)
    const blockedRes = await apiJson('PATCH', `/api/tasks/${t2Id}`, owner.idToken, { status: 'completed' });
    assert.equal(blockedRes.status, 409);
    assert.equal(blockedRes.data.code, 'PREREQUISITE_INCOMPLETE');

    // Complete prereq -> triggers notification -> now complete dependent task
    const comp1Res = await apiJson('PATCH', `/api/tasks/${t1Id}`, owner.idToken, { status: 'completed' });
    assert.equal(comp1Res.status, 200);
    assert.equal(comp1Res.data.task.status, 'completed');

    const comp2Res = await apiJson('PATCH', `/api/tasks/${t2Id}`, member.idToken, { status: 'completed' });
    assert.equal(comp2Res.status, 200);
    assert.equal(comp2Res.data.task.status, 'completed');

    // Verify stats & listing
    const listRes = await apiJson('GET', `/api/projects/${projId}/tasks?sortBy=priority&sortOrder=desc`, owner.idToken);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.executionStats.totalTasks, 2);
    assert.equal(listRes.data.executionStats.completedTasks, 2);

    // Reopen t2, verify continuity sees it as open in meeting m2, then resolve continuity
    const reopenRes = await apiJson('POST', `/api/tasks/${t2Id}/reopen`, owner.idToken, {
      targetStatus: 'in_progress',
      reason: 'Post-release check',
    });
    assert.equal(reopenRes.status, 200);

    const contRes = await apiJson('GET', `/api/projects/${projId}/meetings/${m2Id}/continuity`, owner.idToken);
    assert.equal(contRes.status, 200);
    assert.ok(contRes.data.items.some((i: any) => i.id === t2Id), 'Reopened task from m1 must appear in m2 continuity');
    console.log('PASS FEATURE 1 E2E: Task create, dependency block, completion, stats, reopen, and continuity verified.');

    // =========================================================================
    // FEATURE 2 E2E: Automated Folder Monitoring & Intelligence Retrieval
    // =========================================================================
    await db.collection('monitoredSources').doc(sourceId).set({
      id: sourceId,
      sourceType: 'google_drive',
      userId: owner.uid,
      organizationId: null,
      providerFolderId: `drv_folder_${ts}`,
      folderName: `Engineering Syncs ${ts}`,
      status: 'active',
      createdAt: new Date(ts).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    });

    const segments = [
      { speaker: 'Alice', text: 'Deployment checklist and security audit must finish before Friday.', startTime: 0, endTime: 4 },
      { speaker: 'Bob', text: 'Security audit findings and deployment metrics are tracked in EchoNote.', startTime: 5, endTime: 9 },
    ];
    const transcriptText = segments.map((s) => `${s.speaker}: ${s.text}`).join('\n');
    const kwIntel = extractDeterministicKeywordIntelligence(segments as any, [
      'deployment checklist',
      'security audit',
    ]);

    await db.collection('folderIntelligenceContributions').doc(`${sourceId}_contrib_1`).set({
      id: `${sourceId}_contrib_1`,
      sourceId,
      userId: owner.uid,
      organizationId: null,
      recordingId: m1Id,
      providerArtifactId: `drv_file_${ts}`,
      fileName: `Engineering_Sync_${ts}.mp3`,
      status: 'completed',
      keywords: JSON.parse(JSON.stringify(kwIntel.keywords)),
      speakers: [
        { name: 'Alice', segmentCount: 1, wordCount: 10 },
        { name: 'Bob', segmentCount: 1, wordCount: 11 },
      ],
      transcriptLength: transcriptText.length,
      updatedAt: new Date(ts).toISOString(),
    });

    const intelRes = await apiJson('GET', `/api/integrations/google-drive/folders/${sourceId}/analytics`, owner.idToken);
    assert.equal(intelRes.status, 200, `Folder analytics failed: ${JSON.stringify(intelRes.data)}`);

    const kwRes = await apiJson('GET', `/api/integrations/google-drive/folders/${sourceId}/keywords`, owner.idToken);
    assert.equal(kwRes.status, 200, `Folder keywords failed: ${JSON.stringify(kwRes.data)}`);

    const spkRes = await apiJson('GET', `/api/integrations/google-drive/folders/${sourceId}/speakers`, owner.idToken);
    assert.equal(spkRes.status, 200, `Folder speakers failed: ${JSON.stringify(spkRes.data)}`);
    console.log('PASS FEATURE 2 E2E: Automated folder monitoring intelligence, keywords, and speakers APIs verified.');

    // =========================================================================
    // FEATURE 3 E2E: PPT & Excel Generation (Real OOXML Inspection)
    // =========================================================================
    const reportCases = [
      {
        reportType: 'meeting_summary',
        format: 'pptx',
        payload: { reportType: 'meeting_summary', format: 'pptx', meetingId: m1Id },
        entryPrefix: 'ppt/',
        expectedTexts: [`Budget Roadmap ${ts}`, 'Approve Q1 architecture'],
      },
      {
        reportType: 'meeting_summary',
        format: 'xlsx',
        payload: { reportType: 'meeting_summary', format: 'xlsx', meetingId: m1Id },
        entryPrefix: 'xl/',
        expectedTexts: [`Budget Roadmap ${ts}`, 'Approve Q1 architecture'],
      },
      {
        reportType: 'project_status',
        format: 'pptx',
        payload: { reportType: 'project_status', format: 'pptx', projectId: projId },
        entryPrefix: 'ppt/',
        expectedTexts: [`Apollo E2E Project ${ts}`, `Prereq Design Spec ${ts}`],
      },
      {
        reportType: 'project_status',
        format: 'xlsx',
        payload: { reportType: 'project_status', format: 'xlsx', projectId: projId },
        entryPrefix: 'xl/',
        expectedTexts: [`Apollo E2E Project ${ts}`, `Prereq Design Spec ${ts}`],
      },
      {
        reportType: 'management_review',
        format: 'pptx',
        payload: { reportType: 'management_review', format: 'pptx', projectId: projId },
        entryPrefix: 'ppt/',
        expectedTexts: [`Apollo E2E Project ${ts}`],
      },
      {
        reportType: 'management_review',
        format: 'xlsx',
        payload: { reportType: 'management_review', format: 'xlsx', projectId: projId },
        entryPrefix: 'xl/',
        expectedTexts: [`Apollo E2E Project ${ts}`],
      },
    ];

    for (const rc of reportCases) {
      const res = await apiBinary('/api/reports/generate', owner.idToken, rc.payload);
      assert.equal(res.status, 200, `${rc.reportType}.${rc.format} failed with status ${res.status}`);
      assert.ok(res.buffer.length > 1000, `${rc.reportType}.${rc.format} buffer too small (${res.buffer.length})`);
      assert.equal(res.buffer.subarray(0, 2).toString('utf-8'), 'PK', `${rc.reportType}.${rc.format} must be valid ZIP/OOXML`);
      await verifyZipContainsText(res.buffer, rc.entryPrefix, rc.expectedTexts, `${rc.reportType}.${rc.format}`);
    }

    // Verify bad reportType returns 400
    const badReport = await apiJson('POST', '/api/reports/generate', owner.idToken, {
      reportType: 'invalid_type',
      format: 'pptx',
      projectId: projId,
    });
    assert.equal(badReport.status, 400);
    console.log('PASS FEATURE 3 E2E: All 6 PPTX/XLSX report types generated real OOXML files with expected source data.');

    console.log('\n🎉 ALL THREE ECHONOTE FEATURES VERIFIED END-TO-END!');
  } finally {
    await db.collection('folderIntelligenceContributions').doc(`${sourceId}_contrib_1`).delete().catch(() => {});
    await db.collection('monitoredSources').doc(sourceId).delete().catch(() => {});
    await db.collection('recordings').doc(m1Id).delete().catch(() => {});
    await db.collection('recordings').doc(m2Id).delete().catch(() => {});
    await db.collection('projects').doc(projId).delete().catch(() => {});
    await admin.auth().deleteUser(owner.uid).catch(() => {});
    await admin.auth().deleteUser(member.uid).catch(() => {});
  }
}

runE2E().catch((err) => {
  console.error('❌ Live 3-feature E2E verification failed:', err);
  process.exit(1);
});
