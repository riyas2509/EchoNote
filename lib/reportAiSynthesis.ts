import crypto from 'crypto';
import { ThinkingLevel, Type } from '@google/genai';
import {
  AiQuotaIntegrityError,
  isConfirmedAiNonExecutionError,
  type ReserveAiRequestResult,
} from './aiRequestQuotaService.ts';
import type {
  IntelligenceEvaluationStatus,
  ReportAiConclusion,
  ReportAiReason,
  ReportAiRecommendation,
  ReportAiSynthesisSection,
  ReportConfidenceLevel,
  ReportDeterministicIntelligence,
  ReportIntelligencePeriod,
  ReportProvenanceMetadata,
} from '../types.ts';

export const AI_EVIDENCE_MAX_ITEMS_PER_PROJECT = 40;
export const AI_EVIDENCE_PORTFOLIO_MAX_ITEMS = 80;
export const AI_EVIDENCE_MAX_STATEMENT_CHARS = 240;
export const AI_SYNTHESIS_MAX_CONCLUSIONS = 10;
export const AI_SYNTHESIS_MAX_RECOMMENDATIONS = 10;
export const AI_SYNTHESIS_MAX_TEXT_CHARS = 500;
export const AI_SYNTHESIS_MAX_SHORT_CHARS = 160;
export const AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM = 5;

export type AiEvidenceSourceType =
  | 'execution_signal'
  | 'risk_finding'
  | 'continuity_finding'
  | 'metric_population';

export type AiEvidenceClassification = 'deterministic_finding' | 'recorded_fact';

export interface AiEvidenceCatalogItem {
  evidenceId: string;
  sourceRecordId: string;
  sourceType: AiEvidenceSourceType;
  projectId: string;
  classification: AiEvidenceClassification;
  statement: string;
  reference: string;
  reportingPeriod?: ReportIntelligencePeriod;
}

export interface AiEvidenceCatalog {
  reportType: 'project_status' | 'management_review';
  scopeId: string;
  period: ReportIntelligencePeriod;
  authorizedProjectIds: string[];
  items: AiEvidenceCatalogItem[];
  itemsById: Map<string, AiEvidenceCatalogItem>;
  isTruncated: boolean;
  dataIncomplete: boolean;
  limitations: string[];
  warnings: string[];
}

export interface BuildAiEvidenceCatalogInput {
  reportType: 'project_status' | 'management_review';
  scopeId: string;
  period: ReportIntelligencePeriod;
  authorizedProjectIds: string[];
  deterministicIntelligence?: ReportDeterministicIntelligence;
  provenance?: ReportProvenanceMetadata;
  isTruncated?: boolean;
  warnings?: string[];
}

function isPlainObject(val: unknown): val is Record<string, any> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function boundText(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 3)}...`;
}

function computeDeterministicEvidenceId(
  projectId: string,
  sourceType: AiEvidenceSourceType,
  sourceRecordId: string,
  reference: string
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${projectId}|${sourceType}|${sourceRecordId}|${reference}`)
    .digest('hex')
    .slice(0, 16);
  return `ev_${digest}`;
}

/**
 * Pure server-side evidence catalog builder for Phase 5D AI synthesis.
 * Accepts only server-assembled authorized report artifacts; never queries Firestore,
 * never accepts client-supplied evidence IDs, and excludes raw transcripts and prior AI text.
 */
