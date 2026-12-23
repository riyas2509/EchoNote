import type {
  ManagementReviewData,
  MeetingReportData,
  ProjectReportData,
  ReportConfidenceLevel,
  ReportDataCompleteness,
  ReportEvidenceLocator,
  ReportEvidenceSourceType,
  ReportInsightClassification,
  ReportInsightEvidence,
  ReportMetricPopulation,
  ReportProvenanceMetadata,
  ReportReportingContext,
} from '../types.ts';
import {
  isActiveTask,
  isFulfilledCompleted,
  isTerminalResolution,
} from './executionMetrics.ts';
import type { ResolvedTranscriptSegmentMeta } from './meetingReportTranscript.ts';

const VALID_CLASSIFICATIONS = new Set<ReportInsightClassification>([
  'recorded_fact',
  'recorded_statement',
  'previously_generated_ai_content',
  'deterministic_finding',
  'ai_interpretation',
  'static_template',
]);

const VALID_SOURCE_TYPES = new Set<ReportEvidenceSourceType>([
  'task',
  'recording',
  'transcript_segment',
  'execution_signal',
  'risk_evaluation',
  'metric_aggregation',
]);

const VALID_CONFIDENCE = new Set<ReportConfidenceLevel>(['high', 'medium', 'low']);
const VALID_COMPLETENESS = new Set<ReportDataCompleteness>(['complete', 'partial', 'empty']);

export interface AuthorizedEvidenceScope {
  projectIds: Iterable<string>;
  recordingIds: Iterable<string>;
  taskIds: Iterable<string>;
  taskProjectMap?: Record<string, string>;
  /**
   * Authoritative execution-signal IDs resolved from authorized parent sources.
   * Until Phase 5C implements a real signal scope resolver, omit this so arbitrary
   * execution_signal locators fail closed.
   */
  executionSignalIds?: Iterable<string>;
  /**
   * Authoritative risk-evaluation IDs resolved from authorized parent sources.
   * Until Phase 5C implements a real risk scope resolver, omit this so arbitrary
   * risk_evaluation locators fail closed.
   */
  riskEvaluationIds?: Iterable<string>;
}

export interface ExpectedMetricPopulationCheck {
  evaluatedTaskIds: string[];
  matchingTaskIds: string[];
  excludedTaskIds: string[];
  numerator: number;
  denominator: number;
  isTruncated: boolean;
  taskProjectMap?: Record<string, string>;
}

export interface EvidenceValidationOptions {
  authorizedScope: AuthorizedEvidenceScope;
  transcriptTotalSegments?: number;
  knownSegmentIds?: Iterable<string>;
  transcriptSegments?: ResolvedTranscriptSegmentMeta[];
  activeTranscriptVersion?: number;
  expectedPopulations?: Record<string, ExpectedMetricPopulationCheck>;
  verifiedDecisionsByRecording?: Record<string, string[]>;
}

export interface EvidenceValidationResult {
  status: 'valid' | 'valid_with_limitations' | 'invalid';
  errors: string[];
  warnings: string[];
}

export interface ProvenanceValidationResult {
  status: 'valid' | 'valid_with_limitations' | 'invalid';
  errors: string[];
  warnings: string[];
  itemResults: EvidenceValidationResult[];
}

export function isInternalProvenanceCaptureEnabled(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (env.NODE_ENV !== 'test') return null;
  if (env.LOCAL_EMULATOR_MODE !== 'true') return null;
  const dir = (env.ECHONOTE_INTERNAL_PROVENANCE_CAPTURE_DIR || '').trim();
  return dir || null;
}

function isValidDateString(value?: string): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return !Number.isNaN(Date.parse(trimmed));
}

function normalizeIdSet(values: Iterable<string> | undefined): Set<string> | null {
  if (!values || typeof (values as any)[Symbol.iterator] !== 'function') {
    return null;
  }
  const set = new Set<string>();
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) {
      set.add(v.trim());
    }
  }
  return set;
}

function hasDuplicateIds(ids: string[]): boolean {
  return new Set(ids).size !== ids.length;
}

function setsEqual(a: string[], b: string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) {
    if (!sb.has(x)) return false;
  }
  return true;
}

export function buildTaskProjectMap(
  tasks: Array<{ id: string; projectId?: string }>,
  defaultProjectId?: string
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const t of tasks) {
    const pid = typeof t.projectId === 'string' && t.projectId.trim()
      ? t.projectId.trim()
      : (defaultProjectId && defaultProjectId.trim() ? defaultProjectId.trim() : '');
    if (t.id && pid) {
      map[t.id] = pid;
    }
  }
  return map;
}

export function validateReportingContext(ctx: ReportReportingContext): string[] {
  const errors: string[] = [];
  if (!ctx || typeof ctx !== 'object') {
    return ['Missing reportingContext object.'];
  }
  if (!ctx.evidenceDate || Number.isNaN(Date.parse(ctx.evidenceDate))) {
    errors.push('Invalid or missing reportingContext.evidenceDate.');
  }
  const start = ctx.reportingPeriod?.startDate;
  const end = ctx.reportingPeriod?.endDate;
  if (!isValidDateString(start) || !isValidDateString(end)) {
    errors.push('Malformed reportingPeriod startDate or endDate.');
  } else if (start && end && Date.parse(start) > Date.parse(end)) {
    errors.push('Inconsistent reportingPeriod: startDate is after endDate.');
  }
  if (typeof ctx.isTruncated !== 'boolean') {
    errors.push('reportingContext.isTruncated must be a boolean.');
  }
  if (!Array.isArray(ctx.missingCategories)) {
    errors.push('reportingContext.missingCategories must be an array.');
  }
  if (!Array.isArray(ctx.limitations)) {
    errors.push('reportingContext.limitations must be an array.');
  }
  return errors;
}

