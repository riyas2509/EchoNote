import type {
  AuthoritativeExecutionRelationship,
  IntelligenceEvaluationStatus,
  ReportContinuityIntelligenceSection,
  ReportExecutionIntelligenceSection,
  ReportInsightEvidence,
  ReportIntelligencePeriod,
  ReportMetricPopulation,
  ReportRiskIntelligenceSection,
  ReportRiskSeverity,
  StructuredFollowUpAgenda,
} from '../types.ts';

const VALID_EVALUATION_STATUSES = new Set<IntelligenceEvaluationStatus>([
  'complete',
  'partial',
  'truncated',
  'insufficient_data',
  'unsupported',
  'failed',
]);

const VALID_SIGNAL_TYPES = new Set<string>([
  'overdue_task',
  'approaching_deadline',
  'blocked_dependency',
  'repeated_deferral',
  'multi_meeting_carryover',
  'unassigned_active_commitment',
  'deadline_slippage',
  'missed_milestone',
]);

const VALID_SIGNAL_ENTITY_TYPES = new Set<string>(['task', 'milestone', 'decision']);

const VALID_RISK_TYPES = new Set<string>([
  'age_tier_escalation',
  'dependency_bottleneck',
  'repeated_deadline_slippage',
  'progress_drift',
]);

const VALID_RISK_SEVERITIES = new Set<ReportRiskSeverity>(['low', 'medium', 'high', 'critical']);

const VALID_LINK_RELATIONSHIPS = new Set<string>([
  'task_source_recording',
  'continuity_resolution',
  'follow_up_conversion',
]);

const VALID_AGENDA_ITEM_ENTITY_KINDS = new Set<string>([
  'task',
  'decision',
  'continuity_topic',
  'recommendation',
  'exception',
  'manual',
]);

const VALID_EXPECTED_OUTCOMES = new Set<string>([
  'decision',
  'owner_assignment',
  'blocker_resolution',
  'deadline_confirmation',
  'status_verification',
  'recommendation_review',
]);

const VALID_LOCATOR_SOURCE_TYPES = new Set<string>([
  'task',
  'recording',
  'transcript_segment',
  'execution_signal',
  'risk_evaluation',
  'metric_aggregation',
]);

const ALLOWED_EVIDENCE_CATEGORIES: Record<'execution_signal' | 'risk_evaluation' | 'continuity', Set<string>> = {
  execution_signal: new Set(['execution_signal', 'execution_progress', 'overdue_tasks', 'blocked_tasks', 'delivery_risk_indicators']),
  risk_evaluation: new Set(['risk_evaluation', 'delivery_risk_indicators', 'overdue_commitments', 'blockers_and_risks']),
  continuity: new Set(['continuity', 'source_meeting', 'key_decision', 'action_item']),
};

export interface ContractValidationResult {
  valid: boolean;
  errors: string[];
}

export interface IntelligenceContractValidationOptions {
  authorizedScope?: {
    projectIds?: Iterable<string>;
    taskIds?: Iterable<string>;
    recordingIds?: Iterable<string>;
  };
  evidenceItems?: ReportInsightEvidence[];
  /**
   * Indicates whether a trusted server-side source resolver verified evidence record ownership.
   * Within the 3-file contract layer this is not available, so caller-asserted evidenceInsightId
   * ownership fails closed unless explicitly supplied by a trusted server-side caller.
   */
  trustedSourceResolutionAvailable?: boolean;
  authoritativeExecutionLinks?: Iterable<AuthoritativeExecutionRelationship>;
  continuityResolutionIds?: Iterable<string>;
  followUpMeetingIds?: Iterable<string>;
  historicalSnapshotsAvailable?: boolean;
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function isNonNegativeInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0;
}

function isPositiveInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val > 0;
}

function isPlainObject(val: unknown): val is Record<string, any> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function safeIdSet(iter: unknown, fieldName: string, errors: string[]): Set<string> | undefined {
  if (iter === undefined) return undefined;
  if (!iter || typeof (iter as any)[Symbol.iterator] !== 'function' || typeof iter === 'string') {
    errors.push(`${fieldName} must be an iterable collection of non-empty strings.`);
    return new Set<string>();
  }
  const set = new Set<string>();
  try {
    for (const v of iter as Iterable<unknown>) {
      if (!isNonEmptyString(v)) {
        errors.push(`${fieldName} contains an invalid non-string or empty identifier.`);
      } else {
        set.add(v.trim());
      }
    }
  } catch {
    errors.push(`${fieldName} threw while iterating.`);
  }
  return set;
}

/**
 * Parses a strict YYYY-MM-DD calendar date in UTC and rejects impossible dates
 * (e.g. 2026-02-30), timestamps, empty strings, and non-string values.
 */
export function parseStrictCalendarDateUtcMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [yStr, mStr, dStr] = value.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

function validateStringArray(arr: unknown, fieldName: string, errors: string[]): string[] {
  if (!Array.isArray(arr)) {
    errors.push(`${fieldName} must be an array.`);
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    if (!isNonEmptyString(arr[i])) {
      errors.push(`${fieldName}[${i}] must be a non-empty string.`);
    } else {
      out.push(arr[i]);
    }
  }
  return out;
}

function validateUniqueIdArray(arr: unknown, fieldName: string, errors: string[], required = true): string[] {
  if (arr === undefined && !required) return [];
  if (!Array.isArray(arr)) {
    errors.push(`${fieldName} must be an array.`);
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    const val = arr[i];
    if (!isNonEmptyString(val)) {
      errors.push(`${fieldName}[${i}] must be a non-empty string.`);
      continue;
    }
    if (seen.has(val)) {
      errors.push(`${fieldName} contains duplicate ID "${val}".`);
      continue;
    }
    seen.add(val);
    out.push(val);
  }
  return out;
}

/**
 * Validates ReportIntelligencePeriod.
 * Until an authoritative historical snapshot resolver exists, historicalComparisonSupported=true
 * is rejected for every period type (regardless of caller-supplied booleans or baseline dates).
 */
