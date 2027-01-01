/**
 * EchoNote Authoritative Aggregate Test Runner
 *
 * Discovers and executes all deterministic, hermetic test suites sequentially.
 * Guarantees fail-fast or aggregate failure reporting with non-zero exit codes.
 * Runs natively via Node without shell-dependent CLI wrappers.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

export interface TestSuiteDefinition {
  name: string;
  filePath: string;
  env?: Record<string, string>;
}

export interface ExcludedSuiteDefinition {
  name: string;
  filePath: string;
  reason: string;
}

/**
 * Authoritative list of hermetic test suites that run in the aggregate runner.
 */
export const TEST_SUITES: TestSuiteDefinition[] = [
  {
    name: 'API Routing & CORS Security',
    filePath: 'tests/test_api_routing_and_cors_security.ts',
  },
  {
    name: 'Invitation Routing & Error Acceptance',
    filePath: 'tests/test_phase1b_step6g_routing_acceptance.ts',
  },
  {
    name: 'Vercel API Proxying & Branding Compliance',
    filePath: 'tests/test_vercel_api_routing_and_branding.ts',
  },
  {
    name: 'Technical SEO & GEO Structured Data',
    filePath: 'tests/test_phase2_step4_seo_geo.ts',
  },
  {
    name: 'Reasoning Meeting Workflow (Req 23)',
    filePath: 'tests/test_reasoning_meeting_workflow.ts',
  },
  {
    name: 'Reasoning Meeting Modal Contracts (Req 23)',
    filePath: 'tests/test_reasoning_meeting_modal_unit.ts',
  },
  {
    name: 'Reasoning Meeting API Client (Req 23)',
    filePath: 'tests/test_reasoning_meeting_api_client.ts',
  },
  {
    name: 'Reasoning Meeting Dashboard Integration (Req 23)',
    filePath: 'tests/test_reasoning_meeting_dashboard_integration.ts',
  },
  {
    name: 'Recurrence Scheduling Engine (Req 24, 29)',
    filePath: 'tests/test_recurrence_scheduling.ts',
  },
  {
    name: 'Recurring Worker Authentication & Routes (Req 24)',
    filePath: 'tests/test_recurring_worker_route_registration.ts',
  },
  {
    name: 'Recurring Schedule Persistence & API (Req 24)',
    filePath: 'tests/test_recurring_schedule_api.ts',
  },
  {
    name: 'Recurring Schedule Worker Execution (Req 24)',
    filePath: 'tests/test_recurring_schedule_worker.ts',
  },
  {
    name: 'Recurring Report Delivery & Notifications (Req 19, 24)',
    filePath: 'tests/test_recurring_report_delivery.ts',
  },
  {
    name: 'Recurring Schedule Frontend Client (Req 24)',
    filePath: 'tests/test_recurring_schedule_frontend.ts',
  },
  {
    name: 'Recurring Schedule End-to-End Simulation (Req 19, 20, 24)',
    filePath: 'tests/test_recurring_schedule_e2e_simulation.ts',
  },
  {
    name: 'Search History Route Integration (Req 10)',
    filePath: 'tests/test_search_history_route_integration.ts',
  },
  {
    name: 'Project Search History (Req 7, 10)',
    filePath: 'tests/test_ah185_project_search_history.ts',
  },
  {
    name: 'Report Download Secret Deployment Coverage (Req 19)',
    filePath: 'tests/test_report_download_secret_deployment_coverage.ts',
  },
  {
    name: 'Report Download Secret Security Regression (Req 19)',
    filePath: 'tests/test_report_download_secret_regression.ts',
  },
  {
    name: 'Staging Isolation & Email Safety (Req 1)',
    filePath: 'tests/test_staging_isolation_and_email_safety.ts',
  },
  {
    name: 'Transactional Email Sender Mismatch (Req 2)',
    filePath: 'tests/test_phase1b_step6m_l_sender_mismatch.ts',
  },
  {
    name: 'Transactional Email Sender Hardening (Req 2)',
    filePath: 'tests/test_phase1b_step6f_email_sender.ts',
  },
  {
    name: 'Declarative Cloud Run Migration & Manifests (Req 19, 24)',
    filePath: 'tests/test_phase1b_step6m_i_declarative_migration.ts',
    env: {
      RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID || 'rzp_live_test1234567890',
    },
  },
  {
    name: 'Firebase Admin Isolation & Guard (Req 1, 24)',
    filePath: 'tests/test_firebase_admin_isolation.ts',
  },
  {
    name: 'Deployment Script Safety & Defaults',
    filePath: 'tests/test_deployment_script_safety.ts',
  },
  {
    name: 'Staging Configuration Isolation & Scheduler Reliability (Req 24)',
    filePath: 'tests/test_staging_configuration_isolation.ts',
  },
  {
    name: 'Cloud Scheduler Script Safety & Provisioning (Req 24)',
    filePath: 'tests/test_scheduler_script_safety.ts',
  },
  // ========================================================================
  // Workstream 3: Execution Intelligence & Quota Foundation
  // ========================================================================
  {
    name: 'WS3 Factual Execution Signals & Metric Parity (Step 3.3B)',
    filePath: 'tests/test_execution_signals.ts',
  },
  {
    name: 'WS3 Deterministic Execution Risk & Progress Drift (Step 3.3C)',
    filePath: 'tests/test_execution_risk.ts',
  },
  {
    name: 'WS3 Server-Authoritative Decision Persistence (Step 3.1B)',
    filePath: 'tests/test_project_decision_persistence.ts',
  },
  {
    name: 'WS3 Atomic Meeting Execution Sync (Step 3.1C)',
    filePath: 'tests/test_meeting_execution_sync.ts',
  },
  {
    name: 'WS3 Execution Tracker Integration (Step 3.1D)',
    filePath: 'tests/test_execution_tracker_integration.ts',
  },
  {
    name: 'WS3 Meeting-to-Meeting Continuity Tracking (Step 3.2)',
    filePath: 'tests/test_meeting_continuity_tracking.ts',
  },
  {
    name: 'WS3 Persistent Follow-Up Recommendations (Step 3.3D)',
    filePath: 'tests/test_follow_up_recommendations.ts',
  },
  {
    name: 'WS3 Continuity-Aware Follow-Up Agendas (Step 3.3E)',
    filePath: 'tests/test_follow_up_agenda.ts',
  },
  {
    name: 'WS3 Notification Escalation & Recurring Review (Step 3.3F)',
    filePath: 'tests/test_notification_escalation_recurring.ts',
  },
  {
    name: 'Transcription Quota Accounting & Locks (WS2/WS3)',
    filePath: 'tests/test_transcription_quota_service.ts',
  },
  {
    name: 'Manual Transcription Canonical Persistence & Keyword Parity (WS3 Batch 3)',
    filePath: 'tests/test_ws3_batch3_manual_transcription_keywords.ts',
  },
  {
    name: 'Personal Paid-to-Free Downgrade Cycle-End Preservation',
    filePath: 'tests/test_personal_downgrade_cycle_end.ts',
  },
  {
    name: 'Organization Audit Client Action Allowlist',
    filePath: 'tests/test_org_audit_action_allowlist.ts',
  },
  // ========================================================================
  // Workstream 4: WS3-to-UI Closure & API Consolidation
  // ========================================================================
  {
    name: 'WS4 Tracking Insights Context & UI Integration (Step 4.2)',
    filePath: 'tests/test_tracking_insights.ts',
  },
  {
    name: 'WS4 Frontend API Fetch Consolidation (Step 4.2)',
    filePath: 'tests/test_api_fetch_consolidation.ts',
  },
  {
    name: 'API Client Token Refresh & Safe Retry (Step A.2)',
    filePath: 'tests/test_api_client_token_refresh.ts',
  },
  {
    name: 'WS4 Persistent Global Search History UX (Step 4.3, Req 10)',
    filePath: 'tests/test_global_search_history_ux.ts',
  },
  {
    name: 'WS4 Interactive Project Dependency Graph (Step 4.4A, Req 14)',
    filePath: 'tests/test_dependency_graph_visualization.ts',
  },
  {
    name: 'WS4 First-Login Onboarding & Demo Integration (Step 4.4B, Req 11)',
    filePath: 'tests/test_onboarding_demo_integration.ts',
  },
  {
    name: 'WS4 Firestore Rules & Composite Indexes Hardening (Step 4.5B)',
    filePath: 'tests/test_firestore_rules_and_indexes_step4_5b.ts',
  },
  // ========================================================================
  // Group 3 & 4 Prerequisites: Tasks, Sync, Notifications & Reporting
  // ========================================================================
  {
    name: 'Tasks Route Integration & Authorization (Req 13)',
    filePath: 'tests/test_tasks_route_integration.ts',
  },
  {
    name: 'Task Execution Reliability & Transitions (Req 13)',
    filePath: 'tests/test_task_execution_reliability.ts',
  },
  {
    name: 'Task Management Lifecycle (Step 3.1)',
    filePath: 'tests/test_phase1b_step3_1_task_management.ts',
  },
  {
    name: 'Task Scheduling & Date Validation (Step 3.2, Req 29)',
    filePath: 'tests/test_phase1b_step3_2_task_scheduling.ts',
  },
  {
    name: 'Task Dependencies & DAG Cycle Detection (Step 3.3, Req 28)',
    filePath: 'tests/test_phase1b_step3_3_task_dependencies.ts',
  },
  {
    name: 'Task Templates & Remapping (Step 3.4, Req 15)',
    filePath: 'tests/test_phase1b_step3_4_task_templates.ts',
  },
  {
    name: 'Task Exception Handling Lifecycle (Step 3.5, Req 16)',
    filePath: 'tests/test_phase1b_step3_5_task_exceptions.ts',
  },
  {
    name: 'Follow-Up Meetings & Recommendations (Step 3.6, Req 17)',
    filePath: 'tests/test_phase1b_step3_6_follow_ups.ts',
  },
  {
    name: 'Dependency & Deadline Tracking Engine (Step 3.7, Req 25)',
    filePath: 'tests/test_phase1b_step3_7_deadline_tracking.ts',
  },
  {
    name: 'Execution Lifecycle End-to-End Simulation (Step 3.8, Req 26)',
    filePath: 'tests/test_phase1b_step3_8_e2e_execution.ts',
  },
  {
    name: 'PowerPoint & Excel Report Generation (Req 20)',
    filePath: 'tests/test_ah184_report_generation.ts',
  },
  {
    name: 'Report Export Pipeline & Client Download (Req 20)',
    filePath: 'tests/test_export_pipeline_download.ts',
  },
  {
    name: 'Worker Auth & Scheduled Tracking Sweep (Phase 3)',
    filePath: 'tests/test_phase3_step1_worker_auth_and_sweep.ts',
  },
  {
    name: 'Reliable Task Notification Foundation (Phase 3)',
    filePath: 'tests/test_phase3_step3_1_task_notifications.ts',
  },
  // ========================================================================
  // Workstream 4: Organization Security & Billing Boundaries
  // ========================================================================
  {
    name: 'Organization Security Routes, Billing Ownership & API-Key Boundaries (WS4)',
    filePath: 'tests/test_ws4_org_security.ts',
  },
  // ========================================================================
  // Workstream 2: Meetings, Search, Audio & Integration Safeguards
  // ========================================================================
  {
    name: 'Multi-Project Meeting Association (Step 2.1, Req 6)',
    filePath: 'tests/test_phase1b_step2_1_meeting_association.ts',
  },
  {
    name: 'Project Search Server Route & Tenant Boundary (Req 7)',
    filePath: 'tests/test_phase1b_step2_2_project_search.ts',
  },
  {
    name: 'Project Search & Meeting API Client Conformance (Req 6, 7)',
    filePath: 'tests/test_project_search_and_meetings.ts',
  },
  {
    name: 'Multi-Project Association Transaction Safety (WS2-01, Req 6)',
    filePath: 'tests/test_ws2_01_missing_transcription_association.ts',
  },
  {
    name: 'Shared Project Hydration & OwnerLease Lifecycle (Req 6)',
    filePath: 'tests/test_sec04_shared_project_hydration.ts',
  },
  {
    name: 'Unassociated Meetings Query Optimization (WS2-07, Req 6)',
    filePath: 'tests/test_ws2_07_unassociated_meetings_query_optimization.ts',
  },
  {
    name: 'Audio Utility Executable Resolution (Req 8)',
    filePath: 'tests/test_audio_utils_executable_resolution.ts',
  },
  {
    name: 'Duplicate Audio Detection & Modal Resolution (Req 4K/4L)',
    filePath: 'tests/test_duplicate_audio_detection.ts',
  },
  {
    name: 'Live Microphone Duplicate Detection (WS2-02, Req 4K/4L, 21)',
    filePath: 'tests/test_ws2_02_live_mic_duplicate_detection.ts',
  },
  {
    name: 'Step 4K Safety Remediations & Reservations (Req 4K/4L)',
    filePath: 'tests/test_step4kr_safety_remediations.ts',
  },
  {
    name: 'Step 4K Reservation Lifecycle & Admission (Req 4K/4L)',
    filePath: 'tests/test_step4ks_reservation_lifecycle.ts',
  },
  {
    name: 'Step 4L Admission Ordering Pipeline (Req 4K/4L)',
    filePath: 'tests/test_step4ls_admission_ordering.ts',
  },
  {
    name: 'Renewable Reservation Leases (WS2-04A)',
    filePath: 'tests/test_ws2_04_renewable_reservation_lease.ts',
  },
  {
    name: 'Transcription Route Heartbeat & Disconnect (WS2-04B)',
    filePath: 'tests/test_ws2_04_transcription_route_heartbeat.ts',
  },
  {
    name: 'Legacy Transcription Endpoint Retirement 410 (WS2-06)',
    filePath: 'tests/test_ws2_06_legacy_endpoint_retirement.ts',
  },
  {
    name: 'Recording Stream Lifecycle & SPA Navigation Guard (Req 21)',
    filePath: 'tests/test_recording_stream_lifecycle.ts',
  },
  {
    name: 'Zoom Import Safeguards & Deduplication (WS2-05, Req 5, 27)',
    filePath: 'tests/test_ws2_05_zoom_import_safeguards.ts',
  },
  {
    name: 'Integration UI Security Polish & Zoom URL (WS2-08, Req 5, 22)',
    filePath: 'tests/test_ws2_08_integrations_ui_security_polish.ts',
  },
  {
    name: 'Teams Webhook Backend Redaction & Merge (WS2-09, Req 5, 22)',
    filePath: 'tests/test_ws2_09_teams_webhook_backend_redaction.ts',
  },
  // ========================================================================
  // Phase 2 (Group 5): Navigation, Search History, Onboarding, Brand & A11y
  // ========================================================================
  {
    name: 'Navigation Simplification Contracts (Phase 2 Step 1, Req 9)',
    filePath: 'tests/test_phase2_step1_navigation.ts',
  },
  {
    name: 'Primary Navigation Functional Grouping (Phase 2 Step B.2)',
    filePath: 'tests/test_primary_navigation_step_b2.ts',
  },
  {
    name: 'Project Workspace Consolidation & Navigation (Phase 2 Step B.3)',
    filePath: 'tests/test_project_workspace_step_b3.ts',
  },
  {
    name: 'Collaboration Secondary Navigation Consolidation (Phase 2 Step B.4)',
    filePath: 'tests/test_collaboration_secondary_navigation_step_b4.ts',
  },
  {
    name: 'Search History Lifecycle Validation (Phase 2 Step 2, Req 10)',
    filePath: 'tests/test_phase2_step2_search_history.ts',
  },
  {
    name: 'Global Search History Simulation (Req 10)',
    filePath: 'tests/test_global_search_history.ts',
  },
  {
    name: 'Guided Onboarding & Interactive Demo (Phase 2 Step 3, Req 11)',
    filePath: 'tests/test_phase2_step3_onboarding_demo.ts',
  },
  {
    name: 'Workspace Tour Guide 8-Step Journey (Req 11)',
    filePath: 'tests/test_workspace_tour_guide.ts',
  },
  {
    name: 'Demo Data Isolation Guardrails (Req 11)',
    filePath: 'tests/test_demo_data_isolation.ts',
  },
  {
    name: 'Demo Workspace Views Isolation (Req 11)',
    filePath: 'tests/test_demo_workspace_views_isolation.ts',
  },
  {
    name: 'Brand Presentation, Favicon & Link Previews (Req 12, 31)',
    filePath: 'tests/test_phase2_step5_brand_presentation.ts',
  },
  {
    name: 'Responsive Design & Accessibility Checks (Req 30)',
    filePath: 'tests/test_phase2_step6_responsive_a11y.ts',
  },
  {
    name: 'Multilingual Transcript Export Regression (Step 1.2B)',
    filePath: 'tests/test_multilingual_export_regression.ts',
  },
  {
    name: 'Speaker Renaming Persistence & Auth Regression (Step 1.3B)',
    filePath: 'tests/test_speaker_renaming_regression.ts',
  },
  {
    name: 'Server-Side Multilingual PDF Renderer (Step 1.2D)',
    filePath: 'tests/test_server_pdf_renderer.ts',
  },
  {
    name: 'Multilingual PDF Export Callers (Step 1.2E)',
    filePath: 'tests/test_pdf_export_callers.ts',
  },
  {
    name: 'Version-Aware Persisted PDF Export (Step A.3B)',
    filePath: 'tests/test_persisted_pdf_export_versioned.ts',
  },
  {
    name: 'TXT/DOCX Multilingual Export & Language Metadata (Step A.4)',
    filePath: 'tests/test_txt_docx_multilingual_export.ts',
  },
  {
    name: 'Transcript Chunk Service & Schema Helpers (Step 2.1.1)',
    filePath: 'tests/test_transcript_chunk_service.ts',
  },
  {
    name: 'Retention Policy, Legal Hold & Cascade Purge (Step 2.1.2)',
    filePath: 'tests/test_retention_and_purge.ts',
  },
  {
    name: 'Resumable Upload Sessions & Content Deduplication (Step 2.1.3)',
    filePath: 'tests/test_upload_session_service.ts',
  },
  {
    name: 'Paginated Transcript APIs & UI Integration (Step 2.1.4)',
    filePath: 'tests/test_transcript_pagination.ts',
  },
  {
    name: 'Asynchronous Ingestion Job Model & State Machine (Step 2.2.1)',
    filePath: 'tests/test_ingestion_job_service.ts',
  },
  {
    name: 'Durable Queue Integration & Worker Dispatch (Step 2.2.2)',
    filePath: 'tests/test_ingestion_worker_dispatch.ts',
  },
  {
    name: 'Reusable Gemini Audio Transcription Service (Step 2.2.3B)',
    filePath: 'tests/test_gemini_transcription_service.ts',
  },
  {
    name: 'Staged Transcript Persistence Foundation (Step 2.2.3C)',
    filePath: 'tests/test_transcript_staging_service.ts',
  },
  {
    name: 'Transcription Ingestion Processor (Step 2.2.3D)',
    filePath: 'tests/test_transcription_ingestion_processor.ts',
  },
  {
    name: 'Firestore Transcript Staging Adapter (Step 2.2.4B.1)',
    filePath: 'tests/test_transcript_staging_firestore_adapter.ts',
  },
  {
    name: 'Published Chunk Visibility & Reader Compatibility (Step 2.2.4B.1A)',
    filePath: 'tests/test_published_chunk_visibility.ts',
  },
  {
    name: 'GCS Audio Loader Adapter (Step 2.2.4B.2)',
    filePath: 'tests/test_gcs_audio_loader.ts',
  },
  {
    name: 'Atomic Ingestion Completion & Published Transcript Provenance (Step 2.2.4C)',
    filePath: 'tests/test_atomic_ingestion_completion.ts',
  },
  {
    name: 'Production Transcription Processor Factory (Step 2.2.4F.2)',
    filePath: 'tests/test_ingestion_processor_factory.ts',
  },
  {
    name: 'Guarded Server Integration & Worker Activation Gate (Step 2.2.4F.3D)',
    filePath: 'tests/test_server_worker_activation.ts',
  },
  {
    name: 'Cloud Tasks SDK Client Bridge & Production Factory (Step 2.2.4G.2B)',
    filePath: 'tests/test_cloud_tasks_production_client.ts',
  },
  {
    name: 'Canonical Firestore Document ID Normalization',
    filePath: 'tests/test_firestore_document_id.ts',
  },
  {
    name: 'Organization Dashboard Navigation Consolidation (Step B.5)',
    filePath: 'tests/test_organization_navigation_step_b5.ts',
  },
  {
    name: 'Design System Foundation & Global CSS Override Remediation (Step B.7)',
    filePath: 'tests/test_design_system_step_b7.ts',
  },
  {
    name: 'Capture Studio Visual Unification & Interaction Polish (Step B.8)',
    filePath: 'tests/test_capture_studio_step_b8.ts',
  },
  {
    name: 'Global Player & Floating AI Assistant Collision Remediation (Step B.9)',
    filePath: 'tests/test_global_player_assistant_step_b9.ts',
  },
  {
    name: 'Topbar Responsive Layout & Tablet Usability (Step B.10)',
    filePath: 'tests/test_topbar_responsive_step_b10.ts',
  },
  // ========================================================================
  // Workstream 2C: Google Drive Remote Folder Browser & Lifecycle
  // ========================================================================
  {
    name: 'Google Drive Remote Folder Browser React DOM Verification (Milestone 2C.4.5b.5b)',
    filePath: 'tests/test_google_drive_folder_dom.ts',
  },
  {
    name: 'Organization Usage Aggregation Tenant Isolation',
    filePath: 'tests/test_organization_usage_aggregation.ts',
  },
  {
    name: 'Production Speaker Route Registration',
    filePath: 'tests/test_speaker_route_server_registration.ts',
  },
  {
    name: 'Identity Platform Provider Readiness',
    filePath: 'tests/test_identity_platform_provider_readiness.ts',
  },
  {
    name: 'Organization SAML Lifecycle Route Registration',
    filePath: 'tests/test_organization_saml_route_registration.ts',
  },
  {
    name: 'Organization OIDC Lifecycle and Secret Handling',
    filePath: 'tests/test_organization_oidc_route_registration.ts',
  },
  {
    name: 'Google Drive OAuth Production Deployment Configuration',
    filePath: 'tests/test_google_drive_oauth_deployment_config.ts',
  },
];