export function buildReportAiEvidenceCatalog(input: BuildAiEvidenceCatalogInput): AiEvidenceCatalog {
  const {
    reportType,
    scopeId,
    period,
    authorizedProjectIds,
    deterministicIntelligence: di,
    provenance,
    isTruncated: inputTruncated = false,
    warnings: inputWarnings = [],
  } = input;

  const allowedProjects = new Set(
    (authorizedProjectIds || []).filter((p): p is string => isNonEmptyString(p)).map((p) => p.trim())
  );

  const items: AiEvidenceCatalogItem[] = [];
  const itemsById = new Map<string, AiEvidenceCatalogItem>();
  const perProjectCounts = new Map<string, number>();
  const limitationsSet = new Set<string>();
  const warningsSet = new Set<string>();
  let catalogCapped = false;

  for (const w of inputWarnings) {
    if (isNonEmptyString(w)) warningsSet.add(w.trim());
  }

  const pushItem = (candidate: Omit<AiEvidenceCatalogItem, 'evidenceId'>) => {
    if (!allowedProjects.has(candidate.projectId)) return;
    if (items.length >= AI_EVIDENCE_PORTFOLIO_MAX_ITEMS) {
      catalogCapped = true;
      return;
    }
    const projCount = perProjectCounts.get(candidate.projectId) || 0;
    if (projCount >= AI_EVIDENCE_MAX_ITEMS_PER_PROJECT) {
      catalogCapped = true;
      return;
    }
    const evidenceId = computeDeterministicEvidenceId(
      candidate.projectId,
      candidate.sourceType,
      candidate.sourceRecordId,
      candidate.reference
    );
    if (itemsById.has(evidenceId)) return;

    const item: AiEvidenceCatalogItem = {
      ...candidate,
      evidenceId,
      statement: boundText(candidate.statement, AI_EVIDENCE_MAX_STATEMENT_CHARS),
    };
    items.push(item);
    itemsById.set(evidenceId, item);
    perProjectCounts.set(candidate.projectId, projCount + 1);
  };

  let anySectionIncomplete = Boolean(inputTruncated);
  let anySectionTruncated = Boolean(inputTruncated);

  const trackSectionMeta = (
    sec?: { status: string; warnings?: string[]; limitations?: string[]; historicalDataLimitations?: string[] }
  ) => {
    if (!sec) return;
    if (sec.status === 'truncated') anySectionTruncated = true;
    if (['partial', 'truncated', 'insufficient_data', 'unsupported', 'failed'].includes(sec.status)) {
      anySectionIncomplete = true;
    }
    for (const l of sec.limitations || sec.historicalDataLimitations || []) {
      if (isNonEmptyString(l)) limitationsSet.add(l.trim());
    }
    for (const w of sec.warnings || []) {
      if (isNonEmptyString(w)) warningsSet.add(w.trim());
    }
  };

  // 1. Prioritize deterministic execution risks
  if (di?.riskEvaluation) {
    trackSectionMeta(di.riskEvaluation);
    for (const r of di.riskEvaluation.risks || []) {
      if (!isNonEmptyString(r.riskId) || !isNonEmptyString(r.projectId)) continue;
      pushItem({
        sourceRecordId: r.sourceTaskId || r.riskId,
        sourceType: 'risk_finding',
        projectId: r.projectId,
        classification: 'deterministic_finding',
        statement: `[${r.severity.toUpperCase()} ${r.riskType}] ${r.title}: ${r.evidence}`,
        reference: r.riskId,
        reportingPeriod: di.riskEvaluation.period,
      });
    }
  }

  // 2. Deterministic factual execution signals
  if (di?.executionSignals) {
    trackSectionMeta(di.executionSignals);
    for (const s of di.executionSignals.signals || []) {
      if (!isNonEmptyString(s.signalId) || !isNonEmptyString(s.projectId)) continue;
      pushItem({
        sourceRecordId: s.sourceTaskId || s.signalId,
        sourceType: 'execution_signal',
        projectId: s.projectId,
        classification: 'deterministic_finding',
        statement: `[${s.signalType}] ${s.title}: ${s.evidence}`,
        reference: s.signalId,
        reportingPeriod: di.executionSignals.period,
      });
    }
  }

  // 3. Deterministic continuity findings (preserving verified vs unverified status; no raw transcripts)
  if (di?.continuity) {
    trackSectionMeta(di.continuity);
    for (const c of di.continuity.findings || []) {
      if (!isNonEmptyString(c.itemId) || !isNonEmptyString(c.projectId)) continue;
      const linkLabel = c.hasVerifiedExecutionLink ? 'verified_link' : 'unverified_link';
      pushItem({
        sourceRecordId: c.sourceTaskId || c.itemId,
        sourceType: 'continuity_finding',
        projectId: c.projectId,
        classification: 'deterministic_finding',
        statement: `[${c.category} | ${linkLabel}] ${c.title}: ${c.reason}`,
        reference: c.itemId,
        reportingPeriod: di.continuity.period,
      });
    }
  }

  // 4. Deterministic metric populations from provenance (never previously_generated_ai_content or recorded_statement)
  if (provenance?.reportingContext) {
    const rc = provenance.reportingContext;
    if (rc.isTruncated) {
      anySectionTruncated = true;
      anySectionIncomplete = true;
      limitationsSet.add('Report provenance indicated truncated source collection.');
    }
    const cleanMissing = Array.isArray(rc.missingCategories)
      ? rc.missingCategories.filter((c): c is string => isNonEmptyString(c)).map((c) => c.trim())
      : [];
    if (cleanMissing.length > 0) {
      anySectionIncomplete = true;
      limitationsSet.add(`Provenance reported missing evidence categories: ${cleanMissing.join(', ')}.`);
    }
    for (const l of rc.limitations || []) {
      if (isNonEmptyString(l)) {
        anySectionIncomplete = true;
        limitationsSet.add(l.trim());
      }
    }
    for (const cl of rc.capabilityLimitations || []) {
      if (isNonEmptyString(cl)) {
        limitationsSet.add(cl.trim());
      }
    }
  }

  if (provenance?.evidenceItems) {
    for (const ev of provenance.evidenceItems) {
      if (ev.classification !== 'deterministic_finding' && ev.classification !== 'recorded_fact') continue;
      if (ev.quality?.dataCompleteness === 'partial' || ev.quality?.dataCompleteness === 'empty') {
        anySectionIncomplete = true;
        limitationsSet.add(
          `Provenance evidence item "${ev.insightId}" (${ev.category}) reported ${ev.quality.dataCompleteness} data completeness.`
        );
      }
      for (const l of ev.limitations || []) {
        if (isNonEmptyString(l)) {
          anySectionIncomplete = true;
          limitationsSet.add(l.trim());
        }
      }
      const pop = ev.sourcePopulation;
      if (pop?.isTruncated) {
        anySectionTruncated = true;
        anySectionIncomplete = true;
        limitationsSet.add('Provenance metric population was truncated; omitted records were not evaluated.');
      }
      if (!pop || !Array.isArray(pop.sourceProjectIds) || pop.sourceProjectIds.length !== 1) continue;
      const pid = pop.sourceProjectIds[0];
      pushItem({
        sourceRecordId: ev.insightId,
        sourceType: 'metric_population',
        projectId: pid,
        classification: ev.classification,
        statement: ev.statement,
        reference: `${ev.category}:${ev.insightId}`,
        reportingPeriod: period,
      });
    }
  }

  if (catalogCapped) {
    anySectionTruncated = true;
    anySectionIncomplete = true;
    limitationsSet.add(
      `AI evidence catalog reached bounded limits (${AI_EVIDENCE_MAX_ITEMS_PER_PROJECT}/project, ${AI_EVIDENCE_PORTFOLIO_MAX_ITEMS} total); lower-priority items omitted.`
    );
  }

  if (items.length === 0) {
    limitationsSet.add('No eligible deterministic or recorded evidence items were available for AI synthesis.');
  }

  return {
    reportType,
    scopeId,
    period,
    authorizedProjectIds: Array.from(allowedProjects),
    items,
    itemsById,
    isTruncated: anySectionTruncated,
    dataIncomplete: anySectionIncomplete,
    limitations: Array.from(limitationsSet),
    warnings: Array.from(warningsSet),
  };
}

export interface ValidateAiSynthesisContext {
  catalog: AiEvidenceCatalog;
  isPortfolio: boolean;
  authorizedProjectIds: string[];
  period: ReportIntelligencePeriod;
}

export interface AiSynthesisValidationResult {
  valid: boolean;
  section: ReportAiSynthesisSection;
  rejectedReasons: string[];
}

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const VALID_CONFIDENCE = new Set<ReportConfidenceLevel>(['low', 'medium', 'high']);

const UNSUPPORTED_TREND_REGEX =
  /\b(improv(?:ed|ing|ement)|deteriorat(?:ed|ing|ion)|worsen(?:ed|ing)|trend(?:ing|ed)?|declin(?:ed|ing)|increas(?:ed|ing)|rose|fell|slow(?:ed|ing)|accelerat(?:ed|ing)|over recent (?:weeks|months|quarters)|historical(?:ly)? (?:declin|increas|improv))\b/i;

const UNSUPPORTED_CAUSAL_REGEX =
  /\b(caused by|directly caused|solely because of|proves that|led to|resulted from|resulted in|driven by|because of)\b/i;

function capConfidence(
  requested: ReportConfidenceLevel,
  catalog: AiEvidenceCatalog
): ReportConfidenceLevel {
  if (!catalog.dataIncomplete) return requested;
  if (catalog.isTruncated) {
    return requested === 'high' ? 'medium' : requested;
  }
  return 'low';
}

function deriveEvidenceStrength(
  citedItems: AiEvidenceCatalogItem[],
  catalog: AiEvidenceCatalog
): ReportConfidenceLevel {
  if (citedItems.length === 0 || catalog.dataIncomplete) {
    return catalog.isTruncated && citedItems.length > 0 ? 'medium' : 'low';
  }
  const hasMetricOrRisk = citedItems.some(
    (it) => it.sourceType === 'risk_finding' || it.sourceType === 'execution_signal' || it.sourceType === 'metric_population'
  );
  return hasMetricOrRisk ? 'high' : 'medium';
}

