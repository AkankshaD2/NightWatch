import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { VerificationReport } from "./verification.js";

export type EvidenceKind = "discovery" | "eligibility" | "task" | "worker" | "verification" | "publication" | "workflow";

export interface EvidenceEvent {
  readonly schemaVersion: 1;
  readonly timestamp: string;
  readonly kind: EvidenceKind;
  readonly projectKey: string;
  readonly status: string;
  readonly taskId?: string;
  readonly issueKey?: string;
  readonly commitSha?: string;
  readonly checkoutCommitSha?: string;
  readonly toolName?: string;
  readonly toolStatus?: string;
  readonly exitCode?: number | null;
  readonly exitClassification?: string;
  readonly verification?: {
    readonly passed: boolean;
    readonly testsStatus: string;
    readonly analysisStatus: string;
    readonly branchQualityGate: string;
    readonly pullRequestQualityGate: string;
    readonly originalIssueClosure: string;
    readonly checkoutStatus: string;
  };
}

const EVIDENCE_KINDS: readonly EvidenceKind[] = ["discovery", "eligibility", "task", "worker", "verification", "publication", "workflow"];
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function safeToken(value: unknown, label: string): string {
  if (typeof value !== "string" || !SAFE_TOKEN.test(value)) throw new Error(`${label} is not a safe evidence token`);
  return value;
}

function normalizeEvent(value: unknown): EvidenceEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("evidence event must be an object");
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1 || !EVIDENCE_KINDS.includes(record.kind as EvidenceKind)) throw new Error("evidence event schema is invalid");
  const timestamp = safeToken(record.timestamp, "timestamp");
  if (Number.isNaN(Date.parse(timestamp))) throw new Error("evidence timestamp is invalid");
  const projectKey = safeToken(record.projectKey, "projectKey");
  const status = safeToken(record.status, "status");
  const taskId = record.taskId === undefined ? undefined : safeToken(record.taskId, "taskId");
  const issueKey = record.issueKey === undefined ? undefined : safeToken(record.issueKey, "issueKey");
  const commitSha = record.commitSha === undefined ? undefined : record.commitSha;
  if (commitSha !== undefined && (typeof commitSha !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(commitSha))) {
    throw new Error("evidence commitSha is invalid");
  }
  const checkoutCommitSha = record.checkoutCommitSha === undefined ? undefined : record.checkoutCommitSha;
  if (checkoutCommitSha !== undefined && (typeof checkoutCommitSha !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(checkoutCommitSha))) {
    throw new Error("evidence checkoutCommitSha is invalid");
  }
  const toolName = record.toolName === undefined ? undefined : safeToken(record.toolName, "toolName");
  const toolStatus = record.toolStatus === undefined ? undefined : safeToken(record.toolStatus, "toolStatus");
  const exitCode = record.exitCode;
  if (exitCode !== undefined && exitCode !== null && !Number.isSafeInteger(exitCode)) throw new Error("evidence exitCode is invalid");
  const exitClassification = record.exitClassification === undefined ? undefined : safeToken(record.exitClassification, "exitClassification");
  let verification: EvidenceEvent["verification"];
  if (record.verification !== undefined) {
    const item = record.verification;
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error("evidence verification is invalid");
    const check = item as Record<string, unknown>;
    if (typeof check.passed !== "boolean") throw new Error("evidence verification.passed is invalid");
    verification = {
      passed: check.passed,
      testsStatus: safeToken(check.testsStatus, "verification.testsStatus"),
      analysisStatus: safeToken(check.analysisStatus, "verification.analysisStatus"),
      branchQualityGate: safeToken(check.branchQualityGate, "verification.branchQualityGate"),
      pullRequestQualityGate: safeToken(check.pullRequestQualityGate, "verification.pullRequestQualityGate"),
      originalIssueClosure: safeToken(check.originalIssueClosure, "verification.originalIssueClosure"),
      checkoutStatus: safeToken(check.checkoutStatus, "verification.checkoutStatus")
    };
  }
  return {
    schemaVersion: 1,
    timestamp,
    kind: record.kind as EvidenceKind,
    projectKey,
    status,
    ...(taskId === undefined ? {} : { taskId }),
    ...(issueKey === undefined ? {} : { issueKey }),
    ...(commitSha === undefined ? {} : { commitSha: commitSha as string }),
    ...(checkoutCommitSha === undefined ? {} : { checkoutCommitSha: checkoutCommitSha as string }),
    ...(toolName === undefined ? {} : { toolName }),
    ...(toolStatus === undefined ? {} : { toolStatus }),
    ...(exitCode === undefined ? {} : { exitCode: exitCode as number | null }),
    ...(exitClassification === undefined ? {} : { exitClassification }),
    ...(verification === undefined ? {} : { verification })
  };
}