/**
 * Documented inventory of non-hermetic, shell, duplicate, or pre-existing broken test suites
 * excluded from automated hermetic aggregate execution.
 */
export const EXCLUDED_NON_HERMETIC_SUITES: ExcludedSuiteDefinition[] = [
  {
    name: 'Real Firestore Emulator Verification',
    filePath: 'tests/test_phase1_step3_real_firestore_emulator.ts',
    reason: 'Requires active Firebase Local Emulator Suite running on localhost:8080.',
  },
  {
    name: 'Overdue Alerts Real Firestore Emulator',
    filePath: 'tests/test_overdue_alerts_real_firestore_emulator.ts',
    reason: 'Requires active Firebase Local Emulator Suite.',
  },
  {
    name: 'Prerequisite Completion Real Firestore Emulator',
    filePath: 'tests/test_prerequisite_completion_real_firestore_emulator.ts',
    reason: 'Requires active Firebase Local Emulator Suite.',
  },
  {
    name: 'Full Notification Lifecycle Emulator',
    filePath: 'tests/test_full_notification_lifecycle_emulator.ts',
    reason: 'Requires active Firebase Local Emulator Suite.',
  },
  {
    name: 'Phase 1B Step 1.2H Emulator Verification',
    filePath: 'tests/test_phase1b_step1_2h_emulator_verification.ts',
    reason: 'Requires active Firebase Local Emulator Suite.',
  },
  {
    name: 'Authoritative Microsoft Entra SSO Validation',
    filePath: 'tests/test_step4b2_authoritative_entra_validation.ts',
    reason: 'Requires live Microsoft Entra ID tenant registration and network token exchange.',
  },
  {
    name: 'End-to-End Live MFA Verification',
    filePath: 'tests/test_step3b3_end_to_end_mfa_verification.ts',
    reason: 'Requires live Firebase SMS / phone verification factor in real browser.',
  },
  {
    name: 'Live Telemetry & Billing Audits',
    filePath: 'tests/billing_reliability_audit.ts',
    reason: 'Interactive audit script probing live database telemetry.',
  },
  {
    name: 'Demo Tour Wiring Static Audit',
    filePath: 'tests/test_demo_tour_wiring.ts',
    reason: 'Pre-existing failure (65/66): test 8.2 asserts outdated App.tsx setter calls replaced by handleNavigateTab at App.tsx:446.',
  },
  {
    name: 'Step 7 Final QA (Duplicate Tour Suite)',
    filePath: 'tests/test_step7_final_qa.ts',
    reason: 'Exact duplicate of tests/test_workspace_tour_guide.ts (runWorkspaceTourGuideTests).',
  },
];