function validateCitationsAndAttribution(
  rawIds: unknown,
  itemProjectId: unknown,
  label: string,
  context: ValidateAiSynthesisContext,
  errors: string[]
): AiEvidenceCatalogItem[] {
  const { catalog, isPortfolio, authorizedProjectIds } = context;
  const allowedProjects = new Set(authorizedProjectIds);

  if (!isNonEmptyString(itemProjectId)) {
    errors.push(`${label}.projectId must be a non-empty string.`);
    return [];
  }
  const pid = itemProjectId.trim();
  if (pid === 'portfolio') {
    if (!isPortfolio) {
      errors.push(`${label}.projectId cannot be "portfolio" in a single-project report.`);
      return [];
    }
  } else {
    if (!allowedProjects.has(pid)) {
      errors.push(`${label}.projectId "${pid}" is outside authorizedProjectIds.`);
      return [];
    }
    if (!isPortfolio && pid !== catalog.scopeId) {
      errors.push(`${label}.projectId "${pid}" mismatches report project "${catalog.scopeId}".`);
      return [];
    }
  }

  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    errors.push(`${label}.supportingEvidenceIds must be a non-empty array.`);
    return [];
  }

  const cited: AiEvidenceCatalogItem[] = [];
  const seen = new Set<string>();
  for (const rawId of rawIds) {
    if (!isNonEmptyString(rawId)) {
      errors.push(`${label}.supportingEvidenceIds contains an empty or non-string ID.`);
      return [];
    }
    const id = rawId.trim();
    if (seen.has(id)) {
      errors.push(`${label}.supportingEvidenceIds contains duplicate evidence ID "${id}".`);
      return [];
    }
    seen.add(id);
    const found = catalog.itemsById.get(id);
    if (!found) {
      errors.push(`${label}.supportingEvidenceIds references unknown or unauthorized evidence ID "${id}".`);
      return [];
    }
    if (pid !== 'portfolio' && found.projectId !== pid) {
      errors.push(`${label} cites evidence "${id}" from project "${found.projectId}" inside project "${pid}".`);
      return [];
    }
    cited.push(found);
  }

  if (pid === 'portfolio') {
    const distinctProjects = new Set(cited.map((c) => c.projectId));
    if (distinctProjects.size < 2) {
      errors.push(`${label} claims portfolio-level attribution without citing evidence from multiple projects.`);
      return [];
    }
  }

  return cited;
}

function validateLimitationsArray(raw: unknown, label: string, errors: string[]): string[] {
  if (!Array.isArray(raw)) {
    errors.push(`${label}.limitations must be an array of strings.`);
    return [];
  }
  if (raw.length > AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM) {
    errors.push(`${label}.limitations exceeds maximum of ${AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM} entries.`);
    return [];
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (!isNonEmptyString(entry) || entry.trim().length > AI_SYNTHESIS_MAX_TEXT_CHARS) {
      errors.push(`${label}.limitations contains an empty, non-string, or oversized entry.`);
      return [];
    }
    out.push(entry.trim());
  }
  return out;
}

/**
 * Enforces AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM (5) after all server-side disclosures are added.
 * Critical server disclosures (portfolio coverage, truncation, incomplete-data) take priority over
 * model-supplied limitations so no critical disclosure is ever silently discarded.
 */
function finalizeItemLimitations(
  modelLimitations: string[],
  serverDisclosures: string[]
): string[] {
  const uniqueServer = Array.from(new Set(serverDisclosures.filter(isNonEmptyString).map((s) => s.trim())));
  const serverSet = new Set(uniqueServer);
  const uniqueModel = Array.from(
    new Set(modelLimitations.filter((m) => isNonEmptyString(m) && !serverSet.has(m.trim())).map((m) => m.trim()))
  );

  if (uniqueServer.length === 0) {
    return uniqueModel.slice(0, AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM);
  }
  if (uniqueServer.length <= AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM) {
    const remainingSlots = AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM - uniqueServer.length;
    return [...uniqueModel.slice(0, remainingSlots), ...uniqueServer];
  }
  const head = uniqueServer.slice(0, AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM - 1);
  const consolidated = boundText(
    `Additional disclosures: ${uniqueServer.slice(AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM - 1).join(' ')}`,
    AI_SYNTHESIS_MAX_TEXT_CHARS
  );
  return [...head, consolidated];
}

/**
 * Pure server-side validator for Gemini-generated report conclusions and recommendations.
 * Never throws on malformed input; rejects unsupported citations, cross-project leaks,
 * unapproved recommendations, and unsupported causal/trend claims, and derives evidenceStrength
 * on the server rather than trusting model-supplied strength values.
 */
