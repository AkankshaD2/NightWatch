import { basename, isAbsolute, resolve } from "node:path";
import { runProcess } from "./process.js";
import { isOpenSonarIssue, SonarApiError } from "./sonarqube.js";
import type { SonarAnalysis, SonarCloudClient, SonarQualityGateStatus } from "./sonarqube.js";

export interface TestPlan {
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
}

export type TestStatus = "passed" | "failed" | "timeout" | "aborted" | "output_limit" | "launch_error" | "not_configured" | "invalid_plan";

export interface TestResult {
  readonly status: TestStatus;
  readonly command?: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
}

export interface SonarStatus {
  readonly status: "fresh" | "stale" | "revision_mismatch" | "not_found" | "unavailable" | "not_checked" | "unknown";
  readonly date?: string;
  readonly revision?: string;
  readonly failureKind?: string;
}

export interface IssueClosureStatus {
  readonly status: "fixed" | "open" | "not_found_or_resolved" | "unknown" | "unavailable";
}

export type CheckoutStatus = "matched" | "branch_mismatch" | "commit_mismatch" | "dirty" | "unavailable";

export interface CheckoutState {
  readonly status: CheckoutStatus;
  readonly branch?: string;
  readonly commitSha?: string;
  readonly workingTreeClean?: boolean;
}

export interface CheckoutStateReader {
  read(checkoutPath: string, expectedBranch: string, expectedCommitSha: string): Promise<CheckoutState>;
}

export class GitCheckoutStateReader implements CheckoutStateReader {
  async read(checkoutPath: string, expectedBranch: string, expectedCommitSha: string): Promise<CheckoutState> {
    const commands = await Promise.all([
      runProcess("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: checkoutPath, timeoutMs: 5_000, maxOutputBytes: 512 }),
      runProcess("git", ["rev-parse", "HEAD"], { cwd: checkoutPath, timeoutMs: 5_000, maxOutputBytes: 512 }),
      runProcess("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: checkoutPath, timeoutMs: 10_000, maxOutputBytes: 16_384 })
    ]);
    if (commands.some((command) => command.status !== "completed" || command.exitCode !== 0)) return { status: "unavailable" };
    const branch = commands[0].stdout.trim();
    const commitSha = commands[1].stdout.trim();
    const workingTreeClean = commands[2].stdout.length === 0;
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(commitSha) || !branch) return { status: "unavailable" };
    if (branch !== expectedBranch) return { status: "branch_mismatch", branch, commitSha, workingTreeClean };
    if (commitSha.toLowerCase() !== expectedCommitSha.toLowerCase()) return { status: "commit_mismatch", branch, commitSha, workingTreeClean };
    if (!workingTreeClean) return { status: "dirty", branch, commitSha, workingTreeClean };
    return { status: "matched", branch, commitSha, workingTreeClean };
  }
}

export interface VerificationReport {
  readonly projectKey: string;
  readonly issueKey: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly checkout: CheckoutState;
  readonly tests: TestResult;
  readonly analysis: SonarStatus;
  readonly branchQualityGate: SonarQualityGateStatus;
  readonly pullRequestQualityGate: SonarQualityGateStatus | "NOT_CHECKED" | "UNAVAILABLE";
  readonly originalIssueClosure: IssueClosureStatus;
  readonly passed: boolean;
}

export interface VerificationRequest {
  readonly projectKey: string;
  readonly issueKey: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly checkoutPath: string;
  readonly testPlan?: TestPlan;
  readonly baselineAnalysis?: SonarAnalysis | null;
  readonly pullRequestKey?: string;
  readonly signal?: AbortSignal;
}

export interface TestSuiteRunner {
  run(checkoutPath: string, plan: TestPlan | undefined, signal?: AbortSignal): Promise<TestResult>;
}

export interface CandidatePublisher {
  publish(report: VerificationReport): Promise<{ readonly pullRequestKey: string }>;
}

export type PublicationResult =
  | { readonly status: "blocked"; readonly reason: "verification_failed" }
  | { readonly status: "disabled"; readonly reason: "publisher_not_configured" }
  | { readonly status: "published"; readonly pullRequestKey: string };

const ALLOWED_TEST_EXECUTABLES = new Set([
  "python", "python3", "python.exe", "python3.exe", "pytest", "pytest.exe", "node", "node.exe",
  "npm", "npm.cmd", "npx", "npx.cmd", "dotnet", "dotnet.exe", "cargo", "cargo.exe",
  "mvn", "mvn.cmd", "gradle", "gradle.bat", "gradlew", "gradlew.bat"
]);

export class LocalTestSuiteRunner implements TestSuiteRunner {
  constructor(private readonly defaultTimeoutMs = 10 * 60_000, private readonly maxOutputBytes = 2_000_000) {}