export function verificationEvidence(
  report: VerificationReport,
  taskId: string,
  timestamp = new Date().toISOString()
): EvidenceEvent {
  return normalizeEvent({
    schemaVersion: 1,
    timestamp,
    kind: "verification",
    projectKey: report.projectKey,
    issueKey: report.issueKey,
    taskId,
    commitSha: report.commitSha,
    ...(report.checkout.commitSha === undefined ? {} : { checkoutCommitSha: report.checkout.commitSha }),
    status: report.passed ? "passed" : "failed",
    verification: {
      passed: report.passed,
      testsStatus: report.tests.status,
      analysisStatus: report.analysis.status,
      branchQualityGate: report.branchQualityGate,
      pullRequestQualityGate: report.pullRequestQualityGate,
      originalIssueClosure: report.originalIssueClosure.status,
      checkoutStatus: report.checkout.status
    }
  });
}

export class EvidenceJournal {
  constructor(readonly filePath: string) {}

  async append(event: EvidenceEvent): Promise<void> {
    const sanitized = normalizeEvent(event);
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(sanitized)}\n`, { encoding: "utf8", flag: "a" });
  }

  async read(): Promise<readonly EvidenceEvent[]> {
    let content: string;
    try {
      content = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const lines = content.split(/\r?\n/).filter((line) => line.length > 0);
    return lines.map((line, index) => {
      try {
        return normalizeEvent(JSON.parse(line) as unknown);
      } catch {
        throw new Error(`evidence journal line ${index + 1} is invalid; report generation stopped`);
      }
    });
  }

  async writeMorningReport(outputPath: string, now = new Date()): Promise<string> {
    const events = await this.read();
    if (events.length === 0) throw new Error("no execution evidence exists; refusing to generate a success report");
    const verifications = events.filter((event) => event.kind === "verification" && event.verification !== undefined);
    const latestByTask = new Map<string, EvidenceEvent>();
    for (const event of events) {
      if (event.kind === "task" && event.taskId) latestByTask.set(event.taskId, event);
    }
    const lines = [
      `# NightWatch Morning Report — ${now.toISOString().slice(0, 10)} UTC`,
      "",
      `- Evidence events: ${events.length}`,
      `- Tasks recorded: ${latestByTask.size}`,
      `- Verification records: ${verifications.length}`,
      "",
      "## Task outcomes"
    ];
    if (latestByTask.size === 0) lines.push("- No task execution was recorded.");
    for (const [taskId, event] of latestByTask) {
      const issue = event.issueKey ? `; issue ${event.issueKey}` : "";
      const commit = event.commitSha ? `; commit ${event.commitSha}` : "";
      const checkoutCommit = event.checkoutCommitSha ? `; checkout commit ${event.checkoutCommitSha}` : "";
      lines.push(`- ${taskId}${issue}: ${event.status}${commit}${checkoutCommit}`);
    }
    lines.push("", "## Verification evidence");
    if (verifications.length === 0) lines.push("- No verification has been recorded; no Quality Gate or repair is claimed as passed.");
    for (const event of verifications) {
      const result = event.verification!;
      lines.push(`- ${event.issueKey ?? "unknown issue"} (${event.commitSha ?? "no commit"}): tests=${result.testsStatus}, analysis=${result.analysisStatus}, branch gate=${result.branchQualityGate}, PR gate=${result.pullRequestQualityGate}, original issue=${result.originalIssueClosure}, checkout=${result.checkoutStatus}, checkout commit=${event.checkoutCommitSha ?? "unknown"}, verified=${result.passed}`);
    }
    lines.push("", "This report is derived only from sanitized NightWatch JSONL evidence. A branch Quality Gate is distinct from a pull-request Quality Gate and from closure of the original issue.", "");
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, lines.join("\n"), { encoding: "utf8" });
    return outputPath;
  }
}