export function validateAiSynthesisOutput(
  rawOutput: unknown,
  context: ValidateAiSynthesisContext
): AiSynthesisValidationResult {
  const { catalog, period } = context;
  const rejectedReasons: string[] = [];
  const baseLimitations = [...catalog.limitations];
  const baseWarnings = [...catalog.warnings];

  if (catalog.items.length === 0) {
    return {
      valid: true,
      rejectedReasons: [],
      section: {
        status: 'insufficient_data',
        period,
        conclusions: [],
        recommendations: [],
        limitations: baseLimitations.length > 0 ? baseLimitations : ['No eligible evidence items were available for AI synthesis.'],
        warnings: baseWarnings,
      },
    };
  }

  if (!isPlainObject(rawOutput)) {
    return {
      valid: false,
      rejectedReasons: ['AI synthesis output must be a plain JSON object.'],
      section: {
        status: 'failed',
        period,
        conclusions: [],
        recommendations: [],
        limitations: baseLimitations,
        warnings: baseWarnings,
        failureReason: 'AI synthesis output was malformed and could not be validated.',
      },
    };
  }

  const rawConclusions = Array.isArray(rawOutput.conclusions) ? rawOutput.conclusions : null;
  const rawRecommendations = Array.isArray(rawOutput.recommendations) ? rawOutput.recommendations : null;
  if (!rawConclusions || !rawRecommendations) {
    return {
      valid: false,
      rejectedReasons: ['AI synthesis output must include conclusions and recommendations arrays.'],
      section: {
        status: 'failed',
        period,
        conclusions: [],
        recommendations: [],
        limitations: baseLimitations,
        warnings: baseWarnings,
        failureReason: 'AI synthesis output was missing required conclusions or recommendations arrays.',
      },
    };
  }

  if (rawConclusions.length > AI_SYNTHESIS_MAX_CONCLUSIONS) {
    rejectedReasons.push(`conclusions exceeded maximum bound (${AI_SYNTHESIS_MAX_CONCLUSIONS}); excess items rejected.`);
  }
  if (rawRecommendations.length > AI_SYNTHESIS_MAX_RECOMMENDATIONS) {
    rejectedReasons.push(`recommendations exceeded maximum bound (${AI_SYNTHESIS_MAX_RECOMMENDATIONS}); excess items rejected.`);
  }

  const validConclusions: ReportAiConclusion[] = [];
  const seenConcIds = new Set<string>();
  for (let i = 0; i < Math.min(rawConclusions.length, AI_SYNTHESIS_MAX_CONCLUSIONS); i++) {
    const c = rawConclusions[i];
    const label = `conclusions[${i}]`;
    const itemErrors: string[] = [];

    if (!isPlainObject(c)) {
      rejectedReasons.push(`${label} must be an object.`);
      continue;
    }
    if (!isNonEmptyString(c.conclusionId) || c.conclusionId.trim().length > AI_SYNTHESIS_MAX_SHORT_CHARS) {
      itemErrors.push(`${label}.conclusionId must be a bounded non-empty string.`);
    } else if (seenConcIds.has(c.conclusionId.trim())) {
      itemErrors.push(`${label}.conclusionId "${c.conclusionId}" is duplicated.`);
    }
    if (!isNonEmptyString(c.category) || c.category.trim().length > AI_SYNTHESIS_MAX_SHORT_CHARS) {
      itemErrors.push(`${label}.category must be a bounded non-empty string.`);
    }
    if (!isNonEmptyString(c.statement) || c.statement.trim().length > AI_SYNTHESIS_MAX_TEXT_CHARS) {
      itemErrors.push(`${label}.statement must be a bounded non-empty string (<= ${AI_SYNTHESIS_MAX_TEXT_CHARS} chars).`);
    }
    if (c.origin !== 'ai_interpretation') {
      itemErrors.push(`${label}.origin must be exactly "ai_interpretation".`);
    }
    if (!VALID_CONFIDENCE.has(c.interpretationConfidence)) {
      itemErrors.push(`${label}.interpretationConfidence must be "low", "medium", or "high".`);
    }
    if (isNonEmptyString(c.statement)) {
      if (!period.historicalComparisonSupported && UNSUPPORTED_TREND_REGEX.test(c.statement)) {
        itemErrors.push(`${label} makes an unsupported historical trend claim without historical snapshot support.`);
      }
      if (UNSUPPORTED_CAUSAL_REGEX.test(c.statement)) {
        itemErrors.push(`${label} makes an unsupported deterministic causal claim.`);
      }
    }

    const cited = validateCitationsAndAttribution(c.supportingEvidenceIds, c.projectId, label, context, itemErrors);
    const itemLimitations = validateLimitationsArray(c.limitations, label, itemErrors);

    if (itemErrors.length > 0) {
      rejectedReasons.push(...itemErrors);
      continue;
    }

    const cid = c.conclusionId.trim();
    seenConcIds.add(cid);
    const derivedStrength = deriveEvidenceStrength(cited, catalog);
    const cappedConfidence = capConfidence(c.interpretationConfidence, catalog);
    const serverDisclosures: string[] = [];
    if (c.projectId.trim() === 'portfolio') {
      const citedProjSet = new Set(cited.map((it) => it.projectId));
      const catalogProjSet = new Set(catalog.items.map((it) => it.projectId));
      if (citedProjSet.size < catalogProjSet.size) {
        serverDisclosures.push(
          `Portfolio-level synthesis cites ${citedProjSet.size} of ${catalogProjSet.size} projects with eligible evidence (${Array.from(citedProjSet).join(', ')}).`
        );
      }
    }
    if (catalog.isTruncated) {
      serverDisclosures.push('Underlying deterministic report data was truncated; omitted records were not evaluated.');
    }
    if (catalog.dataIncomplete) {
      serverDisclosures.push('Underlying deterministic report data was partial or incomplete.');
    }
    const finalLimitations = finalizeItemLimitations(itemLimitations, serverDisclosures);

    validConclusions.push({
      conclusionId: cid,
      category: c.category.trim(),
      statement: c.statement.trim(),
      origin: 'ai_interpretation',
      projectId: c.projectId.trim(),
      supportingEvidenceIds: cited.map((it) => it.evidenceId),
      reportingPeriod: period,
      evidenceStrength: derivedStrength,
      interpretationConfidence: cappedConfidence,
      limitations: finalLimitations,
    });
  }

  const validRecommendations: ReportAiRecommendation[] = [];
  const seenRecIds = new Set<string>();
  for (let i = 0; i < Math.min(rawRecommendations.length, AI_SYNTHESIS_MAX_RECOMMENDATIONS); i++) {
    const r = rawRecommendations[i];
    const label = `recommendations[${i}]`;
    const itemErrors: string[] = [];

    if (!isPlainObject(r)) {
      rejectedReasons.push(`${label} must be an object.`);
      continue;
    }
    if (!isNonEmptyString(r.recommendationId) || r.recommendationId.trim().length > AI_SYNTHESIS_MAX_SHORT_CHARS) {
      itemErrors.push(`${label}.recommendationId must be a bounded non-empty string.`);
    } else if (seenRecIds.has(r.recommendationId.trim())) {
      itemErrors.push(`${label}.recommendationId "${r.recommendationId}" is duplicated.`);
    }
    if (!isNonEmptyString(r.proposedAction) || r.proposedAction.trim().length > AI_SYNTHESIS_MAX_TEXT_CHARS) {
      itemErrors.push(`${label}.proposedAction must be a bounded non-empty string (<= ${AI_SYNTHESIS_MAX_TEXT_CHARS} chars).`);
    }
    if (!isNonEmptyString(r.rationale) || r.rationale.trim().length > AI_SYNTHESIS_MAX_TEXT_CHARS) {
      itemErrors.push(`${label}.rationale must be a bounded non-empty string (<= ${AI_SYNTHESIS_MAX_TEXT_CHARS} chars).`);
    }
    if (!isNonEmptyString(r.expectedOutcomeHypothesis) || r.expectedOutcomeHypothesis.trim().length > AI_SYNTHESIS_MAX_TEXT_CHARS) {
      itemErrors.push(`${label}.expectedOutcomeHypothesis must be a bounded non-empty string.`);
    }
    if (!VALID_PRIORITIES.has(r.priority)) {
      itemErrors.push(`${label}.priority must be "low", "medium", "high", or "urgent".`);
    }
    if (!isNonEmptyString(r.priorityJustification) || r.priorityJustification.trim().length > AI_SYNTHESIS_MAX_TEXT_CHARS) {
      itemErrors.push(`${label}.priorityJustification must be a bounded non-empty string.`);
    }
    if (r.requiresHumanApproval !== true) {
      itemErrors.push(`${label}.requiresHumanApproval must be strictly true.`);
    }
    const combinedText = `${r.proposedAction || ''} ${r.rationale || ''} ${r.expectedOutcomeHypothesis || ''}`;
    if (!period.historicalComparisonSupported && UNSUPPORTED_TREND_REGEX.test(combinedText)) {
      itemErrors.push(`${label} makes an unsupported historical trend claim.`);
    }
    if (UNSUPPORTED_CAUSAL_REGEX.test(combinedText)) {
      itemErrors.push(`${label} makes an unsupported deterministic causal claim.`);
    }

    const cited = validateCitationsAndAttribution(r.supportingEvidenceIds, r.projectId, label, context, itemErrors);
    const itemLimitations = validateLimitationsArray(r.limitations, label, itemErrors);

    if (itemErrors.length > 0) {
      rejectedReasons.push(...itemErrors);
      continue;
    }

    const rid = r.recommendationId.trim();
    seenRecIds.add(rid);
    const hyp = r.expectedOutcomeHypothesis.trim();
    const labeledHypothesis = /\bhypothesis\b/i.test(hyp) ? hyp : `Hypothesis: ${hyp}`;
    const serverDisclosures: string[] = [];
    if (r.projectId.trim() === 'portfolio') {
      const citedProjSet = new Set(cited.map((it) => it.projectId));
      const catalogProjSet = new Set(catalog.items.map((it) => it.projectId));
      if (citedProjSet.size < catalogProjSet.size) {
        serverDisclosures.push(
          `Portfolio-level recommendation cites ${citedProjSet.size} of ${catalogProjSet.size} projects with eligible evidence (${Array.from(citedProjSet).join(', ')}).`
        );
      }
    }
    if (catalog.isTruncated) {
      serverDisclosures.push('Recommendation is based on truncated underlying data and requires human approval.');
    }
    if (catalog.dataIncomplete) {
      serverDisclosures.push('Recommendation is based on partial or incomplete underlying data and requires human approval.');
    }
    const finalLimitations = finalizeItemLimitations(itemLimitations, serverDisclosures);

    validRecommendations.push({
      recommendationId: rid,
      projectId: r.projectId.trim(),
      proposedAction: r.proposedAction.trim(),
      rationale: r.rationale.trim(),
      supportingEvidenceIds: cited.map((it) => it.evidenceId),
      expectedOutcomeHypothesis: boundText(labeledHypothesis, AI_SYNTHESIS_MAX_TEXT_CHARS),
      priority: r.priority,
      priorityJustification: r.priorityJustification.trim(),
      limitations: finalLimitations,
      requiresHumanApproval: true,
    });
  }

  const totalValid = validConclusions.length + validRecommendations.length;
  const limitations = [...baseLimitations];
  if (rejectedReasons.length > 0) {
    limitations.push(`${rejectedReasons.length} generated AI insight/validation check(s) were rejected for lacking valid evidence or schema compliance.`);
  }

  let status: IntelligenceEvaluationStatus;
  let failureReason: string | undefined;
  if (totalValid === 0) {
    status = 'failed';
    if (rejectedReasons.length > 0) {
      failureReason = 'Generated AI conclusions and recommendations failed grounding or schema validation.';
    } else {
      failureReason = 'AI synthesis returned no conclusions or recommendations despite available eligible evidence.';
      rejectedReasons.push(failureReason);
    }
  } else if (rejectedReasons.length > 0 || catalog.dataIncomplete) {
    status = catalog.isTruncated && rejectedReasons.length === 0 ? 'truncated' : 'partial';
  } else {
    status = 'complete';
  }

  return {
    valid: status !== 'failed',
    rejectedReasons,
    section: {
      status,
      period,
      conclusions: validConclusions,
      recommendations: validRecommendations,
      limitations,
      warnings: baseWarnings,
      ...(failureReason ? { failureReason } : {}),
    },
  };
}