function validateSourcePopulation(
  pop: ReportMetricPopulation | undefined,
  item: ReportInsightEvidence,
  authorizedProjects: Set<string>,
  authorizedTasks: Set<string>,
  authorizedRecordings: Set<string>,
  authTaskProjectMap?: Record<string, string>,
  expected?: ExpectedMetricPopulationCheck
): string[] {
  const errors: string[] = [];
  if (!pop || typeof pop !== 'object') {
    errors.push(`Deterministic finding "${item.insightId}" is missing structured sourcePopulation.`);
    return errors;
  }
  if (!Array.isArray(pop.sourceProjectIds) || pop.sourceProjectIds.length === 0) {
    errors.push(`Deterministic finding "${item.insightId}" sourcePopulation.sourceProjectIds must be non-empty.`);
  } else {
    if (hasDuplicateIds(pop.sourceProjectIds)) {
      errors.push(`Deterministic finding "${item.insightId}" sourcePopulation.sourceProjectIds contains duplicates.`);
    }
    for (const pid of pop.sourceProjectIds) {
      if (typeof pid !== 'string' || !pid.trim() || !authorizedProjects.has(pid.trim())) {
        errors.push(`Deterministic finding "${item.insightId}" references unauthorized project "${String(pid)}" in sourcePopulation.`);
      }
    }
  }

  const checkTaskArray = (arr: string[] | undefined, field: string, required: boolean): string[] => {
    if (!Array.isArray(arr)) {
      if (required) {
        errors.push(`Deterministic finding "${item.insightId}" sourcePopulation.${field} must be an array.`);
      }
      return [];
    }
    if (hasDuplicateIds(arr)) {
      errors.push(`Deterministic finding "${item.insightId}" sourcePopulation.${field} contains duplicate task IDs.`);
    }
    for (const tid of arr) {
      if (typeof tid !== 'string' || !tid.trim() || !authorizedTasks.has(tid.trim())) {
        errors.push(`Deterministic finding "${item.insightId}" references unauthorized task "${String(tid)}" in ${field}.`);
      }
    }
    return arr;
  };

  const evaluated = checkTaskArray(pop.evaluatedTaskIds, 'evaluatedTaskIds', true);
  const matching = checkTaskArray(pop.matchingTaskIds, 'matchingTaskIds', true);
  checkTaskArray(pop.contributingTaskIds, 'contributingTaskIds', true);
  const excluded = checkTaskArray(pop.excludedTaskIds, 'excludedTaskIds', false);

  // Every matching task must be in the evaluated denominator
  const evaluatedSet = new Set(evaluated);
  for (const mid of matching) {
    if (!evaluatedSet.has(mid)) {
      errors.push(`Deterministic finding "${item.insightId}" matchingTaskId "${mid}" is not in evaluatedTaskIds.`);
    }
  }

  if (pop.contributingRecordingIds !== undefined) {
    if (!Array.isArray(pop.contributingRecordingIds)) {
      errors.push(`Deterministic finding "${item.insightId}" sourcePopulation.contributingRecordingIds must be an array.`);
    } else {
      for (const rid of pop.contributingRecordingIds) {
        if (typeof rid !== 'string' || !rid.trim() || !authorizedRecordings.has(rid.trim())) {
          errors.push(`Deterministic finding "${item.insightId}" references unauthorized recording "${String(rid)}" in contributingRecordingIds.`);
        }
      }
    }
  }

  // Task-to-project binding validation
  const declaredProjectSet = new Set(pop.sourceProjectIds || []);
  const allReferencedTasks = [...new Set([...evaluated, ...matching, ...excluded])];
  if (allReferencedTasks.length > 0 && pop.taskToProjectMap) {
    for (const tid of allReferencedTasks) {
      const mappedProj = pop.taskToProjectMap[tid];
      if (!mappedProj || !authorizedProjects.has(mappedProj) || !declaredProjectSet.has(mappedProj)) {
        errors.push(
          `Deterministic finding "${item.insightId}" task "${tid}" has invalid or unauthorized project mapping "${String(mappedProj)}".`
        );
      } else if (authTaskProjectMap && authTaskProjectMap[tid] && authTaskProjectMap[tid] !== mappedProj) {
        errors.push(
          `Deterministic finding "${item.insightId}" task "${tid}" project attribution "${mappedProj}" mismatches authoritative "${authTaskProjectMap[tid]}".`
        );
      }
    }
  } else if (allReferencedTasks.length > 0 && authTaskProjectMap) {
    errors.push(`Deterministic finding "${item.insightId}" is missing taskToProjectMap for evaluated tasks.`);
  }

  if (typeof pop.isTruncated !== 'boolean') {
    errors.push(`Deterministic finding "${item.insightId}" sourcePopulation.isTruncated must be a boolean.`);
  }
  if (pop.isTruncated && item.quality?.dataCompleteness === 'complete') {
    errors.push(`Deterministic finding "${item.insightId}" with truncated sourcePopulation cannot claim dataCompleteness="complete".`);
  }

  if (expected) {
    if (pop.numerator !== expected.numerator) {
      errors.push(
        `Deterministic finding "${item.insightId}" numerator (${String(pop.numerator)}) mismatches expected (${expected.numerator}).`
      );
    }
    if (pop.denominator !== expected.denominator) {
      errors.push(
        `Deterministic finding "${item.insightId}" denominator (${String(pop.denominator)}) mismatches expected (${expected.denominator}).`
      );
    }
    if (pop.isTruncated !== expected.isTruncated) {
      errors.push(
        `Deterministic finding "${item.insightId}" isTruncated (${String(pop.isTruncated)}) mismatches expected (${String(expected.isTruncated)}).`
      );
    }
    if (!setsEqual(evaluated, expected.evaluatedTaskIds)) {
      errors.push(`Deterministic finding "${item.insightId}" evaluatedTaskIds do not match expected calculation population.`);
    }
    if (!setsEqual(matching, expected.matchingTaskIds)) {
      errors.push(`Deterministic finding "${item.insightId}" matchingTaskIds do not match expected calculation population.`);
    }
    if (!setsEqual(excluded, expected.excludedTaskIds)) {
      errors.push(`Deterministic finding "${item.insightId}" excludedTaskIds do not match expected calculation population.`);
    }
    if (expected.taskProjectMap && pop.taskToProjectMap) {
      for (const tid of allReferencedTasks) {
        if (pop.taskToProjectMap[tid] !== expected.taskProjectMap[tid]) {
          errors.push(
            `Deterministic finding "${item.insightId}" taskToProjectMap["${tid}"] mismatches expected "${expected.taskProjectMap[tid]}".`
          );
        }
      }
    }
  }
  return errors;
}

