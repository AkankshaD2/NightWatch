import {
  appendFile,
  mkdir,
  readFile,
  rename,
  writeFile
} from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";import type { SonarCloudClient, SonarIssue } from "./sonarqube.js";

export interface MonitorSnapshot {
  readonly projectKey: string;
  readonly issues: number;
  readonly openIssues: number;
  readonly issueTypes: Readonly<Record<string, number>>;
  readonly severities: Readonly<Record<string, number>>;
  readonly hotspots: number;
  readonly hotspotStatuses: Readonly<Record<string, number>>;
  readonly qualityGate: string;
  readonly analysis: {
    readonly key: string;
    readonly date: string;
    readonly revision?: string;
  } | null;
}
export async function saveMonitorSession(
  path: string,
  session: MonitorSession
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });

  const temporaryPath = `${path}.tmp`;

  await writeFile(
    temporaryPath,
    `${JSON.stringify(session, null, 2)}\n`,
    "utf8"
  );

  await rename(temporaryPath, path);
}
export async function loadMonitorSession(
  path: string
): Promise<MonitorSession | undefined> {
  let content: string;

  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  try {
    const value: unknown = JSON.parse(content);

    if (
      typeof value !== "object" ||
      value === null
    ) {
      throw new Error();
    }

    const session = value as Record<string, unknown>;

    if (
      session.schemaVersion !== 1 ||
      typeof session.sessionId !== "string" ||
      session.sessionId.length === 0 ||
      typeof session.startedAt !== "string" ||
      Number.isNaN(Date.parse(session.startedAt)) ||
      typeof session.scheduledEndAt !== "string" ||
      Number.isNaN(Date.parse(session.scheduledEndAt)) ||
      typeof session.lastHeartbeatAt !== "string" ||
      Number.isNaN(Date.parse(session.lastHeartbeatAt)) ||
      !["running", "completed", "interrupted"].includes(
        String(session.status)
      )
    ) {
      throw new Error();
    }

    return session as unknown as MonitorSession;
  } catch {
    throw new Error("Invalid monitor session state");
  }
}
export interface MonitorRecord {
  readonly schemaVersion: 1;
  readonly timestamp: string;
  readonly status: "success" | "failed";
  readonly snapshot?: MonitorSnapshot;
  readonly changes?: {
    readonly issues: number;
    readonly openIssues: number;
    readonly hotspots: number;
    readonly qualityGateChanged: boolean;
    readonly analysisChanged: boolean;
  };
  readonly error?: string;
}
export interface MonitorSession {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly startedAt: string;
  readonly scheduledEndAt: string;
  readonly status: "running" | "completed" | "interrupted";
  readonly lastHeartbeatAt: string;
}