export const REPORT_AI_SYNTHESIS_FEATURE_NAME = 'Report Intelligence Synthesis';
export const REPORT_AI_SYNTHESIS_MODEL = 'gemini-3-flash-preview';
export const REPORT_AI_SYNTHESIS_TIMEOUT_MS = 20_000;
/**
 * Default and maximum allowed output-token budget for Phase 5D.2 report synthesis.
 * Callers may request a smaller positive integer budget, but values above this cap
 * are clamped and invalid values (<= 0, NaN, non-finite, or < 1) fall back to this default.
 */
export const REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS = 2048;

export function resolveBoundedMaxOutputTokens(requested?: number): number {
  if (requested === undefined) {
    return REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS;
  }
  if (typeof requested !== 'number' || !Number.isFinite(requested)) {
    return REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS;
  }
  const floored = Math.floor(requested);
  if (floored < 1) {
    return REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS;
  }
  return Math.min(floored, REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS);
}

export interface GeminiModelsLike {
  generateContent(params: {
    model: string;
    contents: any;
    config?: any;
  }): Promise<{
    text?: string;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
    };
  }>;
}

export interface GeminiClientLike {
  models: GeminiModelsLike;
}

export interface ReportAiQuotaServiceLike {
  reserveAiRequest(params: {
    userId: string;
    featureName: string;
    idempotencyKey?: string;
    nowMs?: number;
  }): Promise<ReserveAiRequestResult>;
  settleAiRequest(params: {
    userId: string;
    reservationId: string;
    operationId: string;
    nowMs?: number;
  }): Promise<{ settled: true; alreadySettled: boolean }>;
  releaseAiRequest(params: {
    userId: string;
    reservationId: string;
    operationId: string;
    reason?: string;
    nowMs?: number;
  }): Promise<{ released: true; alreadyReleased: boolean }>;
  markAiReservationRecoveryRequired(params: {
    userId: string;
    reservationId: string;
    operationId: string;
    reason?: string;
    nowMs?: number;
  }): Promise<void>;
}

export class AiSynthesisAuthorizationError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number = 403
  ) {
    super(`[${code}] ${message}`);
    this.name = 'AiSynthesisAuthorizationError';
  }
}

export class AiSynthesisAccountingError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number = 500
  ) {
    super(`[${code}] ${message}`);
    this.name = 'AiSynthesisAccountingError';
  }
}

class AiSynthesisTimeoutError extends Error {
  public readonly code = 'AI_PROVIDER_TIMEOUT';
  constructor(timeoutMs: number) {
    super(`AI synthesis provider call timed out after ${timeoutMs}ms.`);
    this.name = 'AiSynthesisTimeoutError';
  }
}