export function validateReportEvidence(
  item: ReportInsightEvidence,
  reportingContext: ReportReportingContext,
  options: EvidenceValidationOptions
): EvidenceValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  errors.push(...validateReportingContext(reportingContext));

  if (!options || typeof options !== 'object' || !options.authorizedScope || typeof options.authorizedScope !== 'object') {
    return {
      status: 'invalid',
      errors: [...errors, 'Missing explicit authorizedScope; cannot validate evidence tenant boundaries.'],
      warnings,
    };
  }

  const authorizedProjects = normalizeIdSet(options.authorizedScope.projectIds);
  const authorizedRecordings = normalizeIdSet(options.authorizedScope.recordingIds);
  const authorizedTasks = normalizeIdSet(options.authorizedScope.taskIds);
  const authorizedSignals = normalizeIdSet(options.authorizedScope.executionSignalIds);
  const authorizedRisks = normalizeIdSet(options.authorizedScope.riskEvaluationIds);

  if (!authorizedProjects || !authorizedRecordings || !authorizedTasks) {
    return {
      status: 'invalid',
      errors: [...errors, 'authorizedScope must provide projectIds, recordingIds, and taskIds iterables.'],
      warnings,
    };
  }

  if (!item || typeof item !== 'object') {
    return { status: 'invalid', errors: [...errors, 'Evidence item must be an object.'], warnings };
  }
  if (!item.insightId || typeof item.insightId !== 'string' || !item.insightId.trim()) {
    errors.push('Missing insightId.');
  }
  if (!item.category || typeof item.category !== 'string' || !item.category.trim()) {
    errors.push('Missing insight category.');
  }
  if (!item.statement || typeof item.statement !== 'string' || !item.statement.trim()) {
    errors.push('Missing insight statement.');
  }
  if (!VALID_CLASSIFICATIONS.has(item.classification)) {
    errors.push(`Unsupported insight classification: ${String(item.classification)}.`);
  }
  if (!item.quality || !VALID_CONFIDENCE.has(item.quality.evidenceStrength)) {
    errors.push(`Unsupported evidenceStrength: ${String(item.quality?.evidenceStrength)}.`);
  }
  if (!item.quality || !VALID_COMPLETENESS.has(item.quality.dataCompleteness)) {
    errors.push(`Unsupported dataCompleteness: ${String(item.quality?.dataCompleteness)}.`);
  }
  if (
    item.quality?.interpretationConfidence !== undefined &&
    !VALID_CONFIDENCE.has(item.quality.interpretationConfidence)
  ) {
    errors.push(`Unsupported interpretationConfidence: ${String(item.quality.interpretationConfidence)}.`);
  }

  const contextHasGaps =
    Boolean(reportingContext?.isTruncated) ||
    (Array.isArray(reportingContext?.missingCategories) && reportingContext.missingCategories.length > 0);
  if (contextHasGaps && item.quality?.dataCompleteness === 'complete') {
    errors.push('Incomplete or truncated evidence metadata cannot be marked dataCompleteness="complete".');
  }

  if (item.requiresHumanApproval === true && item.approved === true) {
    errors.push('Recommendation or insight requiring human approval cannot be marked approved without explicit workflow sign-off.');
  }
  if (
    item.requiresHumanApproval === true &&
    (item.classification === 'recorded_fact' || item.classification === 'recorded_statement')
  ) {
    errors.push('Unapproved recommendations cannot be classified as recorded_fact or recorded_statement.');
  }

  if (item.classification === 'deterministic_finding') {
    if (!item.calculationMethod || typeof item.calculationMethod !== 'string' || !item.calculationMethod.trim()) {
      errors.push('Deterministic finding is missing calculationMethod.');
    }
    errors.push(
      ...validateSourcePopulation(
        item.sourcePopulation,
        item,
        authorizedProjects,
        authorizedTasks,
        authorizedRecordings,
        options.authorizedScope.taskProjectMap,
        options.expectedPopulations?.[item.insightId]
      )
    );
  }

  const locators = Array.isArray(item.locators) ? item.locators : [];
  if (item.classification !== 'static_template' && locators.length === 0) {
    errors.push('At least one source locator is required.');
  }

  if (item.category === 'key_decision' && item.classification === 'previously_generated_ai_content') {
    if (locators.length !== 1) {
      errors.push(
        `Verified key_decision "${item.insightId}" must have exactly 1 recording locator (got ${locators.length}).`
      );
    } else {
      const kdLoc = locators[0];
      if (!kdLoc || typeof kdLoc !== 'object' || kdLoc.sourceType !== 'recording') {
        errors.push(`Verified key_decision "${item.insightId}" locator must have sourceType="recording".`);
      } else {
        if (kdLoc.sourceFieldPath !== 'summary.decisions') {
          errors.push(
            `Verified key_decision "${item.insightId}" must have sourceFieldPath="summary.decisions" (got ${String(kdLoc.sourceFieldPath)}).`
          );
        }
        const kdRecId = typeof kdLoc.sourceRecordId === 'string' ? kdLoc.sourceRecordId.trim() : '';
        if (!options.verifiedDecisionsByRecording) {
          errors.push(`Verified key_decision "${item.insightId}" requires explicit verifiedDecisionsByRecording mapping.`);
        } else if (!kdRecId || !(options.verifiedDecisionsByRecording[kdRecId] || []).includes(item.statement)) {
          errors.push(
            `Key decision "${item.statement}" could not be verified in recording "${kdRecId}" summary.decisions.`
          );
        }
      }
    }
  }

  const knownSegmentIds = normalizeIdSet(options.knownSegmentIds);
  const transcriptSegments = Array.isArray(options.transcriptSegments) ? options.transcriptSegments : null;

  for (let i = 0; i < locators.length; i++) {
    const loc = locators[i];
    if (!loc || typeof loc !== 'object') {
      errors.push(`Locator[${i}] must be an object.`);
      continue;
    }
    if (!VALID_SOURCE_TYPES.has(loc.sourceType)) {
      errors.push(`Locator[${i}] has unsupported sourceType: ${String(loc.sourceType)}.`);
      continue;
    }
    if (!loc.sourceRecordId || typeof loc.sourceRecordId !== 'string' || !loc.sourceRecordId.trim()) {
      errors.push(`Locator[${i}] is missing sourceRecordId.`);
      continue;
    }

    const recordId = loc.sourceRecordId.trim();

    if (loc.sourceType === 'recording' || loc.sourceType === 'transcript_segment') {
      if (!authorizedRecordings.has(recordId)) {
        errors.push(`Locator[${i}] references unauthorized or out-of-scope recording "${recordId}".`);
      }
      if (
        item.category === 'key_decision' &&
        item.classification === 'previously_generated_ai_content'
      ) {
        const recDecisions = options.verifiedDecisionsByRecording?.[recordId] || [];
        if (!options.verifiedDecisionsByRecording || !recDecisions.includes(item.statement)) {
          errors.push(
            `Key decision "${item.statement}" could not be verified in recording "${recordId}" summary.decisions.`
          );
        }
      }
    } else if (loc.sourceType === 'task') {
      if (!authorizedTasks.has(recordId)) {
        errors.push(`Locator[${i}] references unauthorized or out-of-scope task "${recordId}".`);
      }
    } else if (loc.sourceType === 'execution_signal') {
      if (!authorizedSignals || !authorizedSignals.has(recordId)) {
        errors.push(
          `Locator[${i}] execution_signal "${recordId}" rejected: no authoritative execution-signal scope resolver or unauthorized signal.`
        );
      }
    } else if (loc.sourceType === 'risk_evaluation') {
      if (!authorizedRisks || !authorizedRisks.has(recordId)) {
        errors.push(
          `Locator[${i}] risk_evaluation "${recordId}" rejected: no authoritative risk-evaluation scope resolver or unauthorized evaluation.`
        );
      }
    } else if (loc.sourceType === 'metric_aggregation') {
      if (recordId === 'portfolio') {
        const contrib = Array.isArray(loc.contributingProjectIds) ? loc.contributingProjectIds : [];
        if (contrib.length === 0) {
          errors.push(`Locator[${i}] portfolio metric_aggregation must declare non-empty contributingProjectIds.`);
        } else {
          for (const pid of contrib) {
            if (typeof pid !== 'string' || !pid.trim() || !authorizedProjects.has(pid.trim())) {
              errors.push(`Locator[${i}] portfolio metric_aggregation includes unauthorized project "${String(pid)}".`);
            }
          }
        }
      } else if (!authorizedProjects.has(recordId)) {
        errors.push(`Locator[${i}] references unauthorized or out-of-scope project "${recordId}".`);
      }
    }

    if (loc.sourceType === 'transcript_segment') {
      if (typeof loc.segmentIndex !== 'number' || !Number.isInteger(loc.segmentIndex) || loc.segmentIndex < 0) {
        errors.push(`Locator[${i}] transcript_segment requires a valid non-negative integer segmentIndex.`);
      } else {
        const totalSegs = transcriptSegments ? transcriptSegments.length : options.transcriptTotalSegments;
        if (typeof totalSegs === 'number' && loc.segmentIndex >= totalSegs) {
          errors.push(`Locator[${i}] segmentIndex ${loc.segmentIndex} exceeds transcript segment count (${totalSegs}).`);
        }

        if (transcriptSegments && loc.segmentIndex < transcriptSegments.length) {
          const actualSeg = transcriptSegments[loc.segmentIndex];
          if (actualSeg?.segmentId) {
            if (typeof loc.segmentId !== 'string' || !loc.segmentId.trim()) {
              errors.push(`Locator[${i}] is missing required segmentId for segmentIndex ${loc.segmentIndex}.`);
            } else if (loc.segmentId.trim() !== actualSeg.segmentId) {
              errors.push(
                `Locator[${i}] segmentId "${loc.segmentId}" does not match segmentIndex ${loc.segmentIndex} (expected "${actualSeg.segmentId}").`
              );
            }
          } else if (loc.segmentId !== undefined && knownSegmentIds && !knownSegmentIds.has(loc.segmentId)) {
            errors.push(`Locator[${i}] references unknown or fabricated segmentId "${loc.segmentId}".`);
          }

          if (actualSeg?.startTime !== undefined && loc.startOffset !== undefined && loc.startOffset !== actualSeg.startTime) {
            errors.push(
              `Locator[${i}] startOffset (${loc.startOffset}) is inconsistent with source segment startTime (${actualSeg.startTime}).`
            );
          }
          if (actualSeg?.endTime !== undefined && loc.endOffset !== undefined && loc.endOffset !== actualSeg.endTime) {
            errors.push(
              `Locator[${i}] endOffset (${loc.endOffset}) is inconsistent with source segment endTime (${actualSeg.endTime}).`
            );
          }
        } else {
          if (loc.segmentId !== undefined) {
            if (typeof loc.segmentId !== 'string' || !loc.segmentId.trim()) {
              errors.push(`Locator[${i}] has empty segmentId.`);
            } else if (knownSegmentIds && !knownSegmentIds.has(loc.segmentId)) {
              errors.push(`Locator[${i}] references unknown or fabricated segmentId "${loc.segmentId}".`);
            }
          } else if (knownSegmentIds && knownSegmentIds.size > 0) {
            errors.push(`Locator[${i}] is missing required segmentId.`);
          }
        }
      }

      if (
        options.activeTranscriptVersion !== undefined &&
        loc.sourceVersion !== options.activeTranscriptVersion
      ) {
        errors.push(
          `Locator[${i}] sourceVersion (${String(loc.sourceVersion)}) does not match activeTranscriptVersion (${options.activeTranscriptVersion}).`
        );
      }

      if (loc.startOffset !== undefined && (typeof loc.startOffset !== 'number' || !Number.isFinite(loc.startOffset) || loc.startOffset < 0)) {
        errors.push(`Locator[${i}] has invalid negative or non-finite startOffset.`);
      }
      if (loc.endOffset !== undefined && (typeof loc.endOffset !== 'number' || !Number.isFinite(loc.endOffset) || loc.endOffset < 0)) {
        errors.push(`Locator[${i}] has invalid negative or non-finite endOffset.`);
      }
      if (
        typeof loc.startOffset === 'number' &&
        typeof loc.endOffset === 'number' &&
        loc.endOffset < loc.startOffset
      ) {
        errors.push(`Locator[${i}] endOffset (${loc.endOffset}) is less than startOffset (${loc.startOffset}).`);
      }
    }
  }

  if (errors.length > 0) {
    return { status: 'invalid', errors, warnings };
  }

  const hasCapabilityLimitations =
    Array.isArray(reportingContext.capabilityLimitations) && reportingContext.capabilityLimitations.length > 0;
  const hasContextLimitations =
    Array.isArray(reportingContext.limitations) && reportingContext.limitations.length > 0;

  if (
    contextHasGaps ||
    hasCapabilityLimitations ||
    hasContextLimitations ||
    (Array.isArray(item.limitations) && item.limitations.length > 0)
  ) {
    if (reportingContext.isTruncated) {
      warnings.push('Source collection was truncated at configured report bounds.');
    }
    if (reportingContext.missingCategories.length > 0) {
      warnings.push(`Missing source categories: ${reportingContext.missingCategories.join(', ')}.`);
    }
    if (hasCapabilityLimitations) {
      warnings.push(...reportingContext.capabilityLimitations!);
    }
    if (item.limitations?.length) {
      warnings.push(...item.limitations);
    }
    return { status: 'valid_with_limitations', errors: [], warnings };
  }

  return { status: 'valid', errors: [], warnings: [] };
}

