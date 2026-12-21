import {
  approvalStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type JsonObject,
  type ToolExecutionContext
} from "@future-agi/omega-core";
import { NIGHTWATCH_RUNTIME_DIR, PILOT_ISSUE, PROJECT } from "./config.js";
import type { EvidenceEvent, EvidenceJournal } from "./evidence.js";
import { verificationEvidence } from "./evidence.js";
import type { TaskLedger, TaskRecord } from "./ledger.js";
import type { SonarCloudClient, SonarIssue } from "./sonarqube.js";
import { evaluateIssueEligibility } from "./policy.js";
import type { TirionWorker } from "./tirion-worker.js";
import type { CandidatePublisher, CheckoutStateReader, QualityVerifier, TestPlan, VerificationReport } from "./verification.js";
import type { SonarAnalysis } from "./sonarqube.js";
import { GitCheckoutStateReader, publishCandidate } from "./verification.js";

export interface MaintenanceRequest {
  readonly projectKey: string;
  readonly organization: string;
  readonly checkoutPath: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly testPlan?: TestPlan;
  readonly pullRequestKey?: string;
}

export interface NightWatchWorkflowDependencies {
  readonly sonar: SonarCloudClient;
  readonly ledger: TaskLedger;
  readonly worker: TirionWorker;
  readonly verifier: QualityVerifier;
  readonly evidence: EvidenceJournal;
  readonly publisher?: CandidatePublisher;
  readonly checkoutReader?: CheckoutStateReader;
  readonly reportPath?: string;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function toolContent(value: unknown, label: string): Record<string, unknown> {
  const envelope = record(value, label);

  if (Object.prototype.hasOwnProperty.call(envelope, "content")) {
    return record(envelope.content, `${label} content`);
  }

  return envelope;
}

function stringField(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function readRequest(value: unknown): MaintenanceRequest {
  const input = record(value, "workflow input");
  if (input.projectKey !== PROJECT.key || input.organization !== PROJECT.organization) {
    throw new Error("workflow input does not match the fixed NightWatch project");
  }
  const checkoutPath = stringField(input.checkoutPath, "checkoutPath");
  const branch = stringField(input.branch, "branch");
  if (branch.toLowerCase() === "main" || branch.toLowerCase() === "master") {
    throw new Error("NightWatch will not run against main/master; use a dedicated feature branch");
  }
  const commitSha = stringField(input.commitSha, "commitSha");
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(commitSha)) throw new Error("commitSha must be a full Git commit hash");
  const testPlan = input.testPlan === undefined ? undefined : record(input.testPlan, "testPlan") as unknown as TestPlan;
  const pullRequestKey = input.pullRequestKey === undefined ? undefined : stringField(input.pullRequestKey, "pullRequestKey");
  return {
    projectKey: PROJECT.key,
    organization: PROJECT.organization,
    checkoutPath,
    branch,
    commitSha,
    ...(testPlan === undefined ? {} : { testPlan }),
    ...(pullRequestKey === undefined ? {} : { pullRequestKey })
  };
}

function readNormalizedIssue(value: unknown): SonarIssue {
  const item = record(value, "normalized issue");
  if (!Array.isArray(item.softwareQualities)) throw new Error("normalized issue has no softwareQualities array");
  return {
    key: stringField(item.key, "issue.key"),
    projectKey: stringField(item.projectKey, "issue.projectKey"),
    ruleKey: stringField(item.ruleKey, "issue.ruleKey"),
    component: stringField(item.component, "issue.component"),
    filePath: stringField(item.filePath, "issue.filePath"),
    type: stringField(item.type, "issue.type") as SonarIssue["type"],
    softwareQualities: item.softwareQualities as string[],
    ...(typeof item.line === "number" ? { line: item.line } : {}),
    ...(typeof item.severity === "string" ? { severity: item.severity } : {}),
    ...(typeof item.status === "string" ? { status: item.status } : {}),
    ...(typeof item.resolution === "string" ? { resolution: item.resolution } : {}),
    ...(typeof item.securityCategory === "string" ? { securityCategory: item.securityCategory } : {})
  };
}

function event(
  kind: EvidenceEvent["kind"],
  status: string,
  fields: Partial<Pick<EvidenceEvent, "taskId" | "issueKey" | "commitSha" | "checkoutCommitSha" | "toolName" | "toolStatus" | "exitCode" | "exitClassification" | "verification">> = {}
): EvidenceEvent {
  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    kind,
    projectKey: PROJECT.key,
    status,
    ...fields
  };
}