const AUTHORIZATION_FAILURE_CODES = new Set([
  'UNAUTHENTICATED',
  'USER_PROFILE_NOT_FOUND',
  'ACCOUNT_SUSPENDED',
  'SUBSCRIPTION_ENTITLEMENT_INVALID',
  'SUBSCRIPTION_NOT_FOUND',
  'SUBSCRIPTION_STATUS_INVALID',
  'SUBSCRIPTION_EXPIRY_INVALID',
  'FORBIDDEN_RESERVATION',
]);

export const REPORT_AI_SYNTHESIS_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    conclusions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          conclusionId: { type: Type.STRING },
          category: { type: Type.STRING },
          statement: { type: Type.STRING },
          origin: { type: Type.STRING },
          projectId: { type: Type.STRING },
          supportingEvidenceIds: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          interpretationConfidence: { type: Type.STRING },
          limitations: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        required: [
          'conclusionId',
          'category',
          'statement',
          'origin',
          'projectId',
          'supportingEvidenceIds',
          'interpretationConfidence',
          'limitations',
        ],
      },
    },
    recommendations: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          recommendationId: { type: Type.STRING },
          projectId: { type: Type.STRING },
          proposedAction: { type: Type.STRING },
          rationale: { type: Type.STRING },
          supportingEvidenceIds: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          expectedOutcomeHypothesis: { type: Type.STRING },
          priority: { type: Type.STRING },
          priorityJustification: { type: Type.STRING },
          limitations: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          requiresHumanApproval: { type: Type.BOOLEAN },
        },
        required: [
          'recommendationId',
          'projectId',
          'proposedAction',
          'rationale',
          'supportingEvidenceIds',
          'expectedOutcomeHypothesis',
          'priority',
          'priorityJustification',
          'limitations',
          'requiresHumanApproval',
        ],
      },
    },
  },
  required: ['conclusions', 'recommendations'],
};

export interface BuildReportAiSynthesisPromptInput {
  catalog: AiEvidenceCatalog;
  deterministicIntelligence?: ReportDeterministicIntelligence;
}

/**
 * Builds a bounded, server-assembled prompt exclusively from the authorized evidence catalog,
 * deterministic evaluation statuses, reporting period, limitations, and warnings.
 */
export function buildReportAiSynthesisPrompt(input: BuildReportAiSynthesisPromptInput): string {
  const { catalog, deterministicIntelligence: di } = input;
  const isPortfolio = catalog.reportType === 'management_review';

  const evaluationStatuses = {
    executionSignals: di?.executionSignals
      ? { status: di.executionSignals.status, totalSignals: di.executionSignals.totalSignals }
      : { status: 'not_evaluated', totalSignals: 0 },
    riskEvaluation: di?.riskEvaluation
      ? { status: di.riskEvaluation.status, totalRisks: di.riskEvaluation.totalRisks }
      : { status: 'not_evaluated', totalRisks: 0 },
    continuity: di?.continuity
      ? {
          status: di.continuity.status,
          unresolvedItemsCount: di.continuity.unresolvedItemsCount,
          totalFindings: di.continuity.findings.length,
        }
      : { status: 'not_evaluated', unresolvedItemsCount: 0, totalFindings: 0 },
  };

  const payload = {
    reportType: catalog.reportType,
    scopeId: catalog.scopeId,
    isPortfolio,
    authorizedProjectIds: catalog.authorizedProjectIds,
    reportingPeriod: catalog.period,
    evaluationStatuses,
    dataCompleteness: {
      isTruncated: catalog.isTruncated,
      dataIncomplete: catalog.dataIncomplete,
      limitations: catalog.limitations.slice(0, 20).map((l) => boundText(l, AI_SYNTHESIS_MAX_TEXT_CHARS)),
      warnings: catalog.warnings.slice(0, 20).map((w) => boundText(w, AI_SYNTHESIS_MAX_TEXT_CHARS)),
    },
    evidenceCatalog: catalog.items.map((item) => ({
      evidenceId: item.evidenceId,
      projectId: item.projectId,
      sourceType: item.sourceType,
      classification: item.classification,
      reference: item.reference,
      statement: item.statement,
    })),
  };

  return [
    'You are an enterprise project intelligence synthesizer for EchoNote.',
    'Generate ONLY evidence-grounded conclusions and actionable recommendations strictly from the JSON payload below.',
    '',
    'MANDATORY RULES:',
    '1. Cite ONLY evidenceId values present in evidenceCatalog.supportingEvidenceIds must be a non-empty array of valid evidenceId strings.',
    '2. Do NOT invent evidence IDs, project IDs, metrics, dates, or external facts.',
    '3. Every conclusion must have origin="ai_interpretation" and interpretationConfidence in {"low","medium","high"}.',
    isPortfolio
      ? '4. Portfolio attribution: set projectId="portfolio" ONLY when supportingEvidenceIds span at least 2 distinct projects; otherwise set projectId to the exact single projectId of the cited items.'
      : `4. Single-project scope: every item must set projectId="${catalog.scopeId}" and cite only evidence from "${catalog.scopeId}".`,
    '5. Recommendations are proposals ONLY: every recommendation MUST set requiresHumanApproval=true and priority in {"low","medium","high","urgent"}.',
    '6. Every recommendation expectedOutcomeHypothesis MUST be explicitly labelled as a hypothesis (e.g., start with "Hypothesis: ").',
    '7. Do NOT make unsupported deterministic causal claims (avoid "caused by", "led to", "proves that", "resulted from", "driven by", "because of").',
    catalog.period.historicalComparisonSupported
      ? '8. Only state historical comparisons directly supported by the supplied evidence.'
      : '8. Historical comparison is NOT supported for this period: do NOT make historical trend claims (avoid "improving", "worsening", "trending", "declining", "increasing", "over recent weeks").',
    `9. Keep conclusions <= ${AI_SYNTHESIS_MAX_CONCLUSIONS}, recommendations <= ${AI_SYNTHESIS_MAX_RECOMMENDATIONS}, text fields <= ${AI_SYNTHESIS_MAX_TEXT_CHARS} chars, and limitations <= ${AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM} strings per item.`,
    '',
    'SERVER_AUTHORIZED_REPORT_CONTEXT_JSON:',
    JSON.stringify(payload),
  ].join('\n');
}

