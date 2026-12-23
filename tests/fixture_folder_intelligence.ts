/**
 * tests/fixture_folder_intelligence.ts
 *
 * Authoritative publication fixture helper for folder intelligence tests.
 * Seeds all required Firestore documents to satisfy verifyTranscriptPublicationGate:
 * - recording document with activeTranscriptVersion and sourceProvenance
 * - transcriptVersion metadata with published: true, chunkCount, and segmentCount
 * - transcript chunks
 * - ingestionJob document with completed status
 * - transcriptionAttempt document with completed status
 * - monitoredSourceDiscoveries document linking the source and canonical recording
 */

export const DEFAULT_FIXTURE_HASH =
  'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export interface SeedPublishedRecordingFixtureOptions {
  recordingId: string;
  sourceId: string;
  organizationId?: string | null;
  userId?: string;
  version?: number;
  fileName?: string;
  contentHash?: string;
  jobId?: string;
  attemptId?: string;
  published?: boolean;
  chunkCount?: number;
  segmentCount?: number;
  speakers?: string[];
  speakerMap?: Record<string, string>;
  transcript?: Array<{ speaker: string; text: string; startTime: number; endTime: number }>;
  keywordIntelligence?: any;
  discoveryId?: string;
  skipJob?: boolean;
  skipAttempt?: boolean;
  skipVersionMeta?: boolean;
  skipChunks?: boolean;
  skipDiscovery?: boolean;
  corruptChunk?: boolean;
  mismatchedTenantInJob?: boolean;
}

export function seedPublishedRecordingFixture(
  db: any,
  options: SeedPublishedRecordingFixtureOptions
) {
  const version = options.version ?? 1;
  const jobId = options.jobId ?? `job_${options.recordingId}_v${version}`;
  const attemptId = options.attemptId ?? `att_${options.recordingId}_v${version}`;
  const hash = options.contentHash ?? DEFAULT_FIXTURE_HASH;
  const orgId = options.organizationId !== undefined ? options.organizationId : 'org_test';
  const userId = options.userId ?? 'user_test';
  const sourceId = options.sourceId;
  const providerArtifactId = `art_${options.recordingId}`;
  const published = options.published ?? true;
  const chunkCount = options.chunkCount ?? 1;
  const defaultTranscript = [
    { speaker: 'Speaker 1', text: 'First segment of discussion.', startTime: 0, endTime: 5 },
    { speaker: 'Speaker 1', text: 'Second segment discussing launch.', startTime: 5, endTime: 10 },
  ];
  const transcript = options.transcript || defaultTranscript;
  const segmentCount = options.segmentCount ?? transcript.length;
  const discoveryId = options.discoveryId ?? `disc_${options.recordingId}`;

  const recording: any = {
    id: options.recordingId,
    userId,
    organizationId: orgId,
    fileName: options.fileName || `${options.recordingId}.mp3`,
    status: 'completed',
    activeTranscriptVersion: version,
    contentHash: hash,
    jobId,
    transcriptionAttemptId: attemptId,
    speakers: options.speakers || ['Speaker 1'],
    speakerMap: options.speakerMap || { 'Speaker 1': 'Alice' },
    transcript,
    keywordIntelligence: options.keywordIntelligence
      ? {
          ...options.keywordIntelligence,
          transcriptVersion: 'transcriptVersion' in options.keywordIntelligence ? options.keywordIntelligence.transcriptVersion : version,
          contentHash: 'contentHash' in options.keywordIntelligence ? options.keywordIntelligence.contentHash : hash,
        }
      : undefined,
    sourceProvenance: {
      sourceId,
      providerArtifactId,
      discoveryId,
    },
  };

  db.docs.set(`recordings/${options.recordingId}`, recording);

  if (!options.skipVersionMeta) {
    db.docs.set(`recordings/${options.recordingId}/transcriptVersions/${version}`, {
      version,
      recordingId: options.recordingId,
      jobId,
      transcriptionAttemptId: attemptId,
      contentHash: hash,
      published,
      chunkCount,
      segmentCount,
    });
  }

  if (!options.skipChunks) {
    for (let i = 0; i < chunkCount; i++) {
      const chunkData: any = {
        recordingId: options.recordingId,
        version,
        chunkIndex: options.corruptChunk && i === 0 ? 999 : i,
        segmentCount: transcript.length,
        segments: transcript,
      };
      db.docs.set(
        `recordings/${options.recordingId}/transcriptVersions/${version}/chunks/${i}`,
        chunkData
      );
    }
  }

  if (!options.skipJob) {
    db.docs.set(`ingestionJobs/${jobId}`, {
      id: jobId,
      organizationId: options.mismatchedTenantInJob ? 'org_foreign_other' : orgId,
      userId: options.mismatchedTenantInJob ? 'user_foreign_other' : userId,
      recordingId: options.recordingId,
      contentHash: hash,
      status: 'completed',
      activeAttemptId: attemptId,
      attempts: [
        {
          id: attemptId,
          status: 'completed',
          recordingId: options.recordingId,
          jobId,
        },
      ],
    });
  }

  if (!options.skipAttempt) {
    db.docs.set(`transcriptionAttempts/${attemptId}`, {
      id: attemptId,
      jobId,
      recordingId: options.recordingId,
      organizationId: orgId,
      userId,
      status: 'completed',
      contentHash: hash,
    });
  }

  if (!options.skipDiscovery) {
    db.docs.set(`monitoredSourceDiscoveries/${discoveryId}`, {
      id: discoveryId,
      sourceId,
      organizationId: orgId,
      userId,
      providerArtifactId,
      providerRevision: '1',
      fileName: recording.fileName,
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: new Date().toISOString(),
      discoveredAt: new Date().toISOString(),
      canonicalRecordingId: options.recordingId,
      recordingId: options.recordingId,
      status: 'completed',
      updatedAt: new Date().toISOString(),
    });
  }

  return recording;
}