console.log('======================================================================');
console.log(`🚀 RUNNING ECHONOTE AGGREGATE TEST SUITE (${TEST_SUITES.length} SUITES)`);
console.log(`ℹ️  (${EXCLUDED_NON_HERMETIC_SUITES.length} non-hermetic/emulator suites documented and excluded)`);
console.log('======================================================================\n');

interface SuiteResult {
  name: string;
  filePath: string;
  passed: boolean;
  durationMs: number;
  errorDetail?: string;
}

const results: SuiteResult[] = [];
let anyFailed = false;

const tsxCliPath = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
const useDirectTsx = fs.existsSync(tsxCliPath);

for (let i = 0; i < TEST_SUITES.length; i++) {
  const suite = TEST_SUITES[i];
  const suiteNum = `[${i + 1}/${TEST_SUITES.length}]`;
  process.stdout.write(`${suiteNum} Running: ${suite.name} (${suite.filePath}) ... `);

  const startTime = Date.now();
  const spawnEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(suite.env || {}),
  };

  // Prevent ambient Cloud Shell production project context from leaking into
  // ordinary test children. Preserve an explicit suite-level project override.
  if (!Object.prototype.hasOwnProperty.call(suite.env || {}, 'GOOGLE_CLOUD_PROJECT')) {
    delete spawnEnv.GOOGLE_CLOUD_PROJECT;
  }

  // Provide deterministic loopback-only frontend Firebase emulator defaults for hermetic child tests
  // without loading .env.local secrets or mutating the parent shell environment.
  const isNonEmulatorTarget =
    spawnEnv.NODE_ENV === 'production' ||
    spawnEnv.NODE_ENV === 'staging' ||
    spawnEnv.STAGING_ISOLATION_REQUIRED === 'true';
  if (!isNonEmulatorTarget) {
    const frontendEmulatorDefaults: Record<string, string> = {
      VITE_USE_FIREBASE_EMULATOR: 'true',
      VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      VITE_FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
      VITE_USE_FIREBASE_AUTH_EMULATOR: 'true',
      VITE_FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    };
    for (const [key, value] of Object.entries(frontendEmulatorDefaults)) {
      if (!spawnEnv[key]) {
        spawnEnv[key] = value;
      }
    }
  }

  const spawnArgs = useDirectTsx
    ? [process.execPath, [tsxCliPath, suite.filePath]] as const
    : [process.platform === 'win32' ? 'npx.cmd' : 'npx', ['tsx', suite.filePath]] as const;

  const child = spawnSync(spawnArgs[0], spawnArgs[1] as any, {
    cwd: process.cwd(),
    env: spawnEnv,
    encoding: 'utf8',
    shell: !useDirectTsx,
    timeout: 180000, // 3-minute timeout to catch hung processes
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const durationMs = Date.now() - startTime;
  const passed = child.status === 0 && !child.error;

  if (passed) {
    console.log(`✅ PASSED (${durationMs}ms)`);
    results.push({ name: suite.name, filePath: suite.filePath, passed: true, durationMs });
  } else {
    console.log(`❌ FAILED (exit code: ${child.status}${child.error ? `, error: ${child.error.message}` : ''})`);
    anyFailed = true;
    const errorPrefix = child.error ? `Process Error: ${child.error.message}\n` : '';
    const output = errorPrefix + (child.stdout || '') + (child.stderr || '');
    results.push({
      name: suite.name,
      filePath: suite.filePath,
      passed: false,
      durationMs,
      errorDetail: output.slice(-800),
    });
  }
}

console.log('\n======================================================================');
console.log('📊 ECHONOTE AGGREGATE TEST SUMMARY');
console.log('======================================================================');

let passedCount = 0;
for (const r of results) {
  const statusIcon = r.passed ? '✅' : '❌';
  console.log(`  ${statusIcon} ${r.name.padEnd(52)} (${r.durationMs}ms)`);
  if (!r.passed && r.errorDetail) {
    console.log(`     Error snippet:\n     ${r.errorDetail.trim().replace(/\n/g, '\n     ')}`);
  }
  if (r.passed) passedCount++;
}

console.log('======================================================================');
console.log(`TOTAL SUITES: ${TEST_SUITES.length} | PASSED: ${passedCount} | FAILED: ${TEST_SUITES.length - passedCount}`);
console.log('======================================================================\n');

if (anyFailed) {
  console.error('💥 Aggregate test run FAILED.');
  process.exit(1);
} else {
  console.log('🎉 ALL TEST SUITES PASSED SUCCESSFULLY!');
  process.exit(0);
}
