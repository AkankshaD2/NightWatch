
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createOmega,
  createWorkflowCheckpointer,
  defineWorkflow,
  EchoModelProvider,
  FileWorkflowRunStore,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type JsonObject,
} from "@future-agi/omega-core";
import { EvidenceJournal } from "../src/evidence.js";
import { PILOT_ISSUE, PROJECT } from "../src/config.js";
import { TaskLedger, stableTaskId } from "../src/ledger.js";
import { parseSonarIssue } from "../src/sonarqube.js";
import type { SonarCloudClient } from "../src/sonarqube.js";
import type { TirionWorker } from "../src/tirion-worker.js";
import type { QualityVerifier, VerificationReport } from "../src/verification.js";
import {
  createOfflineOmegaApp,
  runNightWatchWorkflow,
  resumeNightWatchWorkflow
} from "../src/runtime.js";
import type {
  MaintenanceRequest,
  NightWatchWorkflowDependencies
} from "../src/workflow.js";

async function withTempDirectory(
  operation: (directory: string) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "nightwatch-workflow-test-"));
  try {
    await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function rawPilotIssue(): Record<string, unknown> {
  return {
    key: PILOT_ISSUE.key,
    rule: PILOT_ISSUE.rule,
    component: `${PROJECT.key}:${PILOT_ISSUE.file}`,
    line: PILOT_ISSUE.reportedLine,
    type: "BUG",
    severity: "MAJOR",
    status: "OPEN",
    impacts: [
      {
        softwareQuality: "RELIABILITY",
        impactSeverity: "HIGH"
      }
    ]
  };
}

const pilotIssue = parseSonarIssue(rawPilotIssue(), PROJECT.key);
const commitSha = "a".repeat(40);

const failedReport: VerificationReport = {
  projectKey: PROJECT.key,
  issueKey: PILOT_ISSUE.key,
  branch: "feat/nightwatch-recovery-test",
  commitSha,
  checkout: {
    status: "dirty",
    branch: "feat/nightwatch-recovery-test",
    commitSha,
    workingTreeClean: false
  },
  tests: {
    status: "failed",
    command: "pytest",
    exitCode: 1,
    durationMs: 1
  },
  analysis: {
    status: "unavailable",
    failureKind: "network"
  },
  branchQualityGate: "UNKNOWN",
  pullRequestQualityGate: "NOT_CHECKED",
  originalIssueClosure: {
    status: "open"
  },
  passed: false
};

function request(checkoutPath: string): MaintenanceRequest {
  return {
    projectKey: PROJECT.key,
    organization: PROJECT.organization,
    checkoutPath,
    branch: "feat/nightwatch-recovery-test",
    commitSha,
    testPlan: {
      command: "pytest",
      args: ["tests"]
    }
  };
}

test(
  "Omega file checkpoints resume in a separate Node process without repeating a completed tool",
  async () => {
    await withTempDirectory(async (directory) => {
      const storePath = join(directory, "workflow-runs.json");
      let effects = 0;

      const effectTool = tool<JsonObject, JsonObject>({
        name: "checkpoint_test_effect",
        description: "Count a completed effect for the offline checkpoint test.",
        inputSchema: {
          type: "object",
          additionalProperties: true
        },
        execute: async () => {
          effects += 1;
          return {
            completed: true,
            effects
          };
        }
      });

      const workflow = defineWorkflow({
        id: "nightwatch-checkpoint-recovery-test",
        name: "NightWatch Checkpoint Recovery Test",
        steps: [
          inputStep("input"),
          toolStep("effect", effectTool, {
            inputFrom: "input"
          }),
          outputStep("output", {
            inputFrom: "nodes.effect"
          })
        ],
        edges: [
          workflowEdge("input", "effect"),
          workflowEdge("effect", "output")
        ]
      });

      const firstStore = new FileWorkflowRunStore(storePath);
      const firstApp = createOmega({
        providers: [new EchoModelProvider()]
      });

      const first = await firstApp.runWorkflow(
        workflow,
        {
          request: "offline"
        },
        {
          threadId: "nightwatch-checkpoint-test-thread",
          checkpointer: createWorkflowCheckpointer({
            store: firstStore,
            durability: "sync",
            maxCheckpoints: Number.POSITIVE_INFINITY
          }),
          breakpoints: {
            after: ["effect"]
          }
        }
      );

      assert.equal(first.status, "waiting");
      assert.equal(effects, 1);

      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          join(process.cwd(), "tests", "fixtures", "workflow-resume-child.ts"),
          storePath,
          first.id
        ],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          timeout: 120_000,
          maxBuffer: 10 * 1024 * 1024
        }
      );

      assert.equal(
        child.status,
        0,
        `Recovery child process failed.\nstdout:\n${child.stdout}\nstderr:\n${child.stderr}`
      );

      assert.match(child.stdout, /"status":"succeeded"/);

      const recoveredStore = new FileWorkflowRunStore(storePath);
      const recovered = await recoveredStore.get(first.id);

      assert.ok(recovered, "Recovered workflow must remain persisted");
      assert.equal(recovered.status, "succeeded");

      // The original process executed the effect once.
      // The child process's replacement tool throws if that effect is replayed.
      assert.equal(effects, 1);
    });
  }
);

