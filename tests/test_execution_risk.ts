/**
 * Test Suite: Step 3.3C — Deterministic Risk & Progress-Drift Intelligence
 *
 * Covers:
 * 1. Age-tier escalation boundaries, single-tier emission, invalid/missing timestamps.
 * 2. Exclusion of completed, superseded, and cancelled tasks.
 * 3. Single blocked dependency vs multi-task dependency bottlenecks & completed prereqs.
 * 4. Transitive dependency chains and cycle-safe graph traversal.
 * 5. Single deadline extension vs repeated slippage & duplicate activity event dedup.
 * 6. Progress drift across comparable meeting snapshots (proven_regression vs no_recorded_progress).
 * 7. Recording / meetingSession pairing deduplication.
 * 8. Protection against false progress regression from live status or ordinary revisits.
 * 9. Missing or incomparable historical snapshots & limitation reporting.
 * 10. Determinism, threshold configurability, zero input mutation, zero side effects.
 */

import { strict as assert } from 'assert';
import {
  evaluateExecutionRisks,
  type ExecutionRiskReport
} from '../lib/executionRisk.ts';
import {
  calculateDeadlinePropagation
} from '../lib/taskScheduling.ts';

async function runTests() {
  console.log("================================================================================");
  console.log("Running Step 3.3C — Deterministic Risk & Progress-Drift Test Suite");
  console.log("================================================================================\n");

  const projectId = "proj_risk_eval";
  const refDate = "2026-11-11";

  // 1. Age-tier escalation boundaries, invalid timestamps, highest-tier-only
  {
    const report = evaluateExecutionRisks(
      {
        projectId,
        tasks: [
          { id: "t_age_6d", projectId, title: "6 Days Old", status: "pending", createdAt: "2026-11-05T10:00:00Z" },
          { id: "t_age_7d", projectId, title: "7 Days Old", status: "pending", createdAt: "2026-11-04T10:00:00Z" },
          { id: "t_age_14d", projectId, title: "14 Days Old", status: "in_progress", createdAt: "2026-10-28T10:00:00Z" },
          { id: "t_age_30d", projectId, title: "30 Days Old", status: "pending", createdAt: "2026-10-12T10:00:00Z" },
          { id: "t_age_missing", projectId, title: "Missing CreatedAt", status: "pending" },
          { id: "t_age_invalid", projectId, title: "Bad CreatedAt", status: "pending", createdAt: "not-a-timestamp" }
        ]
      },
      { referenceDate: refDate }
    );

    const ageRisks = report.risks.filter(r => r.riskType === 'age_tier_escalation');
    assert.strictEqual(ageRisks.length, 3, "Only valid tasks >= 7d trigger single highest tier (t_age_7d, t_age_14d, t_age_30d)");

    const r7 = ageRisks.find(r => r.sourceTaskId === "t_age_7d")!;
    const r14 = ageRisks.find(r => r.sourceTaskId === "t_age_14d")!;
    const r30 = ageRisks.find(r => r.sourceTaskId === "t_age_30d")!;
    assert.strictEqual(r7.severity, "medium");
    assert.strictEqual(r7.metrics.ageDays, 7);
    assert.strictEqual(r14.severity, "high");
    assert.strictEqual(r14.metrics.ageDays, 14);
    assert.strictEqual(r30.severity, "critical");
    assert.strictEqual(r30.metrics.ageDays, 30);
    assert.ok(r30.evidence.includes("does not assert a missed deadline"), "Age evidence does not falsely assert missed deadline");

    // Verify configurable age tiers override defaults
    const customReport = evaluateExecutionRisks(
      {
        projectId,
        tasks: [{ id: "t_age_7d", projectId, title: "7 Days Old", status: "pending", createdAt: "2026-11-04T10:00:00Z" }]
      },
      { referenceDate: refDate, ageTiersDays: { medium: 10, high: 20, critical: 40 } }
    );
    assert.strictEqual(customReport.risks.filter(r => r.riskType === 'age_tier_escalation').length, 0);
    console.log("  ✓ 1.1 Age-tier escalation enforces exact boundaries, single tier per task, and invalid/missing date rejection");
  }

  // 2. Exclusion of completed, superseded, and cancelled tasks across ALL risk categories
  {
    const baseCreatedAt = "2026-09-01T10:00:00Z";
    const closedTasks = [
      {
        id: "t_done",
        projectId,
        title: "Completed Task",
        status: "completed",
        createdAt: baseCreatedAt,
        activityHistory: [
          { action: "due_date_set", timestamp: "2026-09-02T00:00:00Z", details: "Set due date to 2026-09-10" },
          { action: "due_date_set", timestamp: "2026-09-11T00:00:00Z", details: "Set due date to 2026-10-01" },
          { action: "due_date_set", timestamp: "2026-10-02T00:00:00Z", details: "Set due date to 2026-10-20" }
        ]
      },
      {
        id: "t_sup",
        projectId,
        title: "Superseded Open Task",
        status: "pending",
        createdAt: baseCreatedAt,
        resolution: { outcome: "superseded" },
        activityHistory: [
          { action: "due_date_set", timestamp: "2026-09-02T00:00:00Z", details: "Set due date to 2026-09-10" },
          { action: "due_date_set", timestamp: "2026-09-11T00:00:00Z", details: "Set due date to 2026-10-01" }
        ]
      },
      {
        id: "t_can",
        projectId,
        title: "Cancelled Open Task",
        status: "in_progress",
        createdAt: baseCreatedAt,
        resolution: { outcome: "cancelled" }
      }
    ];

    const report = evaluateExecutionRisks(
      {
        projectId,
        tasks: [
          ...closedTasks,
          { id: "t_downstream_of_closed", projectId, title: "Downstream", status: "pending", prerequisiteTaskIds: ["t_done", "t_sup", "t_can"] }
        ],
        meetingSnapshots: [
          { meetingId: "m1", timestamp: "2026-10-01T10:00:00Z", tasks: [{ taskId: "t_sup", status: "in_progress" }, { taskId: "t_can", status: "in_progress" }] },
          { meetingId: "m2", timestamp: "2026-10-15T10:00:00Z", tasks: [{ taskId: "t_sup", status: "pending" }, { taskId: "t_can", status: "pending" }] }
        ]
      },
      { referenceDate: refDate }
    );
    assert.strictEqual(report.risks.length, 0, "Completed, superseded, and cancelled tasks must emit zero active execution risks");
    console.log("  ✓ 1.2 Completed, superseded, and cancelled tasks excluded across all risk evaluators");
  }

  // 3. Single blocked task vs multi-task dependency bottleneck & fulfilled prereq non-inference
  {
    const report = evaluateExecutionRisks(
      {
        projectId,
        tasks: [
          // Completed prerequisite should NEVER produce a bottleneck risk even with dependents
          { id: "p_done", projectId, title: "Done Prereq", status: "completed" },
          { id: "d_after_done", projectId, title: "Unblocked Child", status: "pending", prerequisiteTaskIds: ["p_done"] },

          // Single non-overdue incomplete prerequisite blocking 1 child -> low severity single_blocked_dependency
          { id: "p_single", projectId, title: "Single Non-Overdue Blocker", status: "in_progress", dueDate: "2026-11-20" },
          { id: "d_single", projectId, title: "Single Waiting Child", status: "pending", prerequisiteTaskIds: ["p_single"] },

          // Incomplete prerequisite blocking 2 direct + 1 transitive = 3 active tasks -> high multi_task_bottleneck
          { id: "p_multi", projectId, title: "Core API Contract", status: "in_progress", dueDate: "2026-11-25" },
          { id: "d_m1", projectId, title: "Frontend Auth", status: "pending", prerequisiteTaskIds: ["p_multi"] },
          { id: "d_m2", projectId, title: "Mobile Client", status: "pending", prerequisiteTaskIds: ["p_multi"] },
          { id: "d_m3_trans", projectId, title: "E2E Launch", status: "pending", prerequisiteTaskIds: ["d_m2"] }
        ]
      },
      { referenceDate: refDate }
    );

    const bnRisks = report.risks.filter(r => r.riskType === 'dependency_bottleneck');
    assert.strictEqual(bnRisks.find(r => r.sourceTaskId === "p_done"), undefined, "Completed prereq must not trigger bottleneck");

    const singleRisk = bnRisks.find(r => r.sourceTaskId === "p_single")!;
    assert.strictEqual(singleRisk.severity, "low");
    assert.strictEqual(singleRisk.metrics.bottleneckKind, "single_blocked_dependency");
    assert.strictEqual(singleRisk.metrics.affectedDownstreamCount, 1);

    const multiRisk = bnRisks.find(r => r.sourceTaskId === "p_multi")!;
    assert.strictEqual(multiRisk.severity, "high");
    assert.strictEqual(multiRisk.metrics.bottleneckKind, "multi_task_bottleneck");
    assert.strictEqual(multiRisk.metrics.affectedDownstreamCount, 3);
    assert.strictEqual(multiRisk.metrics.directDownstreamCount, 2);
    assert.deepStrictEqual(multiRisk.supportingRefs.downstreamTaskIds, ["d_m1", "d_m2", "d_m3_trans"]);
    console.log("  ✓ 1.3 Distinguishes completed dependencies, single blocked tasks, and transitive multi-task bottlenecks");
  }

  // 4. Dependency graph cycle-safe behavior
  {
    const cyclicTasks = [
      { id: "cyc_a", projectId, title: "Cyclic A", status: "pending", prerequisiteTaskIds: ["cyc_b"] },
      { id: "cyc_b", projectId, title: "Cyclic B", status: "pending", prerequisiteTaskIds: ["cyc_a"] },
      { id: "cyc_c", projectId, title: "Blocked Child C", status: "pending", prerequisiteTaskIds: ["cyc_b"] }
    ];

    // Existing propagation calculator rejects cycles cleanly
    const propPreview = calculateDeadlinePropagation(cyclicTasks as any, "cyc_a", { newDueDate: "2026-11-20" });
    assert.strictEqual(propPreview.hasConflicts, true);

    // Risk engine evaluates without infinite recursion and flags hasGraphCycle
    const report = evaluateExecutionRisks({ projectId, tasks: cyclicTasks }, { referenceDate: refDate });
    const riskA = report.risks.find(r => r.riskType === 'dependency_bottleneck' && r.sourceTaskId === 'cyc_a')!;
    assert.ok(riskA);
    assert.strictEqual(riskA.metrics.hasGraphCycle, true);
    assert.strictEqual(riskA.metrics.affectedDownstreamCount, 2); // cyc_b and cyc_c
    console.log("  ✓ 1.4 Dependency bottleneck handles cycles safely while preserving cycle rejection in deadline propagation");
  }

  // 5 & 6. Single extension vs repeated deadline slippage & duplicate activity handling
  {
    const report = evaluateExecutionRisks(
      {
        projectId,
        tasks: [
          {
            id: "t_single_ext_with_dup",
            projectId,
            title: "Single Extension + Retried Activity Log",
            status: "in_progress",
            dueDate: "2026-11-20",
            activityHistory: [
              { id: "a1", action: "due_date_set", timestamp: "2026-10-10T10:00:00Z", details: "Set due date to 2026-11-15" },
              { id: "a2", action: "schedule_updated", timestamp: "2026-10-12T10:00:00Z", details: "Deadline manually updated (due: 2026-11-20, start: none)" },
              // Retried duplicate event (same ID AND another retried duplicate without ID at identical timestamp/details)
              { id: "a2", action: "schedule_updated", timestamp: "2026-10-12T10:00:00Z", details: "Deadline manually updated (due: 2026-11-20, start: none)" },
              { action: "schedule_updated", timestamp: "2026-10-12T10:00:00Z", details: "Deadline manually updated (due: 2026-11-20, start: none)" }
            ]
          },
          {
            id: "t_repeated_slip",
            projectId,
            title: "Repeatedly Slipped Task",
            status: "pending",
            dueDate: "2026-12-05",
            activityHistory: [
              { id: "b1", action: "due_date_set", timestamp: "2026-10-01T10:00:00Z", details: "Set due date to 2026-11-01" },
              { id: "b2", action: "schedule_updated", timestamp: "2026-10-20T10:00:00Z", details: "Deadline manually updated (due: 2026-11-18, start: none)" },
              { id: "b3", action: "reasoning_rescheduled", timestamp: "2026-11-02T10:00:00Z", details: "Agreed due date: 2026-12-05" }
            ]
          }
        ]
      },
      { referenceDate: refDate }
    );

    const slipRisks = report.risks.filter(r => r.riskType === 'repeated_deadline_slippage');
    assert.strictEqual(slipRisks.length, 2);

    const single = slipRisks.find(r => r.sourceTaskId === "t_single_ext_with_dup")!;
    assert.strictEqual(single.metrics.revisionCount, 1, "Duplicate activity entries must not inflate revisionCount");
    assert.strictEqual(single.metrics.isRepeated, false);
    assert.strictEqual(single.metrics.slippagePattern, "single_extension");
    assert.strictEqual(single.severity, "low");

    const repeated = slipRisks.find(r => r.sourceTaskId === "t_repeated_slip")!;
    assert.strictEqual(repeated.metrics.revisionCount, 2);
    assert.strictEqual(repeated.metrics.isRepeated, true);
    assert.strictEqual(repeated.metrics.slippagePattern, "repeated_slippage");
    assert.strictEqual(repeated.metrics.originalDueDate, "2026-11-01");
    assert.strictEqual(repeated.metrics.revisedDueDate, "2026-12-05");
    assert.strictEqual(repeated.metrics.totalSlippageDays, 34);
    assert.strictEqual(repeated.severity, "critical", "Repeated slippage + 34d > 30d threshold yields critical severity");
    console.log("  ✓ 1.5 Single extension vs repeated slippage classified accurately with duplicate activity protection");
  }

  // 7, 8, 9, 10. Progress drift across comparable meeting snapshots, pairing dedup, no false drift
  {
    const tasks = [
      { id: "t_regressed", projectId, title: "SSO Integration", status: "pending" },
      { id: "t_stalled", projectId, title: "Audit Docs", status: "in_progress" },
      { id: "t_advancing", projectId, title: "Deploy Cluster", status: "in_progress" },
      // Live task status changed, ONLY 1 historical snapshot -> MUST NOT treat live status as snapshot #2!
      { id: "t_only_1_snap", projectId, title: "Live Status Only", status: "pending", revisitedMeetingIds: ["m1", "m2", "m3"] }
    ];

    const report = evaluateExecutionRisks(
      {
        projectId,
        tasks,
        meetings: [
          // Paired recording + meetingSession docs for Meeting 1 (should merge to 1 snapshot)
          {
            id: "m1_rec",
            projectId,
            meetingSessionId: "m1_sess",
            actualStartTime: "2026-10-10T10:00:00Z",
            title: "Sprint 1",
            taskSnapshots: [
              { taskId: "t_regressed", status: "in_progress", progressPercentage: 60, dueDate: "2026-11-01" },
              { taskId: "t_only_1_snap", status: "in_progress" }
            ]
          },
          {
            id: "m1_sess",
            projectId,
            recordingId: "m1_rec",
            actualStartTime: "2026-10-10T10:00:00Z",
            title: "Sprint 1 Session",
            taskSnapshots: [
              { taskId: "t_stalled", status: "in_progress", progressPercentage: 30 },
              { taskId: "t_advancing", status: "pending", progressPercentage: 10 },
              // Same task t_only_1_snap in paired session doc must still count as 1 meeting (not 2!)
              { taskId: "t_only_1_snap", status: "in_progress" }
            ]
          },
          {
            id: "m2_rec",
            projectId,
            actualStartTime: "2026-10-24T10:00:00Z",
            title: "Sprint 2",
            taskSnapshots: [
              { taskId: "t_regressed", status: "pending", progressPercentage: 40, dueDate: "2026-11-15" },
              { taskId: "t_stalled", status: "in_progress", progressPercentage: 30 },
              { taskId: "t_advancing", status: "in_progress", progressPercentage: 75 }
            ]
          }
        ]
      },
      { referenceDate: refDate }
    );

    const driftRisks = report.risks.filter(r => r.riskType === 'progress_drift');
    assert.strictEqual(driftRisks.length, 2, "Only t_regressed and t_stalled emit drift risks");

    const reg = driftRisks.find(r => r.sourceTaskId === "t_regressed")!;
    assert.strictEqual(reg.metrics.driftKind, "proven_regression");
    assert.strictEqual(reg.metrics.regressionCount, 3, "Detects status regression, progressPercentage drop, and dueDate push");
    assert.strictEqual(reg.severity, "critical");

    const stalled = driftRisks.find(r => r.sourceTaskId === "t_stalled")!;
    assert.strictEqual(stalled.metrics.driftKind, "no_recorded_progress");
    assert.strictEqual(stalled.metrics.regressionCount, 0);
    assert.strictEqual(stalled.severity, "medium");

    assert.strictEqual(driftRisks.find(r => r.sourceTaskId === "t_advancing"), undefined, "Advancing task emits no drift risk");
    assert.strictEqual(
      driftRisks.find(r => r.sourceTaskId === "t_only_1_snap"),
      undefined,
      "Paired recording/session + revisitedMeetingIds + live task status must NOT fabricate a second snapshot"
    );
    console.log("  ✓ 1.6 Progress drift separates proven_regression from no_recorded_progress, deduplicates paired meetings, and ignores live status/revisits");
  }

  // 10b. Ephemeral per-recording ExecutionTracker IDs ("task_1") must NOT falsely collide without stable identity
  {
    const report = evaluateExecutionRisks(
      {
        projectId,
        tasks: [],
        meetings: [
          {
            id: "rec_ephemeral_1",
            projectId,
            actualStartTime: "2026-10-01T10:00:00Z",
            executionTracker: { tasks: [{ id: "task_1", description: "Configure DNS", status: "In Progress" }] }
          },
          {
            id: "rec_ephemeral_2",
            projectId,
            actualStartTime: "2026-10-15T10:00:00Z",
            executionTracker: { tasks: [{ id: "task_1", description: "Completely Different Task", status: "Pending" }] }
          }
        ]
      },
      { referenceDate: refDate }
    );
    assert.strictEqual(report.risks.filter(r => r.riskType === 'progress_drift').length, 0);
    assert.ok(report.historicalDataLimitations.length >= 1, "Missing comparable snapshots limitation documented");
    console.log("  ✓ 1.7 Missing/incomparable snapshots emit zero false drift and document historical limitations");
  }

  // 11 & 12. Determinism across ordering & zero mutation
  {
    const inputTasks = [
      { id: "det_p", projectId, title: "Prereq", status: "pending", createdAt: "2026-10-10T00:00:00Z" },
      { id: "det_c1", projectId, title: "Child 1", status: "pending", prerequisiteTaskIds: ["det_p"], createdAt: "2026-10-20T00:00:00Z" },
      { id: "det_c2", projectId, title: "Child 2", status: "in_progress", prerequisiteTaskIds: ["det_p"], createdAt: "2026-10-21T00:00:00Z" }
    ];
    const snapshot = JSON.stringify(inputTasks);

    const run1: ExecutionRiskReport = evaluateExecutionRisks({ projectId, tasks: inputTasks }, { referenceDate: refDate });
    const run2: ExecutionRiskReport = evaluateExecutionRisks({ projectId, tasks: [...inputTasks].reverse() }, { referenceDate: refDate });
    assert.deepStrictEqual(run1, run2, "Reordered inputs with identical referenceDate must yield byte-identical output");
    assert.strictEqual(JSON.stringify(inputTasks), snapshot, "Input tasks must remain completely unmutated");
    console.log("  ✓ 1.8 Determinism across permutations and strict non-mutation verified");
  }

  console.log("\n================================================================================");
  console.log("All Step 3.3C Deterministic Risk & Progress-Drift Tests Passed Successfully!");
  console.log("================================================================================\n");
}

runTests().catch(err => {
  console.error("Test execution failed:", err);
  process.exit(1);
});