function countBy(
  values: readonly string[]
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function countOpenIssues(issues: readonly SonarIssue[]): number {
  return issues.filter(
    (issue) => (issue.status ?? "").toUpperCase() === "OPEN"
  ).length;
}

async function previousSnapshot(
  journalPath: string
): Promise<MonitorSnapshot | undefined> {
  let content: string;

  try {
    content = await readFile(journalPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const lines = content.split("\n").filter((line) => line.trim());
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const record = JSON.parse(lines[index]) as MonitorRecord;
      if (
        record.schemaVersion === 1 &&
        record.status === "success" &&
        record.snapshot
      ) {
        return record.snapshot;
      }
    } catch {
      if (index !== lines.length - 1) {
        throw new Error(`Invalid monitor journal entry at line ${index + 1}`);
      }
    }
  }

  return undefined;
}

export async function monitorOnce(
  sonar: SonarCloudClient,
  journalPath: string
): Promise<MonitorRecord> {
  const timestamp = new Date().toISOString();

  try {
    const previous = await previousSnapshot(journalPath);

    const [findings, analysis, gate] = await Promise.all([
      sonar.fetchProjectFindings(),
      sonar.fetchLatestAnalysis(),
      sonar.fetchQualityGate({ branch: "main" })
    ]);

    const snapshot: MonitorSnapshot = {
      projectKey: findings.projectKey,
      issues: findings.issues.length,
      openIssues: countOpenIssues(findings.issues),
      issueTypes: countBy(findings.issues.map((issue) => issue.type)),
      severities: countBy(
        findings.issues.map((issue) => issue.severity ?? "UNKNOWN")
      ),
      hotspots: findings.hotspots.length,
      hotspotStatuses: countBy(
        findings.hotspots.map((hotspot) => hotspot.status ?? "UNKNOWN")
      ),
      qualityGate: gate.status,
      analysis
    };

    const record: MonitorRecord = {
      schemaVersion: 1,
      timestamp,
      status: "success",
      snapshot,
      ...(previous === undefined
        ? {}
        : {
            changes: {
              issues: snapshot.issues - previous.issues,
              openIssues: snapshot.openIssues - previous.openIssues,
              hotspots: snapshot.hotspots - previous.hotspots,
              qualityGateChanged:
                snapshot.qualityGate !== previous.qualityGate,
              analysisChanged:
                snapshot.analysis?.key !== previous.analysis?.key
            }
          })
    };

    await mkdir(dirname(journalPath), { recursive: true });
    await appendFile(journalPath, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  } catch (error) {
    const record: MonitorRecord = {
      schemaVersion: 1,
      timestamp,
      status: "failed",
      error: error instanceof Error ? error.message : String(error)
    };

    await mkdir(dirname(journalPath), { recursive: true });
    await appendFile(journalPath, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }
}

export async function runMonitoringSession(
  sonar: SonarCloudClient,
  journalPath: string,
  options: {
    readonly durationMs?: number;
    readonly intervalMs?: number;
    readonly sessionPath?: string;
    readonly onRecord?: (record: MonitorRecord) => void;
  } = {}
): Promise<MonitorSession> {
  const durationMs = options.durationMs ?? 6 * 60 * 60 * 1000;
  const intervalMs = options.intervalMs ?? 10 * 60 * 1000;
  const sessionPath = options.sessionPath ?? `${journalPath}.session.json`;

  if (!Number.isSafeInteger(durationMs) || durationMs < 1) {
    throw new Error("monitor duration must be a positive integer");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
    throw new Error("monitor interval must be a positive integer");
  }

  const now = new Date();
  let session = await loadMonitorSession(sessionPath);

  if (session?.status === "running") {
    const scheduledEnd = Date.parse(session.scheduledEndAt);

    if (scheduledEnd <= now.getTime()) {
      session = {
        ...session,
        status: "completed",
        lastHeartbeatAt: now.toISOString()
      };
      await saveMonitorSession(sessionPath, session);
      return session;
    }
  } else {
    session = {
      schemaVersion: 1,
      sessionId: randomUUID(),
      startedAt: now.toISOString(),
      scheduledEndAt: new Date(now.getTime() + durationMs).toISOString(),
      status: "running",
      lastHeartbeatAt: now.toISOString()
    };
    await saveMonitorSession(sessionPath, session);
  }

  while (session.status === "running") {
    const remaining = Date.parse(session.scheduledEndAt) - Date.now();

    if (remaining <= 0) {
      break;
    }

    const record = await monitorOnce(sonar, journalPath);
    options.onRecord?.(record);

    session = {
      ...session,
      lastHeartbeatAt: new Date().toISOString()
    };
    await saveMonitorSession(sessionPath, session);

    const timeLeft = Date.parse(session.scheduledEndAt) - Date.now();
    if (timeLeft <= 0) {
      break;
    }

    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(intervalMs, timeLeft))
    );
  }

  session = {
    ...session,
    status: "completed",
    lastHeartbeatAt: new Date().toISOString()
  };
  await saveMonitorSession(sessionPath, session);

  return session;
}