export function validateReportProvenance(
  provenance: ReportProvenanceMetadata,
  options: EvidenceValidationOptions
): ProvenanceValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const itemResults: EvidenceValidationResult[] = [];

  if (!provenance || typeof provenance !== 'object') {
    return { status: 'invalid', errors: ['Missing provenance object.'], warnings, itemResults };
  }

  errors.push(...validateReportingContext(provenance.reportingContext));

  if (!options || typeof options !== 'object' || !options.authorizedScope || typeof options.authorizedScope !== 'object') {
    errors.push('Missing explicit authorizedScope for provenance validation.');
    return { status: 'invalid', errors, warnings, itemResults };
  }

  if (!Array.isArray(provenance.evidenceItems)) {
    errors.push('provenance.evidenceItems must be an array.');
    return { status: 'invalid', errors, warnings, itemResults };
  }

  if (provenance.evidenceItems.length === 0) {
    if (errors.length > 0) {
      return { status: 'invalid', errors, warnings, itemResults };
    }
    const ctx = provenance.reportingContext;
    const hasLimitations =
      ctx.isTruncated ||
      ctx.missingCategories.length > 0 ||
      (ctx.capabilityLimitations?.length ?? 0) > 0 ||
      ctx.limitations.length > 0;
    if (hasLimitations) {
      warnings.push(...ctx.limitations);
      return { status: 'valid_with_limitations', errors: [], warnings, itemResults };
    }
    return { status: 'valid', errors: [], warnings, itemResults };
  }

  for (const item of provenance.evidenceItems) {
    const res = validateReportEvidence(item, provenance.reportingContext, options);
    itemResults.push(res);
    if (res.status === 'invalid') {
      errors.push(...res.errors);
    }
    if (res.warnings.length > 0) {
      warnings.push(...res.warnings);
    }
  }

  if (errors.length > 0) {
    return { status: 'invalid', errors: Array.from(new Set(errors)), warnings: Array.from(new Set(warnings)), itemResults };
  }

  const hasAnyLimitations = itemResults.some((r) => r.status === 'valid_with_limitations') || warnings.length > 0;
  return {
    status: hasAnyLimitations ? 'valid_with_limitations' : 'valid',
    errors: [],
    warnings: Array.from(new Set(warnings)),
    itemResults,
  };
}

