
import {
  claimWaitingWorkflowRun,
  continueWorkflowRunRecord,
  createOmega,
  createWorkflowCheckpointer,
  EchoModelProvider,
  releaseWorkflowRunClaim,
  saveClaimedWorkflowRun,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type FileWorkflowRunStore,
  type WorkflowRunStore
} from "@future-agi/omega-core";
import { createHash } from "node:crypto";
import { NIGHTWATCH_RUNTIME_DIR, PILOT_ISSUE, PROJECT } from "./config.js";
import type { EvidenceJournal } from "./evidence.js";
import { TaskLedger, stableTaskId } from "./ledger.js";
import type { MaintenanceRequest, NightWatchWorkflowDependencies } from "./workflow.js";
import { createNightWatchWorkflow } from "./workflow.js";

export const PILOT_THREAD_ID = `nightwatch_${stableTaskId(PROJECT.key, PILOT_ISSUE.key, PILOT_ISSUE.rule)}`;

export function createOfflineOmegaApp() {
  return createOmega({ providers: [new EchoModelProvider()] });
}

export function createNightWatchCheckpointer(store: WorkflowRunStore) {
  return createWorkflowCheckpointer({
    store,
    durability: "sync",
    maxCheckpoints: Number.POSITIVE_INFINITY
  });
}

export interface NightWatchRunResult {
  readonly run: AgentWorkflowRunOutput;
  readonly reportPath: string;
}

export async function runNightWatchWorkflow(
  app: ReturnType<typeof createOfflineOmegaApp>,
  store: WorkflowRunStore,
  dependencies: NightWatchWorkflowDependencies,
  request: MaintenanceRequest,
  approveRepair = false
): Promise<NightWatchRunResult> {
  const workflow = createNightWatchWorkflow(dependencies);
  const metadata = approveRepair
    ? { workflowApprovals: { "repair-approval": { approved: true } } }
    : undefined;

  const run = await app.runWorkflow(
    workflow,
    request as unknown as JsonObject,
    {
      threadId: PILOT_THREAD_ID,
      checkpointer: createNightWatchCheckpointer(store),
      maxSupersteps: 32,
      ...(metadata === undefined ? {} : { metadata })
    }
  );

  await dependencies.evidence.append({
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    kind: "workflow",
    projectKey: PROJECT.key,
    status: run.status
  });

  const reportPath =
    dependencies.reportPath ??
    `${NIGHTWATCH_RUNTIME_DIR}/reports/morning-report-${new Date().toISOString().slice(0, 10)}.md`;

  try {
    await dependencies.evidence.writeMorningReport(reportPath);
  } catch {
    // The caller still receives the truthful workflow result.
  }

  return { run, reportPath };
}

export interface NightWatchResumeOptions {
  readonly approveRepair: boolean;
  readonly approvedBy: string;
  readonly approvalReason: string;
}

export async function resumeNightWatchWorkflow(
  store: WorkflowRunStore,
  dependencies: NightWatchWorkflowDependencies,
  runId: string,
  options: NightWatchResumeOptions
): Promise<NightWatchRunResult> {
  const existing = await store.get(runId);

  if (!existing) {
    throw new Error(`Workflow run not found: ${runId}`);
  }

  if (existing.status !== "waiting") {
    throw new Error(`Workflow run is not waiting: ${existing.status}`);
  }

  if (
    !options.approveRepair ||
    !options.approvedBy.trim() ||
    !options.approvalReason.trim()
  ) {
    throw new Error(
      "Explicit repair approval, approver, and reason are required to resume."
    );
  }

  const output = existing.run.output;

  if (
    !output ||
    typeof output !== "object" ||
    Array.isArray(output) ||
    !("waiting" in output)
  ) {
    throw new Error("Workflow output does not contain a waiting state.");
  }

  const checkpoint = existing.run.checkpoints.at(-1);

  if (!checkpoint) {
    throw new Error("Waiting workflow has no saved checkpoint.");
  }

  const checkpointId = checkpoint.id;

  const claim = await claimWaitingWorkflowRun(store, runId, {
    expectedCheckpointId: checkpointId,
    source: "nightwatch-cli-resume"
  });

  try {
    const approval = {
      approvalId: "repair-approval",
      approved: true,
      reason: options.approvalReason,
      approvedBy: options.approvedBy
    };

    const resumeInput = {
      ...claim.record.input,
      metadata: {
        ...(claim.record.input.metadata ?? {}),
        workflowApprovals: {
          "repair-approval": approval
        }
      }
    };
    const workflow = createNightWatchWorkflow(dependencies);
    const app = createOfflineOmegaApp();

    const run = await app.resumeWorkflow(
      workflow,
      resumeInput.input,
      {
        checkpoint,
        previousSteps: claim.record.run.steps,
        previousCheckpoints: claim.record.run.checkpoints,
        runId,
        metadata: resumeInput.metadata
      }
    );

    const continuation = continueWorkflowRunRecord({
      record: claim.record,
      workflow: workflow.workflow,
      input: resumeInput,
      run,
      checkpointId,
      source: "nightwatch-cli-resume",
      approval
    });

    await saveClaimedWorkflowRun(store, continuation, claim.claimId);

    await dependencies.evidence.append({
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      kind: "workflow",
      projectKey: PROJECT.key,
      status: run.status
    });

    const reportPath =
      dependencies.reportPath ??
      `${NIGHTWATCH_RUNTIME_DIR}/reports/morning-report-${new Date().toISOString().slice(0, 10)}.md`;

    try {
      await dependencies.evidence.writeMorningReport(reportPath);
    } catch (error) {
      console.error("NightWatch: workflow completed, but morning report generation failed:", error);
}

    return { run, reportPath };
  } finally {
    await releaseWorkflowRunClaim(store, runId, claim.claimId);
  }
}

export function workflowRunIdForTask(
  projectKey: string,
  issueKey: string,
  ruleKey: string
): string {
  return `nightwatch-run-${createHash("sha256")
    .update(`${projectKey}\0${issueKey}\0${ruleKey}`)
    .digest("hex")
    .slice(0, 24)}`;
}

export function runtimeDirectory(root = process.cwd()): string {
  return `${root.replace(/[\\/]$/, "")}/${NIGHTWATCH_RUNTIME_DIR}`;
}

export function makeTaskLedger(store: WorkflowRunStore): TaskLedger {
  return new TaskLedger(store);
}

export type { EvidenceJournal, FileWorkflowRunStore };
