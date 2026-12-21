import {
  createOmega,
  createWorkflowCheckpointer,
  EchoModelProvider,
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
  return createWorkflowCheckpointer({ store, durability: "sync", maxCheckpoints: Number.POSITIVE_INFINITY });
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
  const run = await app.runWorkflow(workflow, request as unknown as JsonObject, {
    threadId: PILOT_THREAD_ID,
    checkpointer: createNightWatchCheckpointer(store),
    maxSupersteps: 32,
    ...(metadata === undefined ? {} : { metadata })
  });
  await dependencies.evidence.append({
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    kind: "workflow",
    projectKey: PROJECT.key,
    status: run.status
  });
  const reportPath = dependencies.reportPath ?? `${NIGHTWATCH_RUNTIME_DIR}/reports/morning-report-${new Date().toISOString().slice(0, 10)}.md`;
  try {
    await dependencies.evidence.writeMorningReport(reportPath);
  } catch {
    // The caller still receives the truthful workflow result; report generation remains fail-closed.
  }
  return { run, reportPath };
}

export function workflowRunIdForTask(projectKey: string, issueKey: string, ruleKey: string): string {
  return `nightwatch-run-${createHash("sha256").update(`${projectKey}\0${issueKey}\0${ruleKey}`).digest("hex").slice(0, 24)}`;
}

export function runtimeDirectory(root = process.cwd()): string {
  return `${root.replace(/[\\/]$/, "")}/${NIGHTWATCH_RUNTIME_DIR}`;
}

export function makeTaskLedger(store: WorkflowRunStore): TaskLedger {
  return new TaskLedger(store);
}

export type { EvidenceJournal, FileWorkflowRunStore };