export function buildMeetingReportProvenance(params: {
  data: MeetingReportData;
  authorizedProjectIds: string[];
  isTruncated: boolean;
  warnings?: string[];
  collectionLimits?: Record<string, number>;
  evidenceDate?: string;
}): ReportProvenanceMetadata {
  const { data, authorizedProjectIds, isTruncated, warnings = [], collectionLimits, evidenceDate } = params;
  const nowIso = evidenceDate || new Date().toISOString();
  const missingCategories: string[] = [];
  if (data.transcriptExcerptCount === 0) missingCategories.push('transcript');
  if (!data.executiveSummary?.length) missingCategories.push('smart_recap_executive_summary');
  if (!data.strategicTakeaways?.length) missingCategories.push('smart_recap_strategic_takeaway');
  if (!data.tasks?.length && !data.summary?.actionItems?.length) missingCategories.push('action_items');

  const limitations = [...warnings];
  if (data.transcriptExcerptsTruncated) {
    limitations.push(
      `Transcript excerpts bounded to ${data.transcriptExcerpts?.length || 0} of ${data.transcriptExcerptCount} segments.`
    );
  }

  const hasAnyContent =
    data.transcriptExcerptCount > 0 ||
    (data.tasks?.length ?? 0) > 0 ||
    (data.summary?.decisions?.length ?? 0) > 0 ||
    (data.summary?.keyPoints?.length ?? 0) > 0 ||
    (data.summary?.actionItems?.length ?? 0) > 0 ||
    (data.executiveSummary?.length ?? 0) > 0 ||
    (data.strategicTakeaways?.length ?? 0) > 0;

  const completeness: ReportDataCompleteness = !hasAnyContent
    ? 'empty'
    : isTruncated || Boolean(data.transcriptExcerptsTruncated) || missingCategories.length > 0
      ? 'partial'
      : 'complete';

  const evidenceItems: ReportInsightEvidence[] = [];

  (data.transcriptExcerpts || []).forEach((ex, idx) => {
    const loc: ReportEvidenceLocator = {
      sourceType: 'transcript_segment',
      sourceRecordId: data.meetingId,
      sourceFieldPath:
        data.transcriptStorageSource === 'versioned_chunks'
          ? `transcriptVersions/${data.transcriptVersion ?? 'active'}`
          : 'transcript',
      ...(typeof (ex as any).segmentId === 'string' ? { segmentId: (ex as any).segmentId } : {}),
      ...(typeof (ex as any).segmentIndex === 'number' ? { segmentIndex: (ex as any).segmentIndex } : { segmentIndex: idx }),
      ...(typeof ex.startTime === 'number' ? { startOffset: ex.startTime } : {}),
      ...(typeof ex.endTime === 'number' ? { endOffset: ex.endTime } : {}),
      excerpt: ex.text,
      ...(data.transcriptVersion !== undefined ? { sourceVersion: data.transcriptVersion } : {}),
      sourceTimestamp: data.date,
    };
    evidenceItems.push({
      insightId: `mtg_${data.meetingId}_excerpt_${idx + 1}`,
      category: 'transcript_evidence',
      statement: `Recorded speaker statement (${ex.speaker}): ${ex.text}`,
      classification: 'recorded_statement',
      locators: [loc],
      quality: {
        evidenceStrength: 'high',
        dataCompleteness: completeness,
      },
      limitations: ['Transcript segment records what was spoken; it does not independently verify factual accuracy.'],
    });
  });

  (data.tasks || []).forEach((t) => {
    const taskTimestamp =
      typeof (t as any).updatedAt === 'string' && (t as any).updatedAt
        ? (t as any).updatedAt
        : typeof (t as any).createdAt === 'string' && (t as any).createdAt
          ? (t as any).createdAt
          : undefined;
    evidenceItems.push({
      insightId: `mtg_${data.meetingId}_task_${t.id}`,
      category: 'action_item',
      statement: t.title,
      classification: 'recorded_fact',
      locators: [
        {
          sourceType: 'task',
          sourceRecordId: t.id,
          sourceFieldPath: 'tasks.title',
          ...(taskTimestamp ? { sourceTimestamp: taskTimestamp } : {}),
        },
      ],
      quality: {
        evidenceStrength: 'high',
        dataCompleteness: completeness,
      },
    });
  });

  if (data.summary?.mainTopic && data.summary.mainTopic !== 'Discussion Summary') {
    evidenceItems.push({
      insightId: `mtg_${data.meetingId}_main_topic`,
      category: 'main_topic',
      statement: data.summary.mainTopic,
      classification: 'previously_generated_ai_content',
      locators: [
        {
          sourceType: 'recording',
          sourceRecordId: data.meetingId,
          sourceFieldPath: 'summary.mainTopic',
          sourceTimestamp: data.date,
        },
      ],
      quality: {
        evidenceStrength: 'medium',
        dataCompleteness: completeness,
        interpretationConfidence: 'medium',
      },
      limitations: ['Extracted from previously generated recording summary; not independently verified against transcript.'],
    });
  }

  (data.summary?.keyPoints || []).forEach((kp, idx) => {
    evidenceItems.push({
      insightId: `mtg_${data.meetingId}_keypoint_${idx + 1}`,
      category: 'key_point',
      statement: kp,
      classification: 'previously_generated_ai_content',
      locators: [
        {
          sourceType: 'recording',
          sourceRecordId: data.meetingId,
          sourceFieldPath: `summary.keyPoints[${idx}]`,
          sourceTimestamp: data.date,
        },
      ],
      quality: {
        evidenceStrength: 'medium',
        dataCompleteness: completeness,
        interpretationConfidence: 'medium',
      },
      limitations: ['Extracted from previously generated recording summary; not independently verified against transcript.'],
    });
  });

  (data.summary?.decisions || []).forEach((dec, idx) => {
    evidenceItems.push({
      insightId: `mtg_${data.meetingId}_decision_${idx + 1}`,
      category: 'decision',
      statement: dec,
      classification: 'previously_generated_ai_content',
      locators: [
        {
          sourceType: 'recording',
          sourceRecordId: data.meetingId,
          sourceFieldPath: `summary.decisions[${idx}]`,
          sourceTimestamp: data.date,
        },
      ],
      quality: {
        evidenceStrength: 'medium',
        dataCompleteness: completeness,
        interpretationConfidence: 'medium',
      },
      limitations: ['Extracted from previously generated recording summary; not independently verified against transcript.'],
    });
  });

  (data.summary?.actionItems || []).forEach((aiItem, idx) => {
    evidenceItems.push({
      insightId: `mtg_${data.meetingId}_summary_action_${idx + 1}`,
      category: 'summary_action_item',
      statement: aiItem,
      classification: 'previously_generated_ai_content',
      locators: [
        {
          sourceType: 'recording',
          sourceRecordId: data.meetingId,
          sourceFieldPath: `summary.actionItems[${idx}]`,
          sourceTimestamp: data.date,
        },
      ],
      quality: {
        evidenceStrength: 'medium',
        dataCompleteness: completeness,
        interpretationConfidence: 'medium',
      },
      limitations: ['Extracted from previously generated recording summary; not an authoritative task record.'],
    });
  });

  (data.executiveSummary || []).forEach((bullet, idx) => {
    evidenceItems.push({
      insightId: `mtg_${data.meetingId}_exec_summary_${idx + 1}`,
      category: 'executive_summary',
      statement: bullet,
      classification: 'previously_generated_ai_content',
      locators: [
        {
          sourceType: 'recording',
          sourceRecordId: data.meetingId,
          sourceFieldPath: `smartRecap.executiveSummary[${idx}]`,
          sourceTimestamp: data.date,
        },
      ],
      quality: {
        evidenceStrength: 'medium',
        dataCompleteness: completeness,
        interpretationConfidence: 'medium',
      },
      limitations: ['Derived from previously generated smartRecap; requires human verification.'],
    });
  });

  (data.strategicTakeaways || []).forEach((takeaway, idx) => {
    evidenceItems.push({
      insightId: `mtg_${data.meetingId}_takeaway_${idx + 1}`,
      category: 'strategic_takeaway',
      statement: takeaway,
      classification: 'previously_generated_ai_content',
      locators: [
        {
          sourceType: 'recording',
          sourceRecordId: data.meetingId,
          sourceFieldPath: 'smartRecap.strategicTakeaway',
          sourceTimestamp: data.date,
        },
      ],
      quality: {
        evidenceStrength: 'medium',
        dataCompleteness: completeness,
        interpretationConfidence: 'medium',
      },
      limitations: ['Derived from previously generated smartRecap; requires human verification.'],
    });
  });

  return {
    reportingContext: {
      evidenceDate: nowIso,
      ...(collectionLimits ? { collectionLimits } : {}),
      isTruncated: Boolean(isTruncated || data.transcriptExcerptsTruncated),
      missingCategories,
      limitations,
    },
    sourceScopes: {
      authorizedProjectIds,
      authorizedRecordingIds: [data.meetingId],
      authorizedTaskIds: (data.tasks || []).map((t) => t.id),
    },
    evidenceItems,
  };
}

function partitionTaskPopulations(tasks: ProjectReportData['tasks']) {
  const seen = new Set<string>();
  const allIds: string[] = [];
  const fulfilledCompletedIds: string[] = [];
  const activeIds: string[] = [];
  const activeOrFulfilledIds: string[] = [];
  const excludedTerminalOrUnknownIds: string[] = [];
  const overdueIds: string[] = [];
  const blockedIds: string[] = [];
  const nonActiveExcludedFromOverdueOrBlocked: string[] = [];

  for (const t of tasks) {
    if (!t.id || seen.has(t.id)) continue;
    seen.add(t.id);
    allIds.push(t.id);
    if (isFulfilledCompleted(t)) {
      fulfilledCompletedIds.push(t.id);
      activeOrFulfilledIds.push(t.id);
      nonActiveExcludedFromOverdueOrBlocked.push(t.id);
    } else if (isActiveTask(t)) {
      activeIds.push(t.id);
      activeOrFulfilledIds.push(t.id);
      if (t.isOverdue) overdueIds.push(t.id);
      if (t.dependencyStatus === 'blocked' || t.blockingPrerequisitesCount > 0) blockedIds.push(t.id);
    } else {
      excludedTerminalOrUnknownIds.push(t.id);
      nonActiveExcludedFromOverdueOrBlocked.push(t.id);
    }
  }

  return {
    allIds,
    fulfilledCompletedIds,
    activeIds,
    activeOrFulfilledIds,
    excludedTerminalOrUnknownIds,
    overdueIds,
    blockedIds,
    nonActiveExcludedFromOverdueOrBlocked,
  };
}

export function buildExpectedMetricPopulations(params: {
  reportType: 'project_status' | 'management_review';
  scopeId: string;
  tasks: ProjectReportData['tasks'];
  isTruncated: boolean;
  executiveSummary?: string[];
  defaultProjectId?: string;
}): Record<string, ExpectedMetricPopulationCheck> {
  const { reportType, scopeId, tasks, isTruncated, executiveSummary = [], defaultProjectId } = params;
  const pop = partitionTaskPopulations(tasks);
  const taskProjectMap = buildTaskProjectMap(tasks, defaultProjectId);

  if (reportType === 'project_status') {
    return {
      [`proj_${scopeId}_completion_rate`]: {
        evaluatedTaskIds: pop.activeOrFulfilledIds,
        matchingTaskIds: pop.fulfilledCompletedIds,
        excludedTaskIds: pop.excludedTerminalOrUnknownIds,
        numerator: pop.fulfilledCompletedIds.length,
        denominator: pop.activeOrFulfilledIds.length,
        isTruncated,
        taskProjectMap,
      },
      [`proj_${scopeId}_status_distribution`]: {
        evaluatedTaskIds: pop.allIds,
        matchingTaskIds: pop.allIds,
        excludedTaskIds: [],
        numerator: pop.allIds.length,
        denominator: pop.allIds.length,
        isTruncated,
        taskProjectMap,
      },
      [`proj_${scopeId}_overdue_count`]: {
        evaluatedTaskIds: pop.activeIds,
        matchingTaskIds: pop.overdueIds,
        excludedTaskIds: pop.nonActiveExcludedFromOverdueOrBlocked,
        numerator: pop.overdueIds.length,
        denominator: pop.activeIds.length,
        isTruncated,
        taskProjectMap,
      },
      [`proj_${scopeId}_blocked_count`]: {
        evaluatedTaskIds: pop.activeIds,
        matchingTaskIds: pop.blockedIds,
        excludedTaskIds: pop.nonActiveExcludedFromOverdueOrBlocked,
        numerator: pop.blockedIds.length,
        denominator: pop.activeIds.length,
        isTruncated,
        taskProjectMap,
      },
    };
  }

  const prefix = `mgmt_${scopeId || 'portfolio'}`;
  const expected: Record<string, ExpectedMetricPopulationCheck> = {
    [`${prefix}_metrics`]: {
      evaluatedTaskIds: pop.activeOrFulfilledIds,
      matchingTaskIds: pop.fulfilledCompletedIds,
      excludedTaskIds: pop.excludedTerminalOrUnknownIds,
      numerator: pop.fulfilledCompletedIds.length,
      denominator: pop.activeOrFulfilledIds.length,
      isTruncated,
      taskProjectMap,
    },
    [`${prefix}_overdue_commitments`]: {
      evaluatedTaskIds: pop.activeIds,
      matchingTaskIds: pop.overdueIds,
      excludedTaskIds: pop.nonActiveExcludedFromOverdueOrBlocked,
      numerator: pop.overdueIds.length,
      denominator: pop.activeIds.length,
      isTruncated,
      taskProjectMap,
    },
    [`${prefix}_blockers_risks`]: {
      evaluatedTaskIds: pop.activeIds,
      matchingTaskIds: pop.blockedIds,
      excludedTaskIds: pop.nonActiveExcludedFromOverdueOrBlocked,
      numerator: pop.blockedIds.length,
      denominator: pop.activeIds.length,
      isTruncated,
      taskProjectMap,
    },
  };

  executiveSummary.forEach((bullet, idx) => {
    if (/\d+/.test(bullet)) {
      expected[`${prefix}_exec_summary_${idx + 1}`] = {
        evaluatedTaskIds: pop.allIds,
        matchingTaskIds: pop.allIds,
        excludedTaskIds: [],
        numerator: pop.allIds.length,
        denominator: pop.allIds.length,
        isTruncated,
        taskProjectMap,
      };
    }
  });

  return expected;
}