export interface SynthesizeReportIntelligenceInput {
  userId: string;
  includeAiSynthesis?: boolean;
  reportType: 'project_status' | 'management_review';
  scopeId: string;
  period: ReportIntelligencePeriod;
  authorizedProjectIds: string[];
  deterministicIntelligence?: ReportDeterministicIntelligence;
  provenance?: ReportProvenanceMetadata;
  catalog?: AiEvidenceCatalog;
  isTruncated?: boolean;
  warnings?: string[];
  idempotencyKey?: string;
  aiClient?: GeminiClientLike | null;
  quotaService?: ReportAiQuotaServiceLike | null;
  model?: string;
  timeoutMs?: number;
  maxOutputTokens?: number;
  isNonExecutionError?: (err: unknown) => boolean;
}

export type SynthesizeQuotaOutcome =
  | 'not_attempted'
  | 'quota_exhausted'
  | 'settled'
  | 'released'
  | 'recovery_required';

export interface SynthesizeReportIntelligenceResult {
  attempted: boolean;
  skippedReason?: 'not_opted_in' | 'insufficient_evidence';
  section?: ReportAiSynthesisSection;
  outcomeReason?: ReportAiReason;
  deterministicFallbackPreserved: true;
  quotaOutcome: SynthesizeQuotaOutcome;
  validationRejectedReasons?: string[];
  usage?: {
    model: string;
    inputTokens: number;
    outputTokens: number;
  };
}

function deriveValidationOutcomeReason(
  sectionStatus: IntelligenceEvaluationStatus,
  rejectedReasons: string[]
): ReportAiReason | undefined {
  if (sectionStatus === 'failed') {
    return 'validation_failed';
  }
  if (sectionStatus === 'truncated') {
    return 'truncated_data';
  }
  if (sectionStatus === 'partial') {
    // Deterministic precedence: rejected content takes precedence over incomplete evidence
    return rejectedReasons.length > 0 ? 'partial_validation' : 'insufficient_evidence';
  }
  if (sectionStatus === 'insufficient_data') {
    return 'insufficient_evidence';
  }
  return undefined;
}

function buildFailedAiSection(
  catalog: AiEvidenceCatalog,
  period: ReportIntelligencePeriod,
  failureReason: string,
  extraLimitation?: string
): ReportAiSynthesisSection {
  const limitations = [...catalog.limitations];
  if (extraLimitation && !limitations.includes(extraLimitation)) {
    limitations.push(extraLimitation);
  }
  return {
    status: 'failed',
    period,
    conclusions: [],
    recommendations: [],
    limitations,
    warnings: [...catalog.warnings],
    failureReason,
  };
}

/**
 * Metered Gemini synthesis adapter for Phase 5D.2.
 * Enforces explicit opt-in, bounded server-assembled evidence, non-HTTP-terminating
 * AiRequestQuotaService lifecycle (reserve -> generateContent -> settle -> parse -> validate),
 * bounded timeout with ambiguous-failure recovery preservation, and deterministic fallback.
 */