function jsonObject(value: unknown): JsonObject {
  return value as JsonObject;
}

export function createNightWatchWorkflow(dependencies: NightWatchWorkflowDependencies) {
  const checkoutReader = dependencies.checkoutReader ?? new GitCheckoutStateReader();
  const discoverTool = tool<JsonObject, JsonObject>({
    name: "sonarqube_project_findings",
    description: "Fetch and normalize the configured SonarCloud project's actual issues and security hotspots.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input) => {
      const request = readRequest(input);
      try {
        const findings = await dependencies.sonar.fetchProjectFindings();
        let baselineAnalysis = null;
        try {
          baselineAnalysis = await dependencies.sonar.fetchLatestAnalysis(request.branch);
        } catch {
          baselineAnalysis = null;
        }
        await dependencies.evidence.append(event("discovery", "completed"));
        return jsonObject({
          status: "completed",
          request,
          findings,
          baselineAnalysis
        });
      } catch (error) {
        await dependencies.evidence.append(event("discovery", "unavailable", {
          toolName: "sonarqube",
          toolStatus: error instanceof Error && "kind" in error && typeof error.kind === "string" ? error.kind : "request_failed"
        }));
        return jsonObject({ status: "unavailable", request, findings: { projectKey: PROJECT.key, issues: [], hotspots: [] }, baselineAnalysis: null });
      }
    }
  });

  const eligibilityTool = tool<JsonObject, JsonObject>({
    name: "exact_pilot_eligibility",
    description: "Apply the security and reliability deny-by-default policy and admit only the exact pilot issue.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input) => {
      const envelope = record(input, "discovery result");
      const discovery = record(
      Object.prototype.hasOwnProperty.call(envelope, "content")
      ? envelope.content
      : envelope,
      "discovery result content"
      );
      const findings = record(discovery.findings, "Sonar findings");
      const rawIssues = findings.issues;
      const rawHotspots = findings.hotspots;
      if (!Array.isArray(rawIssues) || !Array.isArray(rawHotspots)) throw new Error("Sonar findings are malformed");
      const issues = rawIssues.map(readNormalizedIssue);
      const hotspots = rawHotspots as { key: string; projectKey: string }[];
      const actual = issues.filter((issue) => issue.key === PILOT_ISSUE.key);
      if (actual.length > 1) throw new Error("Sonar returned duplicate pilot issue records");
      const candidate = actual[0];
      const decision = candidate
        ? evaluateIssueEligibility(candidate, hotspots)
        : { issueKey: PILOT_ISSUE.key, eligible: false, reason: discovery.status === "unavailable" ? "sonar_unavailable" : "pilot_issue_not_reported" };
      const eligible = discovery.status === "completed" && Boolean(candidate) && decision.eligible;
      await dependencies.evidence.append(event("eligibility", eligible ? "eligible" : "excluded", {
        issueKey: candidate?.key ?? PILOT_ISSUE.key
      }));
      return jsonObject({
        status: eligible ? "eligible" : "excluded",
        eligible,
        reason: decision.reason,
        issue: eligible ? candidate : null,
        request: discovery.request,
        baselineAnalysis: discovery.baselineAnalysis
      });
    }
  });

  const claimTool = tool<JsonObject, JsonObject>({
    name: "persistent_task_ledger",
    description: "Create or reuse the stable task record without starting duplicate work.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input) => {
      const eligibility = toolContent(input, "eligibility result");
      if (eligibility.eligible !== true || eligibility.issue === null) {
        return jsonObject({ claimable: false, reason: "not_eligible" });
      }
      const issue = readNormalizedIssue(eligibility.issue);
      const request = readRequest(eligibility.request);
      const creation = await dependencies.ledger.createOrGet(issue);
      const claimable = creation.record.state === "pending";
      const verifyOnly = creation.record.state === "delegated" || creation.record.state === "needs_reconciliation";
      await dependencies.evidence.append(event("task", claimable ? "pending" : verifyOnly ? "verification_only" : "duplicate_blocked", {
        taskId: creation.record.taskId,
        issueKey: issue.key,
        commitSha: request.commitSha
      }));
      return jsonObject({
        claimable,
        verifyOnly,
        created: creation.created,
        reason: claimable ? "awaiting_explicit_approval" : "task_already_started_or_finished",
        task: creation.record,
        issue,
        request,
        baselineAnalysis: eligibility.baselineAnalysis
      });
    }
  });

  const delegateTool = tool<JsonObject, JsonObject>({
    name: "tirion_headless_repair",
    description: "Run Tirion with result-json, bounded time, fail-on-ask permissions, and a credential-free environment.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input, context: ToolExecutionContext) => {
      const claim = toolContent(input, "task claim");
      const task = record(claim.task, "task record") as unknown as TaskRecord;
      const issue = readNormalizedIssue(claim.issue);
      const request = readRequest(claim.request);
      const checkout = await checkoutReader.read(request.checkoutPath, request.branch, request.commitSha);
      if (checkout.status !== "matched") {
        await dependencies.evidence.append(event("task", "checkout_blocked", {
          taskId: task.taskId,
          issueKey: issue.key,
          commitSha: request.commitSha,
          ...(checkout.commitSha === undefined ? {} : { checkoutCommitSha: checkout.commitSha })
        }));
        return jsonObject({ workerSucceeded: false, workerStatus: "checkout_blocked", checkout, task, issue, request });
      }
      const started = await dependencies.ledger.start(task.taskId, true);
      if (!started.changed) {
        return jsonObject({ workerSucceeded: false, workerStatus: "duplicate_blocked", task: started.record, issue, request });
      }
      let result;
      try {
        result = await dependencies.worker.run({ checkoutPath: request.checkoutPath, issue, signal: context.signal });
      } catch {
        result = { status: "failed" as const, exitCode: null, durationMs: 0 };
      }
      const succeeded = result.status === "completed" && result.exitCode === 0 && result.exitClassification === "success";
      const transitioned = await dependencies.ledger.recordWorkerResult(task.taskId, {
        status: result.status,
        exitCode: result.exitCode,
        succeeded
      });
      await dependencies.evidence.append(event("worker", result.status, {
        taskId: task.taskId,
        issueKey: issue.key,
        commitSha: request.commitSha,
        toolName: "tirion",
        toolStatus: result.status,
        exitCode: result.exitCode,
        ...(result.exitClassification === undefined ? {} : { exitClassification: result.exitClassification })
      }));
      await dependencies.evidence.append(event("task", transitioned.record.state, {
        taskId: task.taskId,
        issueKey: issue.key,
        commitSha: request.commitSha
      }));
      return jsonObject({
        workerSucceeded: succeeded && transitioned.record.state === "delegated",
        workerStatus: result.status,
        task: transitioned.record,
        issue,
        request,
        baselineAnalysis: claim.baselineAnalysis
      });
    }
  });

  const verificationTool = tool<JsonObject, JsonObject>({
    name: "quality_verifier",
    description: "Run the configured target tests and require a fresh Sonar analysis and computed branch Quality Gate.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input, context: ToolExecutionContext) => {
      const claim = toolContent(input, "task claim");
      const task = record(claim.task, "task record") as unknown as TaskRecord;
      const issue = readNormalizedIssue(claim.issue);
      const request = readRequest(claim.request);
      const normalizedBaseline = claim.baselineAnalysis && typeof claim.baselineAnalysis === "object"
        ? claim.baselineAnalysis as SonarAnalysis
        : null;
      const report = await dependencies.verifier.verify({
        projectKey: request.projectKey,
        issueKey: issue.key,
        branch: request.branch,
        commitSha: request.commitSha,
        checkoutPath: request.checkoutPath,
        ...(request.testPlan === undefined ? {} : { testPlan: request.testPlan }),
        baselineAnalysis: normalizedBaseline,
        ...(request.pullRequestKey === undefined ? {} : { pullRequestKey: request.pullRequestKey }),
        signal: context.signal
      });
      const state = await dependencies.ledger.recordVerification(task.taskId, report.passed, request.commitSha);
      await dependencies.evidence.append(event("task", state.record.state, {
        taskId: task.taskId,
        issueKey: issue.key,
        commitSha: request.commitSha,
        ...(report.checkout.commitSha === undefined ? {} : { checkoutCommitSha: report.checkout.commitSha })
      }));
      const evidence = verificationEvidence(report, task.taskId);
      await dependencies.evidence.append(evidence);
      return jsonObject({ report, task: state.record, publicationAllowed: report.passed });
    }
  });

  const publicationTool = tool<JsonObject, JsonObject>({
    name: "verification_publication_gate",
    description: "Block any PR publication when verification fails; no publisher is enabled by default.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input) => {
      const result = toolContent(input, "verification result");
      const report = result.report as unknown as VerificationReport;
      const publication = await publishCandidate(report, dependencies.publisher);
      await dependencies.evidence.append(event("publication", publication.status, {
        issueKey: report.issueKey,
        commitSha: report.commitSha,
        ...(publication.status === "blocked" ? { toolName: "pull_request_publisher", toolStatus: "not_called" } : {})
      }));
      return jsonObject({ publication, report });
    }
  });

  const reportTool = tool<JsonObject, JsonObject>({
    name: "sanitized_morning_report",
    description: "Generate a report only from the sanitized JSONL execution evidence.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input) => {
      const workflowNodes = record(input, "workflow node outputs");
      let status = "recorded";
      let taskId: string | undefined;
      let issueKey: string | undefined;
      const claim = workflowNodes.claim;
      if (claim && typeof claim === "object" && !Array.isArray(claim)) {
        const task = (claim as Record<string, unknown>).task;
        if (task && typeof task === "object" && !Array.isArray(task)) {
          const stored = task as Record<string, unknown>;
          taskId = typeof stored.taskId === "string" ? stored.taskId : undefined;
          issueKey = typeof stored.issueKey === "string" ? stored.issueKey : undefined;
        }
      }
      await dependencies.evidence.append(event("workflow", status, {
        ...(taskId === undefined ? {} : { taskId }),
        ...(issueKey === undefined ? {} : { issueKey })
      }));
      const outputPath = dependencies.reportPath ?? `${NIGHTWATCH_RUNTIME_DIR}/reports/morning-report-${new Date().toISOString().slice(0, 10)}.md`;
      try {
        const path = await dependencies.evidence.writeMorningReport(outputPath);
        status = "generated";
        return jsonObject({ status, path });
      } catch {
        return jsonObject({ status: "unavailable", path: null });
      }
    }
  });

  return defineWorkflow({
    id: "nightwatch-overnight-maintenance",
    name: "NightWatch Overnight Repository Maintenance",
    version: "1.0.0",
    description: "Discover the exact public SonarCloud pilot issue, gate it through policy and explicit approval, delegate to Tirion, verify, and report without enabling PR creation.",
    steps: [
      inputStep("request"),
      toolStep("discover", discoverTool, { inputFrom: "input" }),
      toolStep("eligibility", eligibilityTool, { inputFrom: "nodes.discover" }),
      toolStep("claim", claimTool, { inputFrom: "nodes.eligibility" }),
      approvalStep("repair-approval", {
        inputFrom: "nodes.claim",
        approvalId: "repair-approval",
        required: true,
        reason: `Approve the one-time Tirion repair for ${PILOT_ISSUE.key} (${PILOT_ISSUE.rule}) in ${PILOT_ISSUE.file}. No PR will be created.`
      }),
      toolStep("delegate", delegateTool, { inputFrom: "nodes.claim" }),
      toolStep("verify", verificationTool, { inputFrom: "nodes.claim" }),
      toolStep("publish", publicationTool, { inputFrom: "nodes.verify" }),
      toolStep("report", reportTool, { inputFrom: "nodes" }),
      outputStep("complete", { inputFrom: "nodes.report" })
    ],
edges: [
  workflowEdge("request", "discover"),
  workflowEdge("discover", "eligibility"),

  workflowEdge("eligibility", "claim", {
    kind: "branch",
    condition: { path: "output.content.eligible", equals: true }
  }),
  workflowEdge("eligibility", "report", { kind: "fallback" }),

  workflowEdge("claim", "repair-approval", {
    kind: "branch",
    condition: { path: "output.content.claimable", equals: true }
  }),
  workflowEdge("claim", "verify", {
    id: "claim-verify-only",
    kind: "branch",
    condition: { path: "output.content.verifyOnly", equals: true }
  }),
  workflowEdge("claim", "report", { kind: "fallback" }),

  workflowEdge("repair-approval", "delegate", {
    kind: "branch",
    condition: { path: "output.approved", equals: true }
  }),
  workflowEdge("repair-approval", "report", { kind: "fallback" }),

  workflowEdge("delegate", "verify", {
    kind: "branch",
    condition: { path: "output.content.workerSucceeded", equals: true }
  }),
  workflowEdge("delegate", "report", { kind: "fallback" }),

  workflowEdge("verify", "publish"),
  workflowEdge("verify", "report", {
    id: "verify-error-report",
    kind: "error"
  }),

  workflowEdge("publish", "report", { id: "publish-report" }),
  workflowEdge("publish", "report", {
    id: "publish-error-report",
    kind: "error"
  }),

  workflowEdge("report", "complete")
]  });
}
