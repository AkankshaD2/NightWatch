import { createHash } from "node:crypto";
import {
  defineWorkflow,
  inputStep,
  outputStep,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type WorkflowRunCreate,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "@future-agi/omega-core";
import { PROJECT } from "./config.js";
import type { SonarIssue } from "./sonarqube.js";

export type TaskState = "pending" | "running" | "delegated" | "needs_reconciliation" | "verified";

export interface TaskRecord {
  readonly taskId: string;
  readonly projectKey: string;
  readonly issueKey: string;
  readonly ruleKey: string;
  readonly filePath: string;
  readonly state: TaskState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workerStatus?: string;
  readonly workerExitCode?: number | null;
  readonly candidateCommit?: string;
  readonly verificationPassed?: boolean;
}

export interface TaskCreationResult {
  readonly created: boolean;
  readonly record: TaskRecord;
}

export interface TaskTransitionResult {
  readonly changed: boolean;
  readonly record: TaskRecord;
}

const LEDGER_WORKFLOW = defineWorkflow({
  id: "nightwatch-task-ledger-envelope",
  name: "NightWatch Task Ledger Envelope",
  steps: [inputStep("ledger-input"), outputStep("ledger-output")]
}).workflow;

const TASK_STATES: readonly TaskState[] = ["pending", "running", "delegated", "needs_reconciliation", "verified"];

export function stableTaskId(projectKey: string, issueKey: string, ruleKey: string): string {
  const digest = createHash("sha256").update(`${projectKey}\0${issueKey}\0${ruleKey}`).digest("hex").slice(0, 24);
  return `nw_${digest}`;
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} is not an object`);
  return value as Record<string, unknown>;
}

function parseTask(value: unknown, taskId: string): TaskRecord {
  const record = asObject(value, "stored task");
  if (record.taskId !== taskId || record.projectKey !== PROJECT.key ||
      typeof record.issueKey !== "string" || typeof record.ruleKey !== "string" ||
      typeof record.filePath !== "string" || typeof record.createdAt !== "string" ||
      typeof record.updatedAt !== "string" || !TASK_STATES.includes(record.state as TaskState)) {
    throw new Error(`task ledger record ${taskId} is invalid; refusing to execute it`);
  }
  if (record.workerExitCode !== undefined && record.workerExitCode !== null && !Number.isInteger(record.workerExitCode)) {
    throw new Error(`task ledger record ${taskId} has an invalid worker exit code`);
  }
  if (record.verificationPassed !== undefined && typeof record.verificationPassed !== "boolean") {
    throw new Error(`task ledger record ${taskId} has an invalid verification result`);
  }
  return record as unknown as TaskRecord;
}

function taskFromStoredRun(record: WorkflowRunRecord, taskId: string): TaskRecord {
  if (record.id !== taskId || record.metadata?.nightwatchLedgerKind !== "task") {
    throw new Error(`stored run id ${taskId} is occupied by a non-ledger record`);
  }
  return parseTask(record.run.output, taskId);
}

function toRunCreate(task: TaskRecord, createdAt?: string): WorkflowRunCreate {
  const input = { input: { taskId: task.taskId } };
  const run: AgentWorkflowRunOutput = {
    id: task.taskId,
    workflowId: LEDGER_WORKFLOW.id,
    traceId: task.taskId,
    status: "succeeded",
    startedAt: task.createdAt,
    endedAt: task.updatedAt,
    supersteps: 0,
    output: task as unknown as JsonObject,
    steps: [],
    checkpoints: []
  };
  return {
    workflow: LEDGER_WORKFLOW,
    input,
    run,
    metadata: { nightwatchLedgerKind: "task" },
    ...(createdAt === undefined ? {} : { createdAt })
  };
}

export class TaskLedger {
  constructor(private readonly store: WorkflowRunStore) {
    if (typeof store.saveIf !== "function") {
      throw new TypeError("NightWatch requires an atomic workflow-run store with saveIf for duplicate prevention");
    }
  }

  async createOrGet(issue: SonarIssue): Promise<TaskCreationResult> {
    if (issue.projectKey !== PROJECT.key) throw new Error("refusing to create a task for a different project");
    const taskId = stableTaskId(issue.projectKey, issue.key, issue.ruleKey);
    const now = new Date().toISOString();
    const candidate: TaskRecord = {
      taskId,
      projectKey: issue.projectKey,
      issueKey: issue.key,
      ruleKey: issue.ruleKey,
      filePath: issue.filePath,
      state: "pending",
      createdAt: now,
      updatedAt: now
    };
    const saved = await this.store.saveIf!(taskId, (current) => {
      if (current !== undefined) {
        taskFromStoredRun(current, taskId);
        return undefined;
      }
      return toRunCreate(candidate);
    });
    const stored = saved ?? await this.store.get(taskId);
    if (!stored) throw new Error(`task ledger failed to persist ${taskId}`);
    const record = taskFromStoredRun(stored, taskId);
    return { created: saved !== undefined, record };
  }

  async get(taskId: string): Promise<TaskRecord | undefined> {
    const stored = await this.store.get(taskId);
    return stored === undefined ? undefined : taskFromStoredRun(stored, taskId);
  }

  async list(): Promise<readonly TaskRecord[]> {
    const records = await this.store.list();
    return records
      .filter((record) => record.metadata?.nightwatchLedgerKind === "task")
      .map((record) => taskFromStoredRun(record, record.id));
  }

  async start(taskId: string, explicitlyApproved: boolean): Promise<TaskTransitionResult> {
    if (explicitlyApproved !== true) throw new Error("Tirion delegation requires an explicit workflow approval");
    return this.transition(taskId, (current) => current.state === "pending", (current) => ({
      ...current,
      state: "running",
      updatedAt: new Date().toISOString()
    }));
  }

  async recordWorkerResult(
    taskId: string,
    result: { readonly status: string; readonly exitCode: number | null; readonly succeeded: boolean }
  ): Promise<TaskTransitionResult> {
    return this.transition(taskId, (current) => current.state === "running", (current) => ({
      ...current,
      state: result.succeeded ? "delegated" : "needs_reconciliation",
      workerStatus: result.status,
      workerExitCode: result.exitCode,
      updatedAt: new Date().toISOString()
    }));
  }

  async recordVerification(
    taskId: string,
    passed: boolean,
    candidateCommit: string
  ): Promise<TaskTransitionResult> {
    return this.transition(taskId, (current) => current.state === "delegated" || current.state === "needs_reconciliation", (current) => ({
      ...current,
      state: passed ? "verified" : "needs_reconciliation",
      candidateCommit,
      verificationPassed: passed,
      updatedAt: new Date().toISOString()
    }));
  }

  async reconcileInterrupted(taskId: string, workerProcessConfirmedStopped: boolean): Promise<TaskTransitionResult> {
    if (workerProcessConfirmedStopped !== true) {
      throw new Error("reconciliation requires confirmation that the previous worker process has stopped");
    }
    return this.transition(taskId, (current) => current.state === "running" || current.state === "delegated", (current) => ({
      ...current,
      state: "needs_reconciliation",
      updatedAt: new Date().toISOString()
    }));
  }

  async requeueAfterReview(taskId: string, confirmedNoSideEffects: boolean): Promise<TaskTransitionResult> {
    if (confirmedNoSideEffects !== true) {
      throw new Error("a task may be requeued only after explicit review confirms no worker side effects");
    }
    return this.transition(taskId, (current) => current.state === "needs_reconciliation", (current) => ({
      ...current,
      state: "pending",
      workerStatus: undefined,
      workerExitCode: undefined,
      candidateCommit: undefined,
      verificationPassed: undefined,
      updatedAt: new Date().toISOString()
    }));
  }

  private async transition(
    taskId: string,
    allowed: (current: TaskRecord) => boolean,
    update: (current: TaskRecord) => TaskRecord
  ): Promise<TaskTransitionResult> {
    const saved = await this.store.saveIf!(taskId, (current) => {
      if (!current) throw new Error(`task ${taskId} does not exist`);
      const task = taskFromStoredRun(current, taskId);
      if (!allowed(task)) return undefined;
      return toRunCreate(update(task), current.createdAt);
    });
    const latest = saved ?? await this.store.get(taskId);
    if (!latest) throw new Error(`task ${taskId} disappeared during state transition`);
    return { changed: saved !== undefined, record: taskFromStoredRun(latest, taskId) };
  }
}