  async run(checkoutPath: string, plan: TestPlan | undefined, signal?: AbortSignal): Promise<TestResult> {
    if (plan === undefined) return { status: "not_configured", exitCode: null, durationMs: 0 };
    if (!plan.command.trim() || plan.args.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
        !ALLOWED_TEST_EXECUTABLES.has(basename(plan.command).toLowerCase()) ||
        !Number.isSafeInteger(plan.timeoutMs ?? this.defaultTimeoutMs) || (plan.timeoutMs ?? this.defaultTimeoutMs) < 1) {
      return { status: "invalid_plan", exitCode: null, durationMs: 0 };
    }
    const cwd = isAbsolute(checkoutPath) ? resolve(checkoutPath) : resolve(checkoutPath);
    const result = await runProcess(plan.command, plan.args, {
      cwd,
      timeoutMs: plan.timeoutMs ?? this.defaultTimeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      signal
    });
    const status: TestStatus = result.status === "completed"
      ? result.exitCode === 0 ? "passed" : "failed"
      : result.status;
    return {
      status,
      command: basename(plan.command),
      exitCode: result.exitCode,
      durationMs: result.durationMs
    };
  }
}

function mapSonarFailure(error: unknown): SonarStatus {
  return {
    status: "unavailable",
    failureKind: error instanceof SonarApiError ? error.kind : "unexpected"
  };
}

function validateCommitSha(commitSha: string): boolean {
  return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(commitSha);
}

function compareAnalysis(
  candidate: SonarAnalysis | null,
  baseline: SonarAnalysis | null | undefined,
  commitSha: string
): SonarStatus {
  if (!candidate) return { status: "not_found" };
  if (!baseline) return { status: "unknown", date: candidate.date, ...(candidate.revision ? { revision: candidate.revision } : {}) };
  if (!candidate.revision || candidate.revision.toLowerCase() !== commitSha.toLowerCase()) {
    return { status: "revision_mismatch", date: candidate.date, ...(candidate.revision ? { revision: candidate.revision } : {}) };
  }
  if (Date.parse(candidate.date) <= Date.parse(baseline.date)) {
    return { status: "stale", date: candidate.date, revision: candidate.revision };
  }
  return { status: "fresh", date: candidate.date, revision: candidate.revision };
}

function classifyIssueClosure(issue: Awaited<ReturnType<SonarCloudClient["fetchIssueByKey"]>>): IssueClosureStatus {
  if (!issue) return { status: "not_found_or_resolved" };
  if (issue.resolution === "FIXED" && (issue.status === "CLOSED" || issue.status === "RESOLVED")) return { status: "fixed" };
  if (isOpenSonarIssue(issue)) return { status: "open" };
  return { status: "unknown" };
}

export class QualityVerifier {
  constructor(
    private readonly sonar: SonarCloudClient,
    private readonly testRunner: TestSuiteRunner = new LocalTestSuiteRunner(),
    private readonly checkoutReader: CheckoutStateReader = new GitCheckoutStateReader()
  ) {}

  async verify(request: VerificationRequest): Promise<VerificationReport> {
    const testsPromise = this.testRunner.run(request.checkoutPath, request.testPlan, request.signal);
    const checkoutPromise = this.checkoutReader.read(request.checkoutPath, request.branch, request.commitSha);
    const analysisPromise = this.sonar.fetchLatestAnalysis(request.branch);
    const gatePromise = this.sonar.fetchQualityGate({ branch: request.branch });
    const closurePromise = this.sonar.fetchIssueByKey(request.issueKey, request.branch);
    const pullRequestGatePromise = request.pullRequestKey
      ? this.sonar.fetchQualityGate({ pullRequest: request.pullRequestKey })
      : Promise.resolve(null);
    const [testsSettled, checkoutSettled, analysisSettled, gateSettled, closureSettled, prGateSettled] = await Promise.allSettled([
      testsPromise,
      checkoutPromise,
      analysisPromise,
      gatePromise,
      closurePromise,
      pullRequestGatePromise
    ]);
    const tests: TestResult = testsSettled.status === "fulfilled"
      ? testsSettled.value
      : { status: "failed", exitCode: null, durationMs: 0 };
    const checkout: CheckoutState = checkoutSettled.status === "fulfilled" ? checkoutSettled.value : { status: "unavailable" };
    const candidateAnalysis = analysisSettled.status === "fulfilled" ? analysisSettled.value : null;
    const analysis: SonarStatus = analysisSettled.status === "fulfilled"
      ? compareAnalysis(candidateAnalysis, request.baselineAnalysis, request.commitSha)
      : mapSonarFailure(analysisSettled.reason);
    const branchQualityGate: SonarQualityGateStatus = gateSettled.status === "fulfilled"
      ? gateSettled.value.status
      : "UNKNOWN";
    const pullRequestQualityGate: SonarQualityGateStatus | "NOT_CHECKED" | "UNAVAILABLE" = request.pullRequestKey === undefined
      ? "NOT_CHECKED"
      : prGateSettled.status === "fulfilled"
        ? prGateSettled.value?.status ?? "UNKNOWN"
        : "UNAVAILABLE";
    const originalIssueClosure = closureSettled.status === "fulfilled"
      ? classifyIssueClosure(closureSettled.value)
      : { status: "unavailable" as const };
    const pullRequestGatePassed = request.pullRequestKey === undefined || pullRequestQualityGate === "OK";
    const passed = validateCommitSha(request.commitSha) &&
      checkout.status === "matched" &&
      tests.status === "passed" &&
      analysis.status === "fresh" &&
      request.branch.toLowerCase() !== "main" &&
      request.branch.toLowerCase() !== "master" &&
      branchQualityGate === "OK" &&
      pullRequestGatePassed &&
      originalIssueClosure.status === "fixed";
    return {
      projectKey: request.projectKey,
      issueKey: request.issueKey,
      branch: request.branch,
      commitSha: request.commitSha,
      checkout,
      tests,
      analysis,
      branchQualityGate,
      pullRequestQualityGate,
      originalIssueClosure,
      passed
    };
  }
}

export async function publishCandidate(
  report: VerificationReport,
  publisher?: CandidatePublisher
): Promise<PublicationResult> {
  if (!report.passed) return { status: "blocked", reason: "verification_failed" };
  if (!publisher) return { status: "disabled", reason: "publisher_not_configured" };
  const result = await publisher.publish(report);
  return { status: "published", pullRequestKey: result.pullRequestKey };
}

export function sonarFailureKind(error: unknown): string {
  return error instanceof SonarApiError ? error.kind : "unexpected";
}