export function buildProjectReportProvenance(params: {
  projectData: ProjectReportData;
  isTruncated: boolean;
  warnings?: string[];
  dateRange?: { startDate?: string; endDate?: string };
  collectionLimits?: Record<string, number>;
  evidenceDate?: string;
  expectedCategories?: string[];
}): ReportProvenanceMetadata {
  const {
    projectData,
    isTruncated,
    warnings = [],
    dateRange,
    collectionLimits,
    evidenceDate,
    expectedCategories = [],
  } = params;
  const nowIso = evidenceDate || new Date().toISOString();

  const capabilityLimitations: string[] = [
    'historical_snapshots_unsupported',
    'milestones_unavailable',
  ];
  const missingCategories: string[] = [];
  if (expectedCategories.includes('milestones')) {
    missingCategories.push('milestones');
  }

  const isEmpty = projectData.tasks.length === 0 && projectData.meetings.length === 0;
  const completeness: ReportDataCompleteness = isEmpty
    ? 'empty'
    : isTruncated || missingCategories.length > 0
      ? 'partial'
      : 'complete';

  const periodDesc =
    dateRange?.startDate || dateRange?.endDate
      ? `period ${dateRange?.startDate || 'unbounded'} to ${dateRange?.endDate || 'unbounded'}`
      : `snapshot date ${projectData.reportingDate}`;

  const pop = partitionTaskPopulations(projectData.tasks);
  const taskToProjectMap = buildTaskProjectMap(projectData.tasks, projectData.projectId);
  const baseLimitations = [
    ...warnings,
    'Single point-in-time snapshot; no historical task snapshots available for trend analysis.',
    'Milestone records are not populated in current project schema.',
  ];

  const completionMethod = `computeExecutionMetrics(tasks): fulfilledCompletedTasks / activeOrFulfilledTasks (${periodDesc})`;
  const distMethod = `Status bucket counts across collected project tasks (${periodDesc})`;
  const overdueMethod = `isTaskOverdue(task, utcToday) over active tasks (${periodDesc})`;
  const blockedMethod = `Active tasks with dependencyStatus === "blocked" or blockingPrerequisites.length > 0 (${periodDesc})`;

  const evidenceItems: ReportInsightEvidence[] = [
    {
      insightId: `proj_${projectData.projectId}_completion_rate`,
      category: 'execution_progress',
      statement: `${pop.fulfilledCompletedIds.length} of ${pop.activeOrFulfilledIds.length} active/fulfilled tasks completed (${projectData.metrics.completionRate ?? 0}%) for ${periodDesc}.`,
      classification: 'deterministic_finding',
      calculationMethod: completionMethod,
      sourcePopulation: {
        sourceProjectIds: [projectData.projectId],
        evaluatedTaskIds: pop.activeOrFulfilledIds,
        matchingTaskIds: pop.fulfilledCompletedIds,
        contributingTaskIds: pop.activeOrFulfilledIds,
        taskToProjectMap,
        ...(dateRange?.startDate || dateRange?.endDate ? { reportingPeriod: dateRange } : {}),
        snapshotDate: projectData.reportingDate,
        calculationMethod: completionMethod,
        numerator: pop.fulfilledCompletedIds.length,
        denominator: pop.activeOrFulfilledIds.length,
        includedStatusCategories: ['completed', 'done', 'in_progress', 'pending'],
        excludedTaskIds: pop.excludedTerminalOrUnknownIds,
        excludedCategories: ['cancelled', 'canceled', 'superseded', 'unknown'],
        exclusionReason: 'Terminal non-fulfilled (cancelled/superseded) and unknown-status tasks are excluded from completionRate denominator.',
        ...(collectionLimits ? { collectionLimits } : {}),
        isTruncated,
      },
      locators: [
        {
          sourceType: 'metric_aggregation',
          sourceRecordId: projectData.projectId,
          sourceFieldPath: 'metrics.completionRate',
          sourceTimestamp: projectData.reportingDate,
        },
      ],
      quality: {
        evidenceStrength: projectData.tasks.length > 0 ? 'high' : 'low',
        dataCompleteness: completeness,
      },
      limitations: isTruncated ? warnings : ['Single point-in-time snapshot; no historical trend baseline available.'],
    },
    {
      insightId: `proj_${projectData.projectId}_status_distribution`,
      category: 'task_status_distribution',
      statement: `Status distribution across ${pop.allIds.length} collected tasks: ${projectData.metrics.completedTasks} completed, ${projectData.metrics.inProgressTasks} in progress, ${projectData.metrics.pendingTasks} pending.`,
      classification: 'deterministic_finding',
      calculationMethod: distMethod,
      sourcePopulation: {
        sourceProjectIds: [projectData.projectId],
        evaluatedTaskIds: pop.allIds,
        matchingTaskIds: pop.allIds,
        contributingTaskIds: pop.allIds,
        taskToProjectMap,
        ...(dateRange?.startDate || dateRange?.endDate ? { reportingPeriod: dateRange } : {}),
        snapshotDate: projectData.reportingDate,
        calculationMethod: distMethod,
        numerator: pop.allIds.length,
        denominator: pop.allIds.length,
        includedStatusCategories: ['completed', 'done', 'in_progress', 'pending', 'cancelled', 'canceled'],
        excludedTaskIds: [],
        ...(collectionLimits ? { collectionLimits } : {}),
        isTruncated,
      },
      locators: [
        {
          sourceType: 'metric_aggregation',
          sourceRecordId: projectData.projectId,
          sourceFieldPath: 'metrics',
          sourceTimestamp: projectData.reportingDate,
        },
      ],
      quality: {
        evidenceStrength: projectData.tasks.length > 0 ? 'high' : 'low',
        dataCompleteness: completeness,
      },
    },
    {
      insightId: `proj_${projectData.projectId}_overdue_count`,
      category: 'overdue_tasks',
      statement: `${pop.overdueIds.length} of ${pop.activeIds.length} active tasks overdue on ${projectData.reportingDate}.`,
      classification: 'deterministic_finding',
      calculationMethod: overdueMethod,
      sourcePopulation: {
        sourceProjectIds: [projectData.projectId],
        evaluatedTaskIds: pop.activeIds,
        matchingTaskIds: pop.overdueIds,
        contributingTaskIds: pop.activeIds,
        taskToProjectMap,
        ...(dateRange?.startDate || dateRange?.endDate ? { reportingPeriod: dateRange } : {}),
        snapshotDate: projectData.reportingDate,
        calculationMethod: overdueMethod,
        numerator: pop.overdueIds.length,
        denominator: pop.activeIds.length,
        includedStatusCategories: ['pending', 'in_progress'],
        excludedTaskIds: pop.nonActiveExcludedFromOverdueOrBlocked,
        excludedCategories: ['completed', 'done', 'cancelled', 'canceled', 'superseded'],
        exclusionReason: 'Only active (pending/in_progress) non-superseded tasks are evaluated for overdue status.',
        ...(collectionLimits ? { collectionLimits } : {}),
        isTruncated,
      },
      locators: [
        {
          sourceType: 'metric_aggregation',
          sourceRecordId: projectData.projectId,
          sourceFieldPath: 'metrics.overdueTasks',
          sourceTimestamp: projectData.reportingDate,
        },
      ],
      quality: {
        evidenceStrength: projectData.tasks.length > 0 ? 'high' : 'low',
        dataCompleteness: completeness,
      },
    },
    {
      insightId: `proj_${projectData.projectId}_blocked_count`,
      category: 'blocked_tasks',
      statement: `${pop.blockedIds.length} of ${pop.activeIds.length} active tasks blocked on ${projectData.reportingDate}.`,
      classification: 'deterministic_finding',
      calculationMethod: blockedMethod,
      sourcePopulation: {
        sourceProjectIds: [projectData.projectId],
        evaluatedTaskIds: pop.activeIds,
        matchingTaskIds: pop.blockedIds,
        contributingTaskIds: pop.activeIds,
        taskToProjectMap,
        ...(dateRange?.startDate || dateRange?.endDate ? { reportingPeriod: dateRange } : {}),
        snapshotDate: projectData.reportingDate,
        calculationMethod: blockedMethod,
        numerator: pop.blockedIds.length,
        denominator: pop.activeIds.length,
        includedStatusCategories: ['pending', 'in_progress'],
        excludedTaskIds: pop.nonActiveExcludedFromOverdueOrBlocked,
        excludedCategories: ['completed', 'done', 'cancelled', 'canceled', 'superseded'],
        exclusionReason: 'Only active tasks are evaluated for dependency blockers.',
        ...(collectionLimits ? { collectionLimits } : {}),
        isTruncated,
      },
      locators: [
        {
          sourceType: 'metric_aggregation',
          sourceRecordId: projectData.projectId,
          sourceFieldPath: 'metrics.blockedTasks',
          sourceTimestamp: projectData.reportingDate,
        },
      ],
      quality: {
        evidenceStrength: projectData.tasks.length > 0 ? 'high' : 'low',
        dataCompleteness: completeness,
      },
    },
  ];

  projectData.meetings.forEach((m) => {
    evidenceItems.push({
      insightId: `proj_${projectData.projectId}_meeting_${m.id}`,
      category: 'source_meeting',
      statement: `Meeting "${m.title}" (${m.date}) with ${m.decisionsCount} decisions and ${m.actionItemsCount} action items.`,
      classification: 'recorded_fact',
      locators: [
        {
          sourceType: 'recording',
          sourceRecordId: m.id,
          sourceFieldPath: 'meetings',
          sourceTimestamp: m.date,
        },
      ],
      quality: {
        evidenceStrength: 'high',
        dataCompleteness: completeness,
      },
    });
  });

  return {
    reportingContext: {
      ...(dateRange?.startDate || dateRange?.endDate ? { reportingPeriod: dateRange } : {}),
      evidenceDate: nowIso,
      ...(collectionLimits ? { collectionLimits } : {}),
      isTruncated,
      missingCategories,
      capabilityLimitations,
      limitations: baseLimitations,
    },
    sourceScopes: {
      authorizedProjectIds: [projectData.projectId],
      authorizedRecordingIds: projectData.meetings.map((m) => m.id),
      authorizedTaskIds: projectData.tasks.map((t) => t.id),
    },
    evidenceItems,
  };
}