export async function synthesizeReportIntelligence(
  input: SynthesizeReportIntelligenceInput
): Promise<SynthesizeReportIntelligenceResult> {
  const {
    userId,
    includeAiSynthesis,
    reportType,
    scopeId,
    period,
    authorizedProjectIds,
    deterministicIntelligence,
    provenance,
    isTruncated,
    warnings,
    idempotencyKey,
    aiClient,
    quotaService,
    model = REPORT_AI_SYNTHESIS_MODEL,
    timeoutMs = REPORT_AI_SYNTHESIS_TIMEOUT_MS,
    maxOutputTokens = REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS,
    isNonExecutionError = isConfirmedAiNonExecutionError,
  } = input;

  // 1. Explicit opt-in gate
  if (includeAiSynthesis !== true) {
    return {
      attempted: false,
      skippedReason: 'not_opted_in',
      section: undefined,
      deterministicFallbackPreserved: true,
      quotaOutcome: 'not_attempted',
    };
  }

  // 2. Build or use server-assembled authorized evidence catalog
  const catalog =
    input.catalog ??
    buildReportAiEvidenceCatalog({
      reportType,
      scopeId,
      period,
      authorizedProjectIds,
      deterministicIntelligence,
      provenance,
      isTruncated,
      warnings,
    });

  // 3. Empty evidence skips Gemini and quota reservation completely
  if (catalog.items.length === 0) {
    return {
      attempted: false,
      skippedReason: 'insufficient_evidence',
      section: {
        status: 'insufficient_data',
        period,
        conclusions: [],
        recommendations: [],
        limitations:
          catalog.limitations.length > 0
            ? [...catalog.limitations]
            : ['No eligible deterministic or recorded evidence items were available for AI synthesis.'],
        warnings: [...catalog.warnings],
      },
      outcomeReason: 'insufficient_evidence',
      deterministicFallbackPreserved: true,
      quotaOutcome: 'not_attempted',
    };
  }

  // 4. Verify provider configuration before reserving quota
  if (!aiClient || !aiClient.models || typeof aiClient.models.generateContent !== 'function') {
    return {
      attempted: false,
      section: buildFailedAiSection(
        catalog,
        period,
        'AI synthesis is currently unavailable because the AI provider is not configured.',
        'AI synthesis provider configuration is unavailable in this environment.'
      ),
      outcomeReason: 'provider_unconfigured',
      deterministicFallbackPreserved: true,
      quotaOutcome: 'not_attempted',
    };
  }

  // 5. Require quota service (never bypass metering)
  if (!quotaService) {
    throw new AiSynthesisAccountingError(
      'AiRequestQuotaService is required when AI synthesis is opted in.',
      'AI_QUOTA_SERVICE_UNAVAILABLE',
      500
    );
  }

  // 6. Reserve quota before inference
  let reserveRes: ReserveAiRequestResult;
  try {
    reserveRes = await quotaService.reserveAiRequest({
      userId,
      featureName: REPORT_AI_SYNTHESIS_FEATURE_NAME,
      idempotencyKey,
    });
  } catch (err: any) {
    const code = err instanceof AiQuotaIntegrityError ? err.code : err?.code || 'AI_QUOTA_RESERVATION_ERROR';
    throw new AiSynthesisAccountingError(
      'AI quota reservation failed due to an accounting error.',
      code,
      500
    );
  }

  if (reserveRes.ok === false) {
    if (reserveRes.code === 'AI_REQUEST_LIMIT_EXCEEDED') {
      return {
        attempted: false,
        section: buildFailedAiSection(
          catalog,
          period,
          'AI synthesis was skipped because your AI request quota has been reached.',
          'AI request quota limit reached; deterministic report intelligence remains intact.'
        ),
        outcomeReason: 'quota_exhausted',
        deterministicFallbackPreserved: true,
        quotaOutcome: 'quota_exhausted',
      };
    }

    if (AUTHORIZATION_FAILURE_CODES.has(reserveRes.code)) {
      throw new AiSynthesisAuthorizationError(
        reserveRes.message || 'Authorization or subscription entitlement check failed.',
        reserveRes.code,
        reserveRes.status || 403
      );
    }

    throw new AiSynthesisAccountingError(
      reserveRes.message || 'AI quota reservation could not be completed.',
      reserveRes.code,
      reserveRes.status || 409
    );
  }

  if (reserveRes.alreadySettled) {
    throw new AiSynthesisAccountingError(
      'This idempotent AI synthesis request has already been completed and settled.',
      'AI_REQUEST_ALREADY_SETTLED',
      409
    );
  }

  const { reservationId, operationId } = reserveRes;
  const prompt = buildReportAiSynthesisPrompt({
    catalog,
    deterministicIntelligence,
  });

  // 7. Bounded provider call with AbortController timeout (no automatic retry)
  const effectiveTimeoutMs = Math.max(1, Math.min(timeoutMs, REPORT_AI_SYNTHESIS_TIMEOUT_MS));
  const effectiveMaxOutputTokens = resolveBoundedMaxOutputTokens(maxOutputTokens);
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  let response: Awaited<ReturnType<GeminiModelsLike['generateContent']>>;
  try {
    const providerPromise = aiClient.models.generateContent({
      model,
      contents: [{ parts: [{ text: prompt }] }],
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        maxOutputTokens: effectiveMaxOutputTokens,
        responseMimeType: 'application/json',
        responseSchema: REPORT_AI_SYNTHESIS_RESPONSE_SCHEMA,
        abortSignal: controller.signal,
      },
    });

    // Prevent unhandled rejection if provider rejects after timeout race has settled
    Promise.resolve(providerPromise).catch(() => {});

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new AiSynthesisTimeoutError(effectiveTimeoutMs);
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, effectiveTimeoutMs);
    });

    response = await Promise.race([providerPromise, timeoutPromise]);
  } catch (providerErr: any) {
    if (!timedOut && isNonExecutionError(providerErr)) {
      try {
        await quotaService.releaseAiRequest({
          userId,
          reservationId,
          operationId,
          reason: typeof providerErr?.code === 'string' ? providerErr.code : 'confirmed_non_execution',
        });
      } catch (releaseErr: any) {
        const code =
          releaseErr instanceof AiQuotaIntegrityError
            ? releaseErr.code
            : releaseErr?.code || 'AI_RELEASE_FAILED';
        throw new AiSynthesisAccountingError(
          'AI quota release failed after confirmed non-execution.',
          code,
          500
        );
      }
      return {
        attempted: true,
        section: buildFailedAiSection(
          catalog,
          period,
          'AI synthesis could not be executed for this request; deterministic report intelligence remains intact.',
          'AI provider confirmed request non-execution before inference.'
        ),
        outcomeReason: 'provider_non_execution',
        deterministicFallbackPreserved: true,
        quotaOutcome: 'released',
      };
    }

    // Ambiguous provider failure or local timeout: preserve reservation for reconciliation
    const recoveryReason = timedOut
      ? 'provider_timeout'
      : typeof providerErr?.code === 'string' && providerErr.code.trim()
        ? providerErr.code.trim().slice(0, 64)
        : 'ambiguous_provider_error';
    try {
      await quotaService.markAiReservationRecoveryRequired({
        userId,
        reservationId,
        operationId,
        reason: recoveryReason,
      });
    } catch (recoveryErr: any) {
      const code =
        recoveryErr instanceof AiQuotaIntegrityError
          ? recoveryErr.code
          : recoveryErr?.code || 'AI_RECOVERY_MARK_FAILED';
      throw new AiSynthesisAccountingError(
        'Failed to preserve ambiguous AI reservation for reconciliation.',
        code,
        500
      );
    }

    return {
      attempted: true,
      section: buildFailedAiSection(
        catalog,
        period,
        timedOut
          ? 'AI synthesis timed out before completion; deterministic report intelligence remains intact.'
          : 'AI synthesis encountered a temporary provider error; deterministic report intelligence remains intact.',
        timedOut
          ? 'AI synthesis request timed out and was not retried.'
          : 'AI synthesis provider request failed with an uncertain execution outcome.'
      ),
      outcomeReason: timedOut ? 'provider_timeout' : 'provider_error',
      deterministicFallbackPreserved: true,
      quotaOutcome: 'recovery_required',
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  // 8. NON-NEGOTIABLE: Settle quota immediately upon successful Gemini inference,
  //    BEFORE extracting, parsing, or validating the generated output.
  try {
    await quotaService.settleAiRequest({
      userId,
      reservationId,
      operationId,
    });
  } catch (settleErr: any) {
    const code =
      settleErr instanceof AiQuotaIntegrityError
        ? settleErr.code
        : settleErr?.code || 'AI_SETTLEMENT_FAILED';
    throw new AiSynthesisAccountingError(
      'AI synthesis completed but quota settlement failed due to an accounting error.',
      code,
      500
    );
  }

  // 9. Extract and parse JSON ONLY after successful settlement (no refund on malformed output)
  const usage = {
    model,
    inputTokens: response?.usageMetadata?.promptTokenCount || 0,
    outputTokens: response?.usageMetadata?.candidatesTokenCount || 0,
  };

  let parsedOutput: unknown;
  try {
    const rawCandidate = response?.text;
    const rawText = typeof rawCandidate === 'string' ? rawCandidate.trim() : '';
    if (!rawText) {
      throw new Error('Empty response text');
    }
    parsedOutput = JSON.parse(rawText);
  } catch {
    return {
      attempted: true,
      section: buildFailedAiSection(
        catalog,
        period,
        'AI synthesis returned malformed output and could not be validated.',
        'AI synthesis response was not valid structured JSON.'
      ),
      outcomeReason: 'malformed_output',
      deterministicFallbackPreserved: true,
      quotaOutcome: 'settled',
      validationRejectedReasons: ['AI synthesis response was empty or invalid JSON.'],
      usage,
    };
  }

  // 10. Validate against authoritative server-side evidence catalog & rules
  const validation = validateAiSynthesisOutput(parsedOutput, {
    catalog,
    isPortfolio: reportType === 'management_review',
    authorizedProjectIds: catalog.authorizedProjectIds,
    period,
  });
  const outcomeReason = deriveValidationOutcomeReason(
    validation.section.status,
    validation.rejectedReasons
  );

  return {
    attempted: true,
    section: validation.section,
    ...(outcomeReason ? { outcomeReason } : {}),
    deterministicFallbackPreserved: true,
    quotaOutcome: 'settled',
    ...(validation.rejectedReasons.length > 0
      ? { validationRejectedReasons: validation.rejectedReasons }
      : {}),
    usage,
  };
}