test(
  "NightWatch approval waits before Tirion and resumes the saved checkpoint without publishing on failure",
  async () => {
    await withTempDirectory(async (directory) => {
      const storePath = join(directory, "workflow-runs.json");
      const firstStore = new FileWorkflowRunStore(storePath);
      const ledger = new TaskLedger(firstStore);
      const evidence = new EvidenceJournal(
        join(directory, "evidence.jsonl")
      );

      const sonar = {
        fetchProjectFindings: async () => ({
          projectKey: PROJECT.key,
          issues: [pilotIssue],
          hotspots: []
        }),
        fetchLatestAnalysis: async () => ({
          key: "baseline",
          date: "2026-04-01T00:00:00Z",
          revision: "b".repeat(40)
        }),
        fetchQualityGate: async () => ({
          status: "OK" as const
        }),
        fetchIssueByKey: async () => pilotIssue
      } as unknown as SonarCloudClient;

      let workerCalls = 0;
      const worker = {
        run: async () => {
          workerCalls += 1;
          return {
            status: "completed",
            exitCode: 0,
            exitClassification: "success",
            outcomeStatus: "completed",
            durationMs: 1
          };
        }
      } as unknown as TirionWorker;

      let verifierCalls = 0;
      const verifier = {
        verify: async () => {
          verifierCalls += 1;
          return failedReport;
        }
      } as unknown as QualityVerifier;

      let publisherCalls = 0;
      const publisher = {
        publish: async () => {
          publisherCalls += 1;
          return {
            pullRequestKey: "unexpected"
          };
        }
      };

      const reportPath = join(directory, "morning.md");

      const dependencies: NightWatchWorkflowDependencies = {
        sonar,
        ledger,
        worker,
        verifier,
        evidence,
        publisher,
        checkoutReader: {
          read: async (_checkoutPath, branch, candidateCommit) => ({
            status: "matched",
            branch,
            commitSha: candidateCommit,
            workingTreeClean: true
          })
        },
        reportPath
      };

      const input = request(directory);

      const first = await runNightWatchWorkflow(
        createOfflineOmegaApp(),
        firstStore,
        dependencies,
        input,
        false
      );

      assert.equal(first.run.status, "waiting", JSON.stringify(first.run));
      assert.equal(
        first.run.workflowId,
        "nightwatch-overnight-maintenance"
      );
      assert.equal(workerCalls, 0);
      assert.equal(verifierCalls, 0);
      assert.equal(publisherCalls, 0);

      // Resume the saved waiting checkpoint using a fresh run store.
      const resumed = await resumeNightWatchWorkflow(
        new FileWorkflowRunStore(storePath),
        dependencies,
        first.run.id,
        {
          approveRepair: true,
          approvedBy: "NightWatch test",
          approvalReason: "Test explicit approval of the one-time pilot."
        }
      );

      assert.equal(resumed.run.status, "succeeded", JSON.stringify(resumed.run));
      assert.equal(workerCalls, 1);
      assert.equal(verifierCalls, 1);
      assert.equal(publisherCalls, 0);

      const taskId = stableTaskId(
        PROJECT.key,
        PILOT_ISSUE.key,
        PILOT_ISSUE.rule
      );

      const task = await ledger.get(taskId);
      assert.equal(task?.state, "needs_reconciliation");

      const verificationOnly = await runNightWatchWorkflow(
        createOfflineOmegaApp(),
        new FileWorkflowRunStore(storePath),
        dependencies,
        input,
        false
      );

      assert.equal(verificationOnly.run.status, "succeeded");
      assert.equal(workerCalls, 1);
      assert.equal(verifierCalls, 2);
      assert.equal(publisherCalls, 0);

      const reportText = await readFile(reportPath, "utf8");

      assert.match(reportText, /needs_reconciliation/);
      assert.match(reportText, /verified=false/);
      assert.match(reportText, /branch gate=UNKNOWN/);
    });
  }
);

test(
  "Omega blocks Tirion when the actual checkout does not match the approved feature branch",
  async () => {
    await withTempDirectory(async (directory) => {
      const store = new FileWorkflowRunStore(
        join(directory, "workflow-runs.json")
      );
      const ledger = new TaskLedger(store);
      const evidence = new EvidenceJournal(
        join(directory, "evidence.jsonl")
      );

      const sonar = {
        fetchProjectFindings: async () => ({
          projectKey: PROJECT.key,
          issues: [pilotIssue],
          hotspots: []
        }),
        fetchLatestAnalysis: async () => ({
          key: "baseline",
          date: "2026-04-01T00:00:00Z",
          revision: "b".repeat(40)
        }),
        fetchQualityGate: async () => ({
          status: "OK" as const
        }),
        fetchIssueByKey: async () => pilotIssue
      } as unknown as SonarCloudClient;

      let workerCalls = 0;
      const worker = {
        run: async () => {
          workerCalls += 1;
          return {
            status: "completed",
            exitCode: 0,
            exitClassification: "success",
            outcomeStatus: "completed",
            durationMs: 1
          };
        }
      } as unknown as TirionWorker;

      const verifier = {
        verify: async () => failedReport
      } as unknown as QualityVerifier;

      const dependencies: NightWatchWorkflowDependencies = {
        sonar,
        ledger,
        worker,
        verifier,
        evidence,
        checkoutReader: {
          read: async (_path, _branch, commitSha) => ({
            status: "branch_mismatch",
            branch: "main",
            commitSha,
            workingTreeClean: true
          })
        },
        reportPath: join(directory, "morning.md")
      };

      const result = await runNightWatchWorkflow(
        createOfflineOmegaApp(),
        store,
        dependencies,
        request(directory),
        true
      );

      assert.equal(result.run.status, "succeeded", JSON.stringify(result.run));
      assert.equal(workerCalls, 0);

      const task = await ledger.get(
        stableTaskId(PROJECT.key, PILOT_ISSUE.key, PILOT_ISSUE.rule)
      );

      assert.equal(task?.state, "pending");

      const events = await evidence.read();

      assert.ok(
        events.some(
          (item) =>
            item.kind === "task" &&
            item.status === "checkout_blocked"
        )
      );
    });
  }
);