export function buildManagementReviewProvenance(params: {
  reviewData: ManagementReviewData;
  authorizedProjectIds: string[];
  authorizedTasks: ProjectReportData['tasks'];
  isTruncated: boolean;
  warnings?: string[];
  collectionLimits?: Record<string, number>;
  evidenceDate?: string;
  expectedCategories?: string[];
  verifiedDecisionsByRecording?: Record<string, string[]>;
}): ReportProvenanceMetadata {
  const {
    reviewData,
    authorizedProjectIds,
    authorizedTasks,
    isTruncated,
    warnings = [],
    collectionLimits,
    evidenceDate,
    expectedCategories = [],
    verifiedDecisionsByRecording,
  } = params;
  const nowIso = evidenceDate || new Date().toISOString();

  const capabilityLimitations: string[] = ['milestones_unavailable'];
  if (!reviewData.riskDiffSummary) {
    capabilityLimitations.push('historical_risk_diff_unsupported');
  }
  const missingCategories: string[] = [];
  if (expectedCategories.includes('milestones')) {
    missingCategories.push('milestones');
  }

  const isEmpty =
    authorizedTasks.length === 0 &&
    reviewData.sourceMeetings.length === 0 &&
    reviewData.keyDecisions.length === 0;
  const completeness: ReportDataCompleteness = isEmpty
    ? 'empty'
    : isTruncated || missingCategories.length > 0
      ? 'partial'
      : 'complete';

  const isPortfolio = (reviewData.projectId || 'portfolio') === 'portfolio';
  const defaultProjId = !isPortfolio ? reviewData.projectId : undefined;
  const taskToProjectMap = buildTaskProjectMap(authorizedTasks, defaultProjId);
  const metricLocator: ReportEvidenceLocator = {
    sourceType: 'metric_aggregation',
    sourceRecordId: reviewData.projectId || 'portfolio',
    sourceFieldPath: 'metrics',
    sourceTimestamp: reviewData.generatedAt,
    ...(isPortfolio ? { contributingProjectIds: authorizedProjectIds } : {}),
  };

  const pop = partitionTaskPopulations(authorizedTasks);
  const periodStr = `${reviewData.reportingPeriod.startDate} to ${reviewData.reportingPeriod.endDate}`;
  const scopePrefix = `mgmt_${reviewData.projectId || 'portfolio'}`;
  const metricsInsightId = `${scopePrefix}_metrics`;
  const overdueInsightId = `${scopePrefix}_overdue_commitments`;
  const blockersInsightId = `${scopePrefix}_blockers_risks`;

  const portfolioMethod = `Aggregated collectProjectReportData() + computeExecutionMetrics() across ${authorizedProjectIds.length} authorized project(s) for ${periodStr}`;
  const overdueMethod = `Active tasks with isOverdue === true evaluated against UTC today (${periodStr})`;
  const blockersMethod = `Active tasks with dependencyStatus === "blocked" or blockingPrerequisitesCount > 0 (${periodStr})`;

  const evidenceItems: ReportInsightEvidence[] = [
    {
      insightId: metricsInsightId,
      category: 'portfolio_execution',
      statement: `Consolidated ${pop.allIds.length} tasks (${pop.fulfilledCompletedIds.length} completed of ${pop.activeOrFulfilledIds.length} active/fulfilled) across ${authorizedProjectIds.length} authorized project(s) for ${periodStr}.`,
      classification: 'deterministic_finding',
      calculationMethod: portfolioMethod,
      sourcePopulation: {
        sourceProjectIds: authorizedProjectIds,
        evaluatedTaskIds: pop.activeOrFulfilledIds,
        matchingTaskIds: pop.fulfilledCompletedIds,
        contributingTaskIds: pop.activeOrFulfilledIds,
        contributingRecordingIds: reviewData.sourceMeetings.map((m) => m.id),
        taskToProjectMap,
        reportingPeriod: reviewData.reportingPeriod,
        calculationMethod: portfolioMethod,
        numerator: pop.fulfilledCompletedIds.length,
        denominator: pop.activeOrFulfilledIds.length,
        includedStatusCategories: ['completed', 'done', 'in_progress', 'pending'],
        excludedTaskIds: pop.excludedTerminalOrUnknownIds,
        excludedCategories: ['cancelled', 'canceled', 'superseded', 'unknown'],
        exclusionReason: 'Terminal non-fulfilled (cancelled/superseded) and unknown-status tasks are excluded from completionRate denominator.',
        ...(collectionLimits ? { collectionLimits } : {}),
        isTruncated,
      },
      locators: [metricLocator],
      quality: {
        evidenceStrength: authorizedTasks.length > 0 ? 'high' : 'low',
        dataCompleteness: completeness,
      },
      limitations: [
        ...warnings,
        ...(isPortfolio
          ? ['Portfolio aggregation across multiple projects may mask individual project risk concentration.']
          : []),
      ],
    },
    {
      insightId: overdueInsightId,
      category: 'overdue_commitments',
      statement: `${pop.overdueIds.length} active overdue commitments out of ${pop.activeIds.length} active tasks for ${periodStr}.`,
      classification: 'deterministic_finding',
      calculationMethod: overdueMethod,
      sourcePopulation: {
        sourceProjectIds: authorizedProjectIds,
        evaluatedTaskIds: pop.activeIds,
        matchingTaskIds: pop.overdueIds,
        contributingTaskIds: pop.activeIds,
        taskToProjectMap,
        reportingPeriod: reviewData.reportingPeriod,
        calculationMethod: overdueMethod,
        numerator: pop.overdueIds.length,
        denominator: pop.activeIds.length,
        includedStatusCategories: ['pending', 'in_progress'],
        excludedTaskIds: pop.nonActiveExcludedFromOverdueOrBlocked,
        excludedCategories: ['completed', 'done', 'cancelled', 'canceled', 'superseded'],
        exclusionReason: 'Only active (pending/in_progress) non-superseded tasks are evaluated for overdue commitments.',
        ...(collectionLimits ? { collectionLimits } : {}),
        isTruncated,
      },
      locators: [{ ...metricLocator, sourceFieldPath: 'overdueCommitments' }],
      quality: {
        evidenceStrength: authorizedTasks.length > 0 ? 'high' : 'low',
        dataCompleteness: completeness,
      },
    },
    {
      insightId: blockersInsightId,
      category: 'blockers_and_risks',
      statement: `${pop.blockedIds.length} active blocked tasks out of ${pop.activeIds.length} active tasks for ${periodStr}.`,
      classification: 'deterministic_finding',
      calculationMethod: blockersMethod,
      sourcePopulation: {
        sourceProjectIds: authorizedProjectIds,
        evaluatedTaskIds: pop.activeIds,
        matchingTaskIds: pop.blockedIds,
        contributingTaskIds: pop.activeIds,
        taskToProjectMap,
        reportingPeriod: reviewData.reportingPeriod,
        calculationMethod: blockersMethod,
        numerator: pop.blockedIds.length,
        denominator: pop.activeIds.length,
        includedStatusCategories: ['pending', 'in_progress'],
        excludedTaskIds: pop.nonActiveExcludedFromOverdueOrBlocked,
        excludedCategories: ['completed', 'done', 'cancelled', 'canceled', 'superseded'],
        exclusionReason: 'Only active tasks are evaluated for dependency blockers.',
        ...(collectionLimits ? { collectionLimits } : {}),
        isTruncated,
      },
      locators: [{ ...metricLocator, sourceFieldPath: 'blockersAndRisks' }],
      quality: {
        evidenceStrength: authorizedTasks.length > 0 ? 'high' : 'low',
        dataCompleteness: completeness,
      },
    },
  ];

  reviewData.sourceMeetings.forEach((m) => {
    evidenceItems.push({
      insightId: `${scopePrefix}_meeting_${m.id}`,
      category: 'source_meeting',
      statement: `Source meeting "${m.title}" (${m.date}).`,
      classification: 'recorded_fact',
      locators: [
        {
          sourceType: 'recording',
          sourceRecordId: m.id,
          sourceFieldPath: 'sourceMeetings',
          sourceTimestamp: m.date,
        },
      ],
      quality: {
        evidenceStrength: 'high',
        dataCompleteness: completeness,
      },
    });
  });

  // Key decisions: fail closed — require authorized recordingId, explicit verifiedDecisionsByRecording map, and exact match
  const authorizedRecordingSet = new Set(reviewData.sourceMeetings.map((m) => m.id));
  reviewData.keyDecisions.forEach((kd, idx) => {
    const recId = kd.recordingId && authorizedRecordingSet.has(kd.recordingId) ? kd.recordingId : undefined;
    const isVerifiedInRecording =
      Boolean(recId) &&
      Boolean(verifiedDecisionsByRecording) &&
      (verifiedDecisionsByRecording![recId!] || []).includes(kd.decision);

    if (recId && isVerifiedInRecording) {
      evidenceItems.push({
        insightId: `${scopePrefix}_decision_${idx + 1}`,
        category: 'key_decision',
        statement: kd.decision,
        classification: 'previously_generated_ai_content',
        locators: [
          {
            sourceType: 'recording',
            sourceRecordId: recId,
            sourceFieldPath: 'summary.decisions',
            sourceTimestamp: kd.date,
          },
        ],
        quality: {
          evidenceStrength: 'medium',
          dataCompleteness: completeness,
          interpretationConfidence: 'medium',
        },
        limitations: ['Extracted from previously generated recording summary; not independently verified against transcript.'],
      });
    } else {
      evidenceItems.push({
        insightId: `${scopePrefix}_decision_${idx + 1}`,
        category: 'key_decision',
        statement: kd.decision,
        classification: 'static_template',
        locators: [],
        quality: {
          evidenceStrength: 'low',
          dataCompleteness: completeness,
        },
        limitations: ['Key decision could not be verified against an authorized recording summary.decisions field.'],
      });
    }
  });

  (reviewData.executiveSummary || []).forEach((bullet, idx) => {
    const hasNumericMetric = /\d+/.test(bullet);
    if (hasNumericMetric) {
      const execMethod = `Deterministic executive summary bullet derived from consolidated portfolio metrics (${periodStr})`;
      evidenceItems.push({
        insightId: `${scopePrefix}_exec_summary_${idx + 1}`,
        category: 'executive_summary',
        statement: bullet,
        classification: 'deterministic_finding',
        calculationMethod: execMethod,
        supportingInsightIds: [metricsInsightId, overdueInsightId],
        sourcePopulation: {
          sourceProjectIds: authorizedProjectIds,
          evaluatedTaskIds: pop.allIds,
          matchingTaskIds: pop.allIds,
          contributingTaskIds: pop.allIds,
          contributingRecordingIds: reviewData.sourceMeetings.map((m) => m.id),
          taskToProjectMap,
          reportingPeriod: reviewData.reportingPeriod,
          calculationMethod: execMethod,
          numerator: pop.allIds.length,
          denominator: pop.allIds.length,
          ...(collectionLimits ? { collectionLimits } : {}),
          isTruncated,
        },
        locators: [{ ...metricLocator, sourceFieldPath: `executiveSummary[${idx}]` }],
        quality: {
          evidenceStrength: authorizedTasks.length > 0 || reviewData.sourceMeetings.length > 0 ? 'high' : 'low',
          dataCompleteness: completeness,
        },
      });
    } else {
      evidenceItems.push({
        insightId: `${scopePrefix}_exec_summary_${idx + 1}`,
        category: 'executive_summary',
        statement: bullet,
        classification: 'static_template',
        locators: [],
        quality: {
          evidenceStrength: 'low',
          dataCompleteness: completeness,
        },
        limitations: ['Explanatory template bullet without direct quantitative source calculation.'],
      });
    }
  });

  return {
    reportingContext: {
      reportingPeriod: reviewData.reportingPeriod,
      evidenceDate: nowIso,
      ...(collectionLimits ? { collectionLimits } : {}),
      isTruncated,
      missingCategories,
      capabilityLimitations,
      limitations: [...warnings, ...(reviewData.limitations || [])],
    },
    sourceScopes: {
      authorizedProjectIds,
      authorizedRecordingIds: reviewData.sourceMeetings.map((m) => m.id),
      authorizedTaskIds: authorizedTasks.map((t) => t.id),
    },
    evidenceItems,
  };
}