export function validateReportIntelligencePeriod(
  period: ReportIntelligencePeriod,
  _options?: { historicalSnapshotsAvailable?: boolean }
): ContractValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(period)) {
    return { valid: false, errors: ['Missing ReportIntelligencePeriod object.'] };
  }
  if (period.timezone !== 'UTC') {
    errors.push(`Unsupported timezone "${String(period.timezone)}"; must be "UTC".`);
  }
  if (period.observationMode !== 'current_state_snapshot' && period.observationMode !== 'period_bounded_evaluation') {
    errors.push(`Unsupported observationMode: ${String(period.observationMode)}.`);
  }
  if (typeof period.historicalComparisonSupported !== 'boolean') {
    errors.push('historicalComparisonSupported must be a boolean.');
  } else if (period.historicalComparisonSupported === true) {
    errors.push(
      'historicalComparisonSupported=true is rejected: authoritative historical snapshot resolution is not yet available.'
    );
  }

  const refMs = parseStrictCalendarDateUtcMs(period.referenceDate);
  if (refMs === null) {
    errors.push(`Invalid referenceDate "${String(period.referenceDate)}"; expected strict YYYY-MM-DD calendar date.`);
  }

  if (period.historicalComparisonBaselineDates !== undefined) {
    if (!Array.isArray(period.historicalComparisonBaselineDates)) {
      errors.push('historicalComparisonBaselineDates must be an array when supplied.');
    } else {
      const seenDates = new Set<string>();
      for (let i = 0; i < period.historicalComparisonBaselineDates.length; i++) {
        const raw = period.historicalComparisonBaselineDates[i];
        const bMs = parseStrictCalendarDateUtcMs(raw);
        if (bMs === null) {
          errors.push(`historicalComparisonBaselineDates[${i}] must be a strict YYYY-MM-DD calendar date.`);
        } else {
          if (seenDates.has(raw)) {
            errors.push(`historicalComparisonBaselineDates contains duplicate date "${raw}".`);
          }
          seenDates.add(raw);
          if (refMs !== null && bMs >= refMs) {
            errors.push(`historicalComparisonBaselineDates[${i}] (${raw}) must strictly precede referenceDate.`);
          }
        }
      }
    }
  }

  const hasStart = period.startDate !== undefined;
  const hasEnd = period.endDate !== undefined;
  const startMs = hasStart ? parseStrictCalendarDateUtcMs(period.startDate) : null;
  const endMs = hasEnd ? parseStrictCalendarDateUtcMs(period.endDate) : null;

  if (hasStart && startMs === null) {
    errors.push(`Invalid startDate "${String(period.startDate)}"; expected strict YYYY-MM-DD calendar date.`);
  }
  if (hasEnd && endMs === null) {
    errors.push(`Invalid endDate "${String(period.endDate)}"; expected strict YYYY-MM-DD calendar date.`);
  }

  if (period.observationMode === 'current_state_snapshot') {
    if (hasStart || hasEnd) {
      errors.push('current_state_snapshot must not supply startDate or endDate period boundaries.');
    }
  } else if (period.observationMode === 'period_bounded_evaluation') {
    if (!hasStart && !hasEnd) {
      errors.push('period_bounded_evaluation requires at least one boundary (startDate or endDate).');
    }
    if (startMs !== null && endMs !== null && startMs > endMs) {
      errors.push('Inconsistent period: startDate is after endDate.');
    }
    if (refMs !== null) {
      if (endMs !== null && refMs < endMs) {
        errors.push('Inconsistent period: referenceDate cannot precede period endDate.');
      } else if (endMs === null && startMs !== null && refMs < startMs) {
        errors.push('Inconsistent period: referenceDate cannot precede period startDate.');
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

function validateCountMap(
  map: unknown,
  fieldName: string,
  allowedKeys: Set<string>,
  expectedTotal: number,
  computedCounts: Record<string, number> | null,
  errors: string[]
): void {
  if (!isPlainObject(map)) {
    errors.push(`${fieldName} must be an object.`);
    return;
  }
  let sum = 0;
  for (const [key, val] of Object.entries(map)) {
    if (!allowedKeys.has(key)) {
      errors.push(`${fieldName} contains unrecognized key "${key}".`);
      continue;
    }
    if (!isNonNegativeInt(val)) {
      errors.push(`${fieldName}["${key}"] must be a non-negative integer.`);
      continue;
    }
    sum += val;
    if (computedCounts !== null && val !== (computedCounts[key] || 0)) {
      errors.push(`${fieldName}["${key}"] (${val}) does not match actual findings count (${computedCounts[key] || 0}).`);
    }
  }
  if (computedCounts !== null) {
    for (const [key, count] of Object.entries(computedCounts)) {
      if (count > 0 && map[key] !== count) {
        errors.push(`${fieldName}["${key}"] (${String(map[key])}) does not match actual findings count (${count}).`);
      }
    }
  }
  if (isNonNegativeInt(expectedTotal) && sum !== expectedTotal) {
    errors.push(`${fieldName} sum (${sum}) does not match expected total (${expectedTotal}).`);
  }
}

function validateEvaluatedPopulationStructure(
  pop: ReportMetricPopulation | undefined,
  sectionPeriod: ReportIntelligencePeriod,
  label: string,
  errors: string[],
  authorizedProjects?: Set<string>,
  authorizedTasks?: Set<string>,
  authorizedRecordings?: Set<string>
): void {
  if (!isPlainObject(pop)) {
    errors.push(`${label} must be an object.`);
    return;
  }

  const sourceProjectIds = validateUniqueIdArray(pop.sourceProjectIds, `${label}.sourceProjectIds`, errors, true);
  if (sourceProjectIds.length === 0) {
    errors.push(`${label}.sourceProjectIds must be non-empty.`);
  }
  const evaluatedTaskIds = validateUniqueIdArray(pop.evaluatedTaskIds, `${label}.evaluatedTaskIds`, errors, true);
  const matchingTaskIds = validateUniqueIdArray(pop.matchingTaskIds, `${label}.matchingTaskIds`, errors, true);
  const contributingTaskIds = validateUniqueIdArray(pop.contributingTaskIds, `${label}.contributingTaskIds`, errors, true);
  const excludedTaskIds = validateUniqueIdArray(pop.excludedTaskIds, `${label}.excludedTaskIds`, errors, false);
  const contributingRecordingIds = validateUniqueIdArray(
    pop.contributingRecordingIds,
    `${label}.contributingRecordingIds`,
    errors,
    false
  );

  if (typeof pop.isTruncated !== 'boolean') {
    errors.push(`${label}.isTruncated must be a boolean.`);
  }

  const projectSet = new Set(sourceProjectIds);
  const evaluatedSet = new Set(evaluatedTaskIds);
  const matchingSet = new Set(matchingTaskIds);

  for (const tid of matchingTaskIds) {
    if (!evaluatedSet.has(tid)) {
      errors.push(`${label}.matchingTaskIds contains "${tid}" which is not in evaluatedTaskIds.`);
    }
  }
  for (const tid of contributingTaskIds) {
    if (!evaluatedSet.has(tid)) {
      errors.push(`${label}.contributingTaskIds contains "${tid}" which is not in evaluatedTaskIds.`);
    }
  }
  for (const tid of excludedTaskIds) {
    if (evaluatedSet.has(tid) || matchingSet.has(tid)) {
      errors.push(`${label}.excludedTaskIds contains "${tid}" which overlaps with evaluated/matching tasks.`);
    }
  }

  if (authorizedProjects) {
    for (const pid of sourceProjectIds) {
      if (!authorizedProjects.has(pid)) {
        errors.push(`${label}.sourceProjectIds includes unauthorized project "${pid}".`);
      }
    }
  }
  const allPopulationTaskIds = new Set([...evaluatedTaskIds, ...excludedTaskIds]);
  if (allPopulationTaskIds.size > 0 && !authorizedTasks) {
    errors.push(`${label} contains tasks but authorizedScope.taskIds was omitted.`);
  } else if (authorizedTasks) {
    for (const tid of allPopulationTaskIds) {
      if (!authorizedTasks.has(tid)) {
        errors.push(`${label} references unauthorized task "${tid}".`);
      }
    }
  }
  if (contributingRecordingIds.length > 0 && !authorizedRecordings) {
    errors.push(`${label}.contributingRecordingIds contains recordings but authorizedScope.recordingIds was omitted.`);
  } else if (authorizedRecordings) {
    for (const rid of contributingRecordingIds) {
      if (!authorizedRecordings.has(rid)) {
        errors.push(`${label}.contributingRecordingIds references unauthorized recording "${rid}".`);
      }
    }
  }

  // Structural check only: caller-supplied taskToProjectMap does not independently prove DB ownership.
  if (allPopulationTaskIds.size > 0 && pop.taskToProjectMap === undefined) {
    errors.push(`${label}.taskToProjectMap is required when population contains tasks.`);
  }
  if (pop.taskToProjectMap !== undefined) {
    if (!isPlainObject(pop.taskToProjectMap)) {
      errors.push(`${label}.taskToProjectMap must be an object.`);
    } else {
      for (const [tid, pid] of Object.entries(pop.taskToProjectMap)) {
        if (!isNonEmptyString(tid) || !isNonEmptyString(pid)) {
          errors.push(`${label}.taskToProjectMap entries must map non-empty taskId to non-empty projectId.`);
        } else {
          if (!allPopulationTaskIds.has(tid)) {
            errors.push(`${label}.taskToProjectMap contains extra task "${tid}" outside evaluated/excluded populations.`);
          }
          if (!projectSet.has(pid)) {
            errors.push(`${label}.taskToProjectMap["${tid}"] references project "${pid}" not in sourceProjectIds.`);
          }
        }
      }
      for (const tid of allPopulationTaskIds) {
        if (!isNonEmptyString(pop.taskToProjectMap[tid])) {
          errors.push(`${label}.taskToProjectMap is missing project mapping for task "${tid}".`);
        }
      }
    }
  }

  // Cross-check reportingPeriod & snapshotDate against enclosing section period
  if (isPlainObject(sectionPeriod)) {
    if (sectionPeriod.observationMode === 'period_bounded_evaluation') {
      if (!isPlainObject(pop.reportingPeriod)) {
        errors.push(`${label}.reportingPeriod is required for period_bounded_evaluation.`);
      } else {
        const sMs = pop.reportingPeriod.startDate !== undefined ? parseStrictCalendarDateUtcMs(pop.reportingPeriod.startDate) : null;
        const eMs = pop.reportingPeriod.endDate !== undefined ? parseStrictCalendarDateUtcMs(pop.reportingPeriod.endDate) : null;
        if (pop.reportingPeriod.startDate !== undefined && sMs === null) {
          errors.push(`${label}.reportingPeriod.startDate must be a strict YYYY-MM-DD calendar date.`);
        }
        if (pop.reportingPeriod.endDate !== undefined && eMs === null) {
          errors.push(`${label}.reportingPeriod.endDate must be a strict YYYY-MM-DD calendar date.`);
        }
        if (sMs !== null && eMs !== null && sMs > eMs) {
          errors.push(`${label}.reportingPeriod startDate is after endDate.`);
        }
        if (pop.reportingPeriod.startDate !== sectionPeriod.startDate || pop.reportingPeriod.endDate !== sectionPeriod.endDate) {
          errors.push(`${label}.reportingPeriod must match enclosing section period boundaries.`);
        }
      }
      if (pop.snapshotDate !== undefined) {
        if (parseStrictCalendarDateUtcMs(pop.snapshotDate) === null) {
          errors.push(`${label}.snapshotDate must be a strict YYYY-MM-DD calendar date.`);
        } else if (pop.snapshotDate !== sectionPeriod.referenceDate) {
          errors.push(`${label}.snapshotDate "${pop.snapshotDate}" must match section referenceDate "${sectionPeriod.referenceDate}".`);
        }
      }
    } else if (sectionPeriod.observationMode === 'current_state_snapshot') {
      if (pop.reportingPeriod !== undefined) {
        errors.push(`${label}.reportingPeriod must not be supplied for current_state_snapshot.`);
      }
      if (!isNonEmptyString(pop.snapshotDate)) {
        errors.push(`${label}.snapshotDate is required for current_state_snapshot.`);
      } else if (parseStrictCalendarDateUtcMs(pop.snapshotDate) === null) {
        errors.push(`${label}.snapshotDate must be a strict YYYY-MM-DD calendar date.`);
      } else if (pop.snapshotDate !== sectionPeriod.referenceDate) {
        errors.push(`${label}.snapshotDate "${pop.snapshotDate}" must match section referenceDate "${sectionPeriod.referenceDate}".`);
      }
    }
  }

  if (!isNonNegativeInt(pop.numerator)) {
    errors.push(`${label}.numerator is required and must be a finite non-negative integer.`);
  }
  if (!isNonNegativeInt(pop.denominator)) {
    errors.push(`${label}.denominator is required and must be a finite non-negative integer.`);
  }
  if (isNonNegativeInt(pop.numerator) && isNonNegativeInt(pop.denominator) && pop.numerator > pop.denominator) {
    errors.push(`${label}.numerator (${pop.numerator}) cannot exceed denominator (${pop.denominator}).`);
  }
  if (pop.isTruncated === false) {
    if (isNonNegativeInt(pop.numerator) && pop.numerator !== matchingTaskIds.length) {
      errors.push(`${label}.numerator (${pop.numerator}) does not match matchingTaskIds.length (${matchingTaskIds.length}).`);
    }
    if (isNonNegativeInt(pop.denominator) && pop.denominator !== evaluatedTaskIds.length) {
      errors.push(`${label}.denominator (${pop.denominator}) does not match evaluatedTaskIds.length (${evaluatedTaskIds.length}).`);
    }
  }

  if (pop.isTruncated === true && pop.collectionLimits === undefined) {
    errors.push(`${label}.collectionLimits is required when population is truncated.`);
  }
  if (pop.collectionLimits !== undefined) {
    if (!isPlainObject(pop.collectionLimits)) {
      errors.push(`${label}.collectionLimits must be an object.`);
    } else {
      const entries = Object.entries(pop.collectionLimits);
      if (entries.length === 0) {
        errors.push(`${label}.collectionLimits must not be empty when supplied.`);
      }
      for (const [k, v] of entries) {
        if (!isNonEmptyString(k) || !isPositiveInt(v)) {
          errors.push(`${label}.collectionLimits["${k}"] must be a positive finite integer.`);
        }
      }
    }
  }

  if (pop.includedStatusCategories !== undefined) {
    validateStringArray(pop.includedStatusCategories, `${label}.includedStatusCategories`, errors);
  }
  if (pop.excludedCategories !== undefined) {
    validateStringArray(pop.excludedCategories, `${label}.excludedCategories`, errors);
  }
  if (pop.exclusionReason !== undefined && !isNonEmptyString(pop.exclusionReason)) {
    errors.push(`${label}.exclusionReason must be a non-empty string when supplied.`);
  }
  if (pop.calculationMethod !== undefined && !isNonEmptyString(pop.calculationMethod)) {
    errors.push(`${label}.calculationMethod must be a non-empty string when supplied.`);
  }
}

function validateEvidenceRef(
  insightId: unknown,
  projectId: string,
  expectedCategoryKind: 'execution_signal' | 'risk_evaluation' | 'continuity',
  findingLabel: string,
  options: IntelligenceContractValidationOptions | undefined,
  errors: string[]
): void {
  if (insightId === undefined) return;
  if (!isNonEmptyString(insightId)) {
    errors.push(`${findingLabel}.evidenceInsightId must be a non-empty string when supplied.`);
    return;
  }
  if (!Array.isArray(options?.evidenceItems)) {
    errors.push(`${findingLabel}.evidenceInsightId "${insightId}" cannot be resolved: options.evidenceItems collection is missing.`);
    return;
  }

  const matches = options.evidenceItems.filter((e) => e && e.insightId === insightId);
  if (matches.length === 0) {
    errors.push(`${findingLabel}.evidenceInsightId "${insightId}" could not be resolved in report evidenceItems.`);
    return;
  }
  if (matches.length > 1) {
    errors.push(`${findingLabel}.evidenceInsightId "${insightId}" resolved to ${matches.length} duplicate evidence items.`);
    return;
  }
  const match = matches[0];
  if (!ALLOWED_EVIDENCE_CATEGORIES[expectedCategoryKind].has(match.category)) {
    errors.push(
      `${findingLabel}.evidenceInsightId "${insightId}" has incompatible evidence category "${String(match.category)}" for ${expectedCategoryKind}.`
    );
  }

  if (!Array.isArray(match.locators) || match.locators.length === 0) {
    errors.push(`${findingLabel}.evidenceInsightId "${insightId}" has no source locators.`);
    return;
  }
  for (let i = 0; i < match.locators.length; i++) {
    const loc = match.locators[i];
    if (!isPlainObject(loc) || !VALID_LOCATOR_SOURCE_TYPES.has(loc.sourceType) || !isNonEmptyString(loc.sourceRecordId)) {
      errors.push(`${findingLabel}.evidenceInsightId "${insightId}" has malformed locator[${i}].`);
      continue;
    }
    if (expectedCategoryKind !== 'continuity' && loc.sourceType === 'transcript_segment') {
      errors.push(`${findingLabel}.evidenceInsightId "${insightId}" uses incompatible locator sourceType "transcript_segment".`);
    }
    if (loc.startOffset !== undefined && (typeof loc.startOffset !== 'number' || !Number.isFinite(loc.startOffset) || loc.startOffset < 0)) {
      errors.push(`${findingLabel}.evidenceInsightId "${insightId}" locator[${i}] has invalid startOffset.`);
    }
    if (loc.endOffset !== undefined && (typeof loc.endOffset !== 'number' || !Number.isFinite(loc.endOffset) || loc.endOffset < 0)) {
      errors.push(`${findingLabel}.evidenceInsightId "${insightId}" locator[${i}] has invalid endOffset.`);
    }
    if (typeof loc.startOffset === 'number' && typeof loc.endOffset === 'number' && loc.endOffset < loc.startOffset) {
      errors.push(`${findingLabel}.evidenceInsightId "${insightId}" locator[${i}] has endOffset < startOffset.`);
    }
  }

  const popProjects = new Set<string>();
  for (const pid of match.sourcePopulation?.sourceProjectIds || []) {
    if (isNonEmptyString(pid)) popProjects.add(pid);
  }
  if (popProjects.size === 0) {
    errors.push(
      `${findingLabel}.evidenceInsightId "${insightId}" has no defensible project association in sourcePopulation.sourceProjectIds.`
    );
  } else if (popProjects.size > 1) {
    errors.push(
      `${findingLabel}.evidenceInsightId "${insightId}" resolves ambiguously to multiple projects (${[...popProjects].join(', ')}).`
    );
  } else if (!popProjects.has(projectId)) {
    errors.push(
      `${findingLabel}.evidenceInsightId "${insightId}" references cross-project evidence (${[...popProjects][0]} != ${projectId}).`
    );
  }

  // Fail closed when authoritative source resolution is not available for evidence-backed ownership claims
  if (options?.trustedSourceResolutionAvailable !== true) {
    errors.push(
      `${findingLabel}.evidenceInsightId "${insightId}" cannot establish authoritative record ownership without a trusted server-side source resolver.`
    );
  }
}

function validateScopeMembership(
  projectId: string,
  taskIds: Array<string | undefined>,
  recordingIds: Array<string | null | undefined>,
  label: string,
  authorizedProjects: Set<string> | undefined,
  authorizedTasks: Set<string> | undefined,
  authorizedRecordings: Set<string> | undefined,
  errors: string[]
): void {
  if (!authorizedProjects) {
    errors.push(`${label} cannot be validated: authorizedScope.projectIds is required.`);
  } else if (!authorizedProjects.has(projectId)) {
    errors.push(`${label}.projectId "${projectId}" is outside authorized projectIds.`);
  }

  const nonEmptyTaskIds = taskIds.filter((t): t is string => isNonEmptyString(t));
  if (nonEmptyTaskIds.length > 0 && !authorizedTasks) {
    errors.push(`${label} references task(s) but authorizedScope.taskIds was omitted.`);
  } else if (authorizedTasks) {
    for (const tid of nonEmptyTaskIds) {
      if (!authorizedTasks.has(tid)) {
        errors.push(`${label} references unauthorized task "${tid}".`);
      }
    }
  }

  const nonEmptyRecIds = recordingIds.filter((r): r is string => isNonEmptyString(r));
  if (nonEmptyRecIds.length > 0 && !authorizedRecordings) {
    errors.push(`${label} references recording(s) but authorizedScope.recordingIds was omitted.`);
  } else if (authorizedRecordings) {
    for (const rid of nonEmptyRecIds) {
      if (!authorizedRecordings.has(rid)) {
        errors.push(`${label} references unauthorized recording "${rid}".`);
      }
    }
  }
}

function validateStructuredAgendaRef(
  agenda: StructuredFollowUpAgenda | null | undefined,
  section: ReportContinuityIntelligenceSection,
  errors: string[],
  authorizedProjects?: Set<string>,
  authorizedRecordings?: Set<string>,
  authorizedTasks?: Set<string>
): void {
  if (agenda === undefined || agenda === null) return;
  if (!isPlainObject(agenda)) {
    errors.push('structuredAgendaRef must be a StructuredFollowUpAgenda object or null.');
    return;
  }
  if (!isNonEmptyString(agenda.agendaId)) {
    errors.push('structuredAgendaRef.agendaId must be a non-empty string.');
  }
  if (!isNonEmptyString(agenda.projectId)) {
    errors.push('structuredAgendaRef.projectId must be a non-empty string.');
  } else {
    if (!authorizedProjects) {
      errors.push('structuredAgendaRef cannot be validated: authorizedScope.projectIds is required.');
    } else if (!authorizedProjects.has(agenda.projectId)) {
      errors.push(`structuredAgendaRef.projectId "${agenda.projectId}" is outside authorized projectIds.`);
    }
    if (Array.isArray(section.findings)) {
      const findingProjects = new Set<string>();
      for (const f of section.findings) {
        if (isNonEmptyString(f?.projectId)) {
          findingProjects.add(f.projectId);
          if (f.projectId !== agenda.projectId) {
            errors.push(
              `structuredAgendaRef.projectId "${agenda.projectId}" mismatches continuity finding project "${f.projectId}".`
            );
          }
        }
      }
      if (findingProjects.size > 1) {
        errors.push('Project-scoped continuity agenda cannot mix findings from multiple projects.');
      }
    }
  }

  if (parseStrictCalendarDateUtcMs(agenda.referenceDate) === null) {
    errors.push('structuredAgendaRef.referenceDate must be a strict YYYY-MM-DD calendar date.');
  } else if (section.period?.referenceDate && agenda.referenceDate !== section.period.referenceDate) {
    errors.push(
      `structuredAgendaRef.referenceDate "${agenda.referenceDate}" must match section period referenceDate "${section.period.referenceDate}".`
    );
  }

  if (!isNonEmptyString(agenda.generatedAt) || Number.isNaN(Date.parse(agenda.generatedAt))) {
    errors.push('structuredAgendaRef.generatedAt must be a valid timestamp string.');
  }
  if (!isNonNegativeInt(agenda.priorMeetingsCount)) {
    errors.push('structuredAgendaRef.priorMeetingsCount must be a non-negative integer.');
  }
  if (typeof agenda.renderedText !== 'string') {
    errors.push('structuredAgendaRef.renderedText must be a string.');
  }

  validateUniqueIdArray(agenda.sourceMeetingIds, 'structuredAgendaRef.sourceMeetingIds', errors, true);
  validateUniqueIdArray(agenda.categoriesIncluded, 'structuredAgendaRef.categoriesIncluded', errors, true);
  validateStringArray(agenda.limitations, 'structuredAgendaRef.limitations', errors);

  const combinedAgendaIds = new Set<string>();

  if (!Array.isArray(agenda.items)) {
    errors.push('structuredAgendaRef.items must be an array.');
  } else {
    for (let i = 0; i < agenda.items.length; i++) {
      const it = agenda.items[i];
      if (!isPlainObject(it)) {
        errors.push(`structuredAgendaRef.items[${i}] must be an object.`);
        continue;
      }
      if (!isNonEmptyString(it.id)) {
        errors.push(`structuredAgendaRef.items[${i}].id must be a non-empty string.`);
      } else if (combinedAgendaIds.has(it.id)) {
        errors.push(`structuredAgendaRef contains duplicate item/manual id "${it.id}".`);
      } else {
        combinedAgendaIds.add(it.id);
      }
      if (!isNonEmptyString(it.category)) errors.push(`structuredAgendaRef.items[${i}].category must be a non-empty string.`);
      if (!isNonEmptyString(it.title)) errors.push(`structuredAgendaRef.items[${i}].title must be a non-empty string.`);
      if (!isNonEmptyString(it.discussionObjective)) errors.push(`structuredAgendaRef.items[${i}].discussionObjective must be a non-empty string.`);
      if (!VALID_RISK_SEVERITIES.has(it.severity)) errors.push(`structuredAgendaRef.items[${i}].severity is invalid.`);
      if (!VALID_AGENDA_ITEM_ENTITY_KINDS.has(it.sourceEntityKind)) {
        errors.push(`structuredAgendaRef.items[${i}].sourceEntityKind is invalid.`);
      }
      validateStringArray(it.evidence, `structuredAgendaRef.items[${i}].evidence`, errors);
      if (isNonEmptyString(it.sourceTaskId)) {
        if (!authorizedTasks) {
          errors.push(`structuredAgendaRef.items[${i}].sourceTaskId "${it.sourceTaskId}" requires authorizedScope.taskIds.`);
        } else if (!authorizedTasks.has(it.sourceTaskId.trim())) {
          errors.push(`structuredAgendaRef.items[${i}] references unauthorized task "${it.sourceTaskId}".`);
        }
      }
      validateUniqueIdArray(it.sourceMeetingIds, `structuredAgendaRef.items[${i}].sourceMeetingIds`, errors, true);
      const itemRecs = validateUniqueIdArray(it.sourceRecordingIds, `structuredAgendaRef.items[${i}].sourceRecordingIds`, errors, true);
      if (itemRecs.length > 0 && !authorizedRecordings) {
        errors.push(`structuredAgendaRef.items[${i}].sourceRecordingIds requires authorizedScope.recordingIds.`);
      } else if (authorizedRecordings) {
        for (const rid of itemRecs) {
          if (!authorizedRecordings.has(rid)) {
            errors.push(`structuredAgendaRef.items[${i}].sourceRecordingIds references unauthorized recording "${rid}".`);
          }
        }
      }
      validateUniqueIdArray(it.supportingSignalIds, `structuredAgendaRef.items[${i}].supportingSignalIds`, errors, true);
      validateUniqueIdArray(it.supportingRiskIds, `structuredAgendaRef.items[${i}].supportingRiskIds`, errors, true);
      validateUniqueIdArray(it.relatedRecommendationIds, `structuredAgendaRef.items[${i}].relatedRecommendationIds`, errors, true);
    }
  }

  if (!Array.isArray(agenda.manualItems)) {
    errors.push('structuredAgendaRef.manualItems must be an array.');
  } else {
    for (let i = 0; i < agenda.manualItems.length; i++) {
      const m = agenda.manualItems[i];
      if (!isPlainObject(m)) {
        errors.push(`structuredAgendaRef.manualItems[${i}] must be an object.`);
        continue;
      }
      if (!isNonEmptyString(m.id)) {
        errors.push(`structuredAgendaRef.manualItems[${i}].id must be a non-empty string.`);
      } else if (combinedAgendaIds.has(m.id)) {
        errors.push(`structuredAgendaRef contains duplicate item/manual id "${m.id}".`);
      } else {
        combinedAgendaIds.add(m.id);
      }
      if (!isNonEmptyString(m.title)) {
        errors.push(`structuredAgendaRef.manualItems[${i}].title must be a non-empty string.`);
      }
      if (m.notes !== undefined && m.notes !== null && typeof m.notes !== 'string') {
        errors.push(`structuredAgendaRef.manualItems[${i}].notes must be a string or null.`);
      }
      if (m.expectedOutcome !== undefined && !VALID_EXPECTED_OUTCOMES.has(m.expectedOutcome)) {
        errors.push(`structuredAgendaRef.manualItems[${i}].expectedOutcome "${String(m.expectedOutcome)}" is invalid.`);
      }
      if (m.createdBy !== undefined && m.createdBy !== null && !isNonEmptyString(m.createdBy)) {
        errors.push(`structuredAgendaRef.manualItems[${i}].createdBy must be a non-empty string or null.`);
      }
      if (m.createdAt !== undefined && m.createdAt !== null && (!isNonEmptyString(m.createdAt) || Number.isNaN(Date.parse(m.createdAt)))) {
        errors.push(`structuredAgendaRef.manualItems[${i}].createdAt must be a valid timestamp or null.`);
      }
    }
  }

  if (typeof agenda.truncated !== 'boolean') {
    errors.push('structuredAgendaRef.truncated must be a boolean.');
  }
  if (!isNonNegativeInt(agenda.totalCandidateCount)) {
    errors.push('structuredAgendaRef.totalCandidateCount must be a non-negative integer.');
  }
  if (!isNonNegativeInt(agenda.returnedItemCount)) {
    errors.push('structuredAgendaRef.returnedItemCount must be a non-negative integer.');
  }

  if (
    Array.isArray(agenda.items) &&
    isNonNegativeInt(agenda.returnedItemCount) &&
    isNonNegativeInt(agenda.totalCandidateCount)
  ) {
    if (agenda.returnedItemCount !== agenda.items.length) {
      errors.push(`structuredAgendaRef.returnedItemCount (${agenda.returnedItemCount}) must equal items.length (${agenda.items.length}).`);
    }
    if (agenda.returnedItemCount > agenda.totalCandidateCount) {
      errors.push(`structuredAgendaRef.returnedItemCount (${agenda.returnedItemCount}) cannot exceed totalCandidateCount (${agenda.totalCandidateCount}).`);
    }
    if (agenda.returnedItemCount < agenda.totalCandidateCount && agenda.truncated !== true) {
      errors.push('structuredAgendaRef.truncated must be true when returnedItemCount < totalCandidateCount.');
    }
    if (agenda.truncated === true && agenda.returnedItemCount === agenda.totalCandidateCount && (!Array.isArray(agenda.limitations) || agenda.limitations.length === 0)) {
      errors.push('structuredAgendaRef.truncated=true requires returnedItemCount < totalCandidateCount or disclosed source limitations.');
    }
  }
}

export function validateIntelligenceSectionContract(
  section:
    | ReportExecutionIntelligenceSection
    | ReportRiskIntelligenceSection
    | ReportContinuityIntelligenceSection,
  options?: IntelligenceContractValidationOptions
): ContractValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(section)) {
    return { valid: false, errors: ['Intelligence section must be an object.'] };
  }
  if (options !== undefined && !isPlainObject(options)) {
    return { valid: false, errors: ['Validation options must be a plain object.'] };
  }

  if (!VALID_EVALUATION_STATUSES.has(section.status)) {
    errors.push(`Invalid intelligence evaluation status: ${String(section.status)}.`);
  }

  errors.push(
    ...validateReportIntelligencePeriod(section.period, {
      historicalSnapshotsAvailable: options?.historicalSnapshotsAvailable,
    }).errors
  );

  // Explicit authorization-scope validation: missing or malformed scope fails closed on project-scoped sections
  if (!isPlainObject(options?.authorizedScope)) {
    errors.push('Missing or invalid authorizedScope plain object.');
  }
  const authorizedProjects = isPlainObject(options?.authorizedScope)
    ? safeIdSet(options.authorizedScope.projectIds, 'authorizedScope.projectIds', errors)
    : undefined;
  const authorizedTasks = isPlainObject(options?.authorizedScope)
    ? safeIdSet(options.authorizedScope.taskIds, 'authorizedScope.taskIds', errors)
    : undefined;
  const authorizedRecordings = isPlainObject(options?.authorizedScope)
    ? safeIdSet(options.authorizedScope.recordingIds, 'authorizedScope.recordingIds', errors)
    : undefined;

  if (isPlainObject(options?.authorizedScope) && authorizedProjects === undefined) {
    errors.push('authorizedScope.projectIds is required.');
  }

  const continuityResolutionIds = safeIdSet(options?.continuityResolutionIds, 'continuityResolutionIds', errors);
  const followUpMeetingIds = safeIdSet(options?.followUpMeetingIds, 'followUpMeetingIds', errors);

  let authoritativeLinks: AuthoritativeExecutionRelationship[] | undefined;
  if (options?.authoritativeExecutionLinks !== undefined) {
    if (
      !options.authoritativeExecutionLinks ||
      typeof (options.authoritativeExecutionLinks as any)[Symbol.iterator] !== 'function' ||
      typeof options.authoritativeExecutionLinks === 'string'
    ) {
      errors.push('authoritativeExecutionLinks must be an iterable.');
      authoritativeLinks = [];
    } else {
      authoritativeLinks = [];
      try {
        for (const link of options.authoritativeExecutionLinks) {
          if (isPlainObject(link)) {
            authoritativeLinks.push(link as AuthoritativeExecutionRelationship);
          } else {
            errors.push('authoritativeExecutionLinks contains a non-object entry.');
          }
        }
      } catch {
        errors.push('authoritativeExecutionLinks threw while iterating.');
      }
    }
  }

  if (section.failureReason !== undefined && !isNonEmptyString(section.failureReason)) {
    errors.push('failureReason must be a non-empty string when supplied.');
  }
  if (section.status === 'failed' && !isNonEmptyString(section.failureReason)) {
    errors.push('Intelligence section with status="failed" must provide a non-empty string failureReason.');
  }

  const warnings = validateStringArray((section as any).warnings, 'warnings', errors);

  const isExecution = 'signals' in section || 'totalSignals' in section;
  const isRisk = 'risks' in section || 'totalRisks' in section;
  const isContinuity = 'findings' in section || 'unresolvedItemsCount' in section;

  let limitations: string[] = [];
  if (isRisk) {
    limitations = validateStringArray((section as ReportRiskIntelligenceSection).historicalDataLimitations, 'historicalDataLimitations', errors);
  } else {
    limitations = validateStringArray((section as ReportExecutionIntelligenceSection | ReportContinuityIntelligenceSection).limitations, 'limitations', errors);
  }

  const hasPop = 'evaluatedPopulation' in section && section.evaluatedPopulation !== undefined;
  const pop = hasPop ? (section as ReportExecutionIntelligenceSection | ReportRiskIntelligenceSection).evaluatedPopulation : undefined;
  if (hasPop) {
    validateEvaluatedPopulationStructure(pop, section.period, 'evaluatedPopulation', errors, authorizedProjects, authorizedTasks, authorizedRecordings);
  }

  const agendaTruncated =
    isContinuity &&
    isPlainObject((section as ReportContinuityIntelligenceSection).structuredAgendaRef) &&
    (section as ReportContinuityIntelligenceSection).structuredAgendaRef?.truncated === true;

  const hasTruncationEvidence =
    Boolean(pop?.isTruncated) ||
    agendaTruncated ||
    [...limitations, ...warnings].some((t) => /truncat|bound|limit|omit/i.test(t));

  const hasContradictoryCompleteDisclosure = [...limitations, ...warnings].some((t) =>
    /could not be retrieved|source failure|read failure|failed to retrieve|incomplete evaluation|reached the (?:bounded|maximum)|omitted for performance|\btruncated\b/i.test(t)
  );

  if (section.status === 'truncated' && !hasTruncationEvidence) {
    errors.push('status="truncated" requires explicit truncation evidence (evaluatedPopulation.isTruncated, agenda.truncated, or truncation disclosure).');
  }
  if (section.status === 'complete') {
    if (pop?.isTruncated || agendaTruncated || hasContradictoryCompleteDisclosure) {
      errors.push('Truncated or incomplete/failed-source evaluation cannot be marked status="complete".');
    }
    if ((isExecution || isRisk) && !hasPop) {
      errors.push('Execution and risk sections with status="complete" require evaluatedPopulation.');
    }
  }
  if (section.status === 'partial' && limitations.length === 0) {
    errors.push('status="partial" must disclose missing coverage via limitations.');
  }
  if (section.status === 'insufficient_data' && limitations.length === 0) {
    errors.push('status="insufficient_data" must explain why source data is insufficient via limitations.');
  }
  if (section.status === 'unsupported' && limitations.length === 0) {
    errors.push('status="unsupported" must explain why evaluation is unsupported via limitations.');
  }

  if (isExecution) {
    const exec = section as ReportExecutionIntelligenceSection;
    if (!isNonNegativeInt(exec.totalSignals)) {
      errors.push('totalSignals must be a non-negative integer.');
    }
    if (!Array.isArray(exec.signals)) {
      errors.push('signals must be an array.');
    } else {
      const isTruncatedEval = exec.status === 'truncated' || Boolean(pop?.isTruncated);
      if (isNonNegativeInt(exec.totalSignals)) {
        if (!isTruncatedEval && exec.signals.length !== exec.totalSignals) {
          errors.push(`signals.length (${exec.signals.length}) must equal totalSignals (${exec.totalSignals}) when not truncated.`);
        } else if (exec.signals.length > exec.totalSignals) {
          errors.push(`signals.length (${exec.signals.length}) cannot exceed totalSignals (${exec.totalSignals}).`);
        }
      }
      const seenSignalIds = new Set<string>();
      const computedByType: Record<string, number> = {};
      for (let i = 0; i < exec.signals.length; i++) {
        const sig = exec.signals[i];
        if (!isPlainObject(sig)) {
          errors.push(`signals[${i}] must be an object.`);
          continue;
        }
        if (!isNonEmptyString(sig.signalId)) {
          errors.push(`signals[${i}].signalId must be a non-empty string.`);
        } else if (seenSignalIds.has(sig.signalId)) {
          errors.push(`Duplicate signalId "${sig.signalId}".`);
        } else {
          seenSignalIds.add(sig.signalId);
        }
        if (!VALID_SIGNAL_TYPES.has(sig.signalType)) errors.push(`signals[${i}].signalType "${String(sig.signalType)}" is unrecognized.`);
        if (!VALID_SIGNAL_ENTITY_TYPES.has(sig.sourceEntityType)) errors.push(`signals[${i}].sourceEntityType "${String(sig.sourceEntityType)}" is unrecognized.`);
        if (!isNonEmptyString(sig.projectId)) errors.push(`signals[${i}].projectId must be a non-empty string.`);
        if (!isNonEmptyString(sig.title)) errors.push(`signals[${i}].title must be a non-empty string.`);
        if (!isNonEmptyString(sig.evidence)) errors.push(`signals[${i}].evidence must be a non-empty string.`);
        if (!isNonEmptyString(sig.detectedAt) || Number.isNaN(Date.parse(sig.detectedAt))) {
          errors.push(`signals[${i}].detectedAt must be a valid timestamp string.`);
        }
        computedByType[sig.signalType] = (computedByType[sig.signalType] || 0) + 1;
        validateScopeMembership(sig.projectId, [sig.sourceTaskId], [sig.sourceRecordingId], `signals[${i}]`, authorizedProjects, authorizedTasks, authorizedRecordings, errors);
        validateEvidenceRef(sig.evidenceInsightId, sig.projectId, 'execution_signal', `signals[${i}]`, options, errors);
      }
      validateCountMap(exec.byType, 'byType', VALID_SIGNAL_TYPES, exec.totalSignals, isTruncatedEval ? null : computedByType, errors);
    }
  } else if (isRisk) {
    const riskSec = section as ReportRiskIntelligenceSection;
    if (!isNonNegativeInt(riskSec.totalRisks)) {
      errors.push('totalRisks must be a non-negative integer.');
    }
    if (!Array.isArray(riskSec.risks)) {
      errors.push('risks must be an array.');
    } else {
      const isTruncatedEval = riskSec.status === 'truncated' || Boolean(pop?.isTruncated);
      if (isNonNegativeInt(riskSec.totalRisks)) {
        if (!isTruncatedEval && riskSec.risks.length !== riskSec.totalRisks) {
          errors.push(`risks.length (${riskSec.risks.length}) must equal totalRisks (${riskSec.totalRisks}) when not truncated.`);
        } else if (riskSec.risks.length > riskSec.totalRisks) {
          errors.push(`risks.length (${riskSec.risks.length}) cannot exceed totalRisks (${riskSec.totalRisks}).`);
        }
      }
      const seenRiskIds = new Set<string>();
      const computedByType: Record<string, number> = {};
      const computedBySev: Record<string, number> = {};
      for (let i = 0; i < riskSec.risks.length; i++) {
        const r = riskSec.risks[i];
        if (!isPlainObject(r)) {
          errors.push(`risks[${i}] must be an object.`);
          continue;
        }
        if (!isNonEmptyString(r.riskId)) {
          errors.push(`risks[${i}].riskId must be a non-empty string.`);
        } else if (seenRiskIds.has(r.riskId)) {
          errors.push(`Duplicate riskId "${r.riskId}".`);
        } else {
          seenRiskIds.add(r.riskId);
        }
        if (!VALID_RISK_TYPES.has(r.riskType)) errors.push(`risks[${i}].riskType "${String(r.riskType)}" is unrecognized.`);
        if (!VALID_RISK_SEVERITIES.has(r.severity)) errors.push(`risks[${i}].severity "${String(r.severity)}" is unrecognized.`);
        if (!isNonEmptyString(r.projectId)) errors.push(`risks[${i}].projectId must be a non-empty string.`);
        if (!isNonEmptyString(r.title)) errors.push(`risks[${i}].title must be a non-empty string.`);
        if (!isNonEmptyString(r.evidence)) errors.push(`risks[${i}].evidence must be a non-empty string.`);
        if (!isNonEmptyString(r.ruleAttribution)) errors.push(`risks[${i}].ruleAttribution must be a non-empty string.`);
        validateUniqueIdArray(r.signalIds, `risks[${i}].signalIds`, errors, true);
        validateUniqueIdArray(r.supportingTaskIds, `risks[${i}].supportingTaskIds`, errors, true);
        if (!isNonEmptyString(r.detectedAt) || Number.isNaN(Date.parse(r.detectedAt))) {
          errors.push(`risks[${i}].detectedAt must be a valid timestamp string.`);
        }
        computedByType[r.riskType] = (computedByType[r.riskType] || 0) + 1;
        computedBySev[r.severity] = (computedBySev[r.severity] || 0) + 1;
        validateScopeMembership(
          r.projectId,
          [r.sourceTaskId, ...(Array.isArray(r.supportingTaskIds) ? r.supportingTaskIds : [])],
          [],
          `risks[${i}]`,
          authorizedProjects,
          authorizedTasks,
          authorizedRecordings,
          errors
        );
        validateEvidenceRef(r.evidenceInsightId, r.projectId, 'risk_evaluation', `risks[${i}]`, options, errors);
      }
      validateCountMap(riskSec.byType, 'byType', VALID_RISK_TYPES, riskSec.totalRisks, isTruncatedEval ? null : computedByType, errors);
      validateCountMap(riskSec.bySeverity, 'bySeverity', VALID_RISK_SEVERITIES, riskSec.totalRisks, isTruncatedEval ? null : computedBySev, errors);
    }
  } else if (isContinuity) {
    const cont = section as ReportContinuityIntelligenceSection;
    if (!isNonNegativeInt(cont.unresolvedItemsCount)) {
      errors.push('unresolvedItemsCount must be a non-negative integer.');
    }
    if (!Array.isArray(cont.findings)) {
      errors.push('findings must be an array.');
    } else {
      if (isNonNegativeInt(cont.unresolvedItemsCount)) {
        if (cont.status !== 'truncated' && !agendaTruncated && cont.findings.length !== cont.unresolvedItemsCount) {
          errors.push(`findings.length (${cont.findings.length}) must equal unresolvedItemsCount (${cont.unresolvedItemsCount}) when not truncated.`);
        } else if (cont.findings.length > cont.unresolvedItemsCount) {
          errors.push(`findings.length (${cont.findings.length}) cannot exceed unresolvedItemsCount (${cont.unresolvedItemsCount}).`);
        }
      }
      const seenItemIds = new Set<string>();
      for (let i = 0; i < cont.findings.length; i++) {
        const f = cont.findings[i];
        if (!isPlainObject(f)) {
          errors.push(`findings[${i}] must be an object.`);
          continue;
        }
        if (!isNonEmptyString(f.itemId)) {
          errors.push(`findings[${i}].itemId must be a non-empty string.`);
        } else if (seenItemIds.has(f.itemId)) {
          errors.push(`Duplicate continuity itemId "${f.itemId}".`);
        } else {
          seenItemIds.add(f.itemId);
        }
        if (!isNonEmptyString(f.category)) errors.push(`findings[${i}].category must be a non-empty string.`);
        if (!isNonEmptyString(f.projectId)) errors.push(`findings[${i}].projectId must be a non-empty string.`);
        if (!isNonEmptyString(f.title)) errors.push(`findings[${i}].title must be a non-empty string.`);
        if (!isNonEmptyString(f.reason)) errors.push(`findings[${i}].reason must be a non-empty string.`);
        validateUniqueIdArray(f.sourceRecordingIds, `findings[${i}].sourceRecordingIds`, errors, true);

        if (typeof f.hasVerifiedExecutionLink !== 'boolean') {
          errors.push(`findings[${i}].hasVerifiedExecutionLink must be a boolean.`);
        } else if (f.hasVerifiedExecutionLink) {
          if (options?.trustedSourceResolutionAvailable !== true) {
            errors.push(
              `findings[${i}] cannot claim hasVerifiedExecutionLink=true at contract layer: authoritative server-side relationship resolution is not available.`
            );
          }

          if (!authorizedProjects || !authorizedTasks || !authorizedRecordings || !continuityResolutionIds || !followUpMeetingIds || !authoritativeLinks) {
            errors.push(
              `findings[${i}] verified execution link requires complete authorizedScope (projectIds, taskIds, recordingIds), continuityResolutionIds, followUpMeetingIds, and authoritativeExecutionLinks.`
            );
          }

          if (!isPlainObject(f.verifiedExecutionLink)) {
            errors.push(`findings[${i}] claims hasVerifiedExecutionLink=true without verifiedExecutionLink metadata.`);
          } else {
            const link = f.verifiedExecutionLink;
            if (!isNonEmptyString(link.linkedTaskId)) {
              errors.push(`findings[${i}].verifiedExecutionLink.linkedTaskId must be a non-empty string.`);
            }
            if (!VALID_LINK_RELATIONSHIPS.has(link.relationshipType)) {
              errors.push(`findings[${i}].verifiedExecutionLink.relationshipType "${String(link.relationshipType)}" is unrecognized.`);
            }
            if (!isNonEmptyString(link.sourceRecordId)) {
              errors.push(`findings[${i}].verifiedExecutionLink.sourceRecordId must be a non-empty string.`);
            }
            if (!isNonEmptyString(link.projectId) || link.projectId !== f.projectId) {
              errors.push(`findings[${i}].verifiedExecutionLink.projectId must be non-empty and match finding.projectId.`);
            }
            if (!isNonEmptyString(f.sourceTaskId) || f.sourceTaskId !== link.linkedTaskId) {
              errors.push(`findings[${i}].sourceTaskId must be present and equal verifiedExecutionLink.linkedTaskId.`);
            }
            if (authoritativeLinks) {
              const matched = authoritativeLinks.some(
                (auth) =>
                  auth.linkedTaskId === link.linkedTaskId &&
                  auth.relationshipType === link.relationshipType &&
                  auth.sourceRecordId === link.sourceRecordId &&
                  isNonEmptyString(auth.projectId) &&
                  auth.projectId === f.projectId
              );
              if (!matched) {
                errors.push(
                  `findings[${i}] verifiedExecutionLink (${link.relationshipType}:${link.linkedTaskId}->${link.sourceRecordId}) could not be resolved against authoritativeExecutionLinks.`
                );
              }
            }
            if (link.relationshipType === 'task_source_recording') {
              if (authorizedRecordings && !authorizedRecordings.has(link.sourceRecordId)) {
                errors.push(`findings[${i}].verifiedExecutionLink.sourceRecordId "${link.sourceRecordId}" is not in authorized recordingIds.`);
              }
            } else if (link.relationshipType === 'continuity_resolution') {
              if (continuityResolutionIds && !continuityResolutionIds.has(link.sourceRecordId)) {
                errors.push(`findings[${i}].verifiedExecutionLink.sourceRecordId "${link.sourceRecordId}" is not in continuityResolutionIds.`);
              }
            } else if (link.relationshipType === 'follow_up_conversion') {
              if (followUpMeetingIds && !followUpMeetingIds.has(link.sourceRecordId)) {
                errors.push(`findings[${i}].verifiedExecutionLink.sourceRecordId "${link.sourceRecordId}" is not in followUpMeetingIds.`);
              }
            }
          }
        } else if (f.verifiedExecutionLink !== undefined) {
          errors.push(`findings[${i}] has hasVerifiedExecutionLink=false but supplies verifiedExecutionLink.`);
        }

        validateScopeMembership(
          f.projectId,
          [f.sourceTaskId, f.verifiedExecutionLink?.linkedTaskId],
          Array.isArray(f.sourceRecordingIds) ? f.sourceRecordingIds : [],
          `findings[${i}]`,
          authorizedProjects,
          authorizedTasks,
          authorizedRecordings,
          errors
        );
        validateEvidenceRef(f.evidenceInsightId, f.projectId, 'continuity', `findings[${i}]`, options, errors);
      }
    }
    validateStructuredAgendaRef(cont.structuredAgendaRef, cont, errors, authorizedProjects, authorizedRecordings, authorizedTasks);
  } else {
    errors.push('Unrecognized intelligence section shape.');
  }

  return { valid: errors.length === 0, errors };
}
