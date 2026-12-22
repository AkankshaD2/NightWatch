
import { mkdir, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { EvidenceJournal } from "./evidence.js";
import { NIGHTWATCH_RUNTIME_DIR, PILOT_ISSUE, PROJECT, SONAR_CLOUD_API } from "./config.js";
import { TaskLedger } from "./ledger.js";
import {
  createOfflineOmegaApp,
  resumeNightWatchWorkflow,
  runNightWatchWorkflow,
  runtimeDirectory
} from "./runtime.js";
import { SonarCloudClient } from "./sonarqube.js";
import { runMonitoringSession } from "./monitor.js";
import { TirionWorker } from "./tirion-worker.js";
import type { TestPlan } from "./verification.js";
import { GitCheckoutStateReader, QualityVerifier } from "./verification.js";
import type { MaintenanceRequest, NightWatchWorkflowDependencies } from "./workflow.js";

const HELP = `NightWatch - fixed-project overnight maintenance pilot

Commands:
  run --checkout PATH --branch FEATURE --commit SHA [--test-command CMD --test-args JSON] [--tirion-profile OAUTH_PROFILE] [--approve-repair]
  resume RUN_ID --approve-repair --approved-by NAME --approval-reason TEXT --tirion-profile OAUTH_PROFILE
  status
  reconcile TASK_ID --worker-stopped
  requeue TASK_ID --confirm-no-side-effects
  report
  monitor

The run command discovers only actual SonarCloud findings. Tirion runs only after explicit Omega approval and positive verification of an OpenAI Codex OAuth profile; API-key routes are refused. Use a clean feature-branch checkout. PR creation is disabled.
`;

interface ParsedArgs {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
}

function parseArgs(arguments_: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];

    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }

    const equalsAt = argument.indexOf("=");
    const name = equalsAt < 0 ? argument.slice(2) : argument.slice(2, equalsAt);

    if (!name || flags.has(name)) {
      throw new Error(`invalid or repeated option: ${argument}`);
    }

    if (equalsAt >= 0) {
      flags.set(name, argument.slice(equalsAt + 1));
    } else if (
      index + 1 < arguments_.length &&
      !arguments_[index + 1].startsWith("--")
    ) {
      flags.set(name, arguments_[index + 1]);
      index += 1;
    } else {
      flags.set(name, true);
    }
  }

  return { positionals, flags };
}

function option(
  flags: ReadonlyMap<string, string | true>,
  name: string
): string | undefined {
  const value = flags.get(name);

  if (value === undefined || value === true) {
    return undefined;
  }

  return value;
}

function requireOption(
  flags: ReadonlyMap<string, string | true>,
  name: string
): string {
  const value = option(flags, name);

  if (!value) {
    throw new Error(`--${name} is required`);
  }

  return value;
}

function hasFlag(
  flags: ReadonlyMap<string, string | true>,
  name: string
): boolean {
  const value = flags.get(name);

  if (value === true) {
    return true;
  }

  if (value !== undefined) {
    throw new Error(`--${name} does not take a value`);
  }

  return false;
}

function assertKnownOptions(
  flags: ReadonlyMap<string, string | true>,
  allowed: readonly string[]
): void {
  const unknown = [...flags.keys()].filter(
    (key) => !allowed.includes(key)
  );

  if (unknown.length > 0) {
    throw new Error(`unknown option: --${unknown[0]}`);
  }
}

function parseTestPlan(
  flags: ReadonlyMap<string, string | true>
): TestPlan | undefined {
  const command = option(flags, "test-command");
  const argsJson = option(flags, "test-args");
  const timeoutRaw = option(flags, "test-timeout-ms");

  if (command === undefined) {
    if (argsJson !== undefined || timeoutRaw !== undefined) {
      throw new Error(
        "--test-args and --test-timeout-ms require --test-command"
      );
    }

    return undefined;
  }

  let args: unknown = [];

  if (argsJson !== undefined) {
    try {
      args = JSON.parse(argsJson) as unknown;
    } catch {
      throw new Error("--test-args must be a JSON string array");
    }
  }

  if (
    !Array.isArray(args) ||
    args.some((item) => typeof item !== "string")
  ) {
    throw new Error("--test-args must be a JSON string array");
  }

  const timeoutMs =
    timeoutRaw === undefined ? undefined : Number(timeoutRaw);

  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 30 * 60_000)
  ) {
    throw new Error(
      "--test-timeout-ms must be an integer from 1 through 1800000"
    );
  }

  return {
    command,
    args: args as string[],
    ...(timeoutMs === undefined ? {} : { timeoutMs })
  };
}

function validateCommitSha(value: string): void {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(value)) {
    throw new Error(
      "--commit must be a full 40- or 64-character Git commit hash"
    );
  }
}

function validateFeatureBranch(branch: string): void {
  if (
    !branch.trim() ||
    branch.toLowerCase() === "main" ||
    branch.toLowerCase() === "master"
  ) {
    throw new Error(
      "NightWatch will not run against main/master; use a dedicated feature branch"
    );
  }
}

async function createRuntime(
  root = process.cwd(),
  buildProviderProfile?: string
) {
  const stateDirectory = runtimeDirectory(root);

  await mkdir(stateDirectory, { recursive: true });

  const store = new FileWorkflowRunStore(
    join(stateDirectory, "workflow-runs.json")
  );

  const evidence = new EvidenceJournal(
    join(stateDirectory, "evidence.jsonl")
  );

  const checkoutReader = new GitCheckoutStateReader();

  const sonar = new SonarCloudClient({
    projectKey: PROJECT.key,
    organization: PROJECT.organization,
    baseUrl: SONAR_CLOUD_API
  });

  const dependencies: NightWatchWorkflowDependencies = {
    sonar,
    ledger: new TaskLedger(store),
    worker: new TirionWorker({ buildProviderProfile }),
    verifier: new QualityVerifier(
      sonar,
      undefined,
      checkoutReader
    ),
    evidence,
    checkoutReader,
    reportPath: join(
      stateDirectory,
      "reports",
      `morning-report-${new Date().toISOString().slice(0, 10)}.md`
    )
  };

  return {
    stateDirectory,
    store,
    evidence,
    sonar,
    dependencies
  };
}

async function runCommand(
  flags: ReadonlyMap<string, string | true>
): Promise<void> {
  assertKnownOptions(flags, [
    "checkout",
    "branch",
    "commit",
    "test-command",
    "test-args",
    "test-timeout-ms",
    "pull-request",
    "tirion-profile",
    "approve-repair"
  ]);

  const checkoutPath = resolve(requireOption(flags, "checkout"));
  const checkoutStat = await stat(checkoutPath);

  if (!checkoutStat.isDirectory()) {
    throw new Error("--checkout must name a directory");
  }

  const branch = requireOption(flags, "branch");
  validateFeatureBranch(branch);

  const commitSha = requireOption(flags, "commit");
  validateCommitSha(commitSha);

  const testPlan = parseTestPlan(flags);
  const approveRepair = hasFlag(flags, "approve-repair");
  const buildProviderProfile = option(flags, "tirion-profile");

  if (
    buildProviderProfile !== undefined &&
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(buildProviderProfile)
  ) {
    throw new Error(
      "--tirion-profile must be a Tirion provider-profile name"
    );
  }

  if (approveRepair && testPlan === undefined) {
    throw new Error(
      "explicit repair approval requires --test-command"
    );
  }

  if (
    approveRepair &&
    buildProviderProfile === undefined
  ) {
    throw new Error(
      "explicit repair approval requires --tirion-profile for an OAuth-only provider"
    );
  }

  const checkout = await new GitCheckoutStateReader().read(
    checkoutPath,
    branch,
    commitSha
  );

  if (checkout.status !== "matched") {
    throw new Error(
      `checkout must be clean and match --branch/--commit before NightWatch proceeds (checkout=${checkout.status})`
    );
  }

  const pullRequestKey = option(flags, "pull-request");

  const request: MaintenanceRequest = {
    projectKey: PROJECT.key,
    organization: PROJECT.organization,
    checkoutPath,
    branch,
    commitSha,
    ...(testPlan === undefined ? {} : { testPlan }),
    ...(pullRequestKey === undefined ? {} : { pullRequestKey })
  };

  const runtime = await createRuntime(
    process.cwd(),
    buildProviderProfile
  );

  const result = await runNightWatchWorkflow(
    createOfflineOmegaApp(),
    runtime.store,
    runtime.dependencies,
    request,
    approveRepair
  );

  console.log(
    JSON.stringify({
      status: result.run.status,
      workflowRunId: result.run.id,
      workflowId: result.run.workflowId,
      reportPath: result.reportPath
    })
  );
}

async function resumeCommand(
  runId: string,
  flags: ReadonlyMap<string, string | true>
): Promise<void> {
  assertKnownOptions(flags, [
    "approve-repair",
    "approved-by",
    "approval-reason",
    "tirion-profile"
  ]);

  if (!hasFlag(flags, "approve-repair")) {
    throw new Error(
      "resume requires explicit --approve-repair"
    );
  }

  const approvedBy = requireOption(flags, "approved-by");
  const approvalReason = requireOption(flags, "approval-reason");
  const buildProviderProfile = requireOption(
    flags,
    "tirion-profile"
  );

  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(buildProviderProfile)) {
    throw new Error(
      "--tirion-profile must be a Tirion provider-profile name"
    );
  }

  const runtime = await createRuntime(
    process.cwd(),
    buildProviderProfile
  );

  const result = await resumeNightWatchWorkflow(
    runtime.store,
    runtime.dependencies,
    runId,
    {
      approveRepair: true,
      approvedBy,
      approvalReason
    }
  );

  console.log(
    JSON.stringify({
      status: result.run.status,
      workflowRunId: runId,
      reportPath: result.reportPath
    })
  );
}

async function statusCommand(): Promise<void> {
  const runtime = await createRuntime();
  const tasks = await runtime.dependencies.ledger.list();

  console.log(
    JSON.stringify({
      projectKey: PROJECT.key,
      tasks
    })
  );
}

async function reconcileCommand(
  taskId: string,
  flags: ReadonlyMap<string, string | true>
): Promise<void> {
  assertKnownOptions(flags, ["worker-stopped"]);

  const runtime = await createRuntime();

  const result =
    await runtime.dependencies.ledger.reconcileInterrupted(
      taskId,
      hasFlag(flags, "worker-stopped")
    );

  console.log(JSON.stringify(result));
}

async function requeueCommand(
  taskId: string,
  flags: ReadonlyMap<string, string | true>
): Promise<void> {
  assertKnownOptions(flags, ["confirm-no-side-effects"]);

  const runtime = await createRuntime();

  const result =
    await runtime.dependencies.ledger.requeueAfterReview(
      taskId,
      hasFlag(flags, "confirm-no-side-effects")
    );

  console.log(JSON.stringify(result));
}

async function reportCommand(
  flags: ReadonlyMap<string, string | true>
): Promise<void> {
  assertKnownOptions(flags, []);

  const runtime = await createRuntime();

  const reportPath = join(
    runtime.stateDirectory,
    "reports",
    `morning-report-${new Date().toISOString().slice(0, 10)}.md`
  );

  await runtime.evidence.writeMorningReport(reportPath);

  console.log(JSON.stringify({ reportPath }));
}

async function monitorCommand(once: boolean): Promise<void> {
  const stateDirectory = runtimeDirectory(process.cwd());
  const sonar = new SonarCloudClient({
    projectKey: "AkankshaD2_NightWatch",
    organization: PROJECT.organization,
    baseUrl: SONAR_CLOUD_API
  });

  const journalPath = join(stateDirectory, "monitor.jsonl");

  console.log(JSON.stringify({
    event: "monitor_started",
    projectKey: "AkankshaD2_NightWatch",
    branch: "main",
    mode: once ? "once" : "six-hour",
    durationHours: once ? 0 : 6,
    intervalMinutes: 10,
    journalPath
  }));

  if (once) {
    const { monitorOnce } = await import("./monitor.js");
    const record = await monitorOnce(sonar, journalPath);
    console.log(JSON.stringify(record));
    return;
  }

await runMonitoringSession(sonar, journalPath, {
  durationMs: 6 * 60 * 60 * 1000,
  intervalMs: 10 * 60 * 1000,
  sessionPath: join(stateDirectory, "monitor-session.json"),
  onRecord: (record) => console.log(JSON.stringify(record))
});
  console.log(JSON.stringify({
    event: "monitor_completed",
    projectKey: "AkankshaD2_NightWatch",
    journalPath
  }));
}
export async function runCli(
  arguments_: readonly string[] = process.argv.slice(2)
): Promise<void> {
  try {
    const command = arguments_[0] ?? "help";
    const parsed = parseArgs(arguments_.slice(1));

    switch (command) {
      case "help":
      case "--help":
      case "-h":
        if (
          parsed.positionals.length > 0 ||
          parsed.flags.size > 0
        ) {
          throw new Error("help takes no arguments");
        }

        console.log(HELP);
        return;

      case "run":
        if (parsed.positionals.length > 0) {
          throw new Error("run takes options only");
        }

        await runCommand(parsed.flags);
        return;

      case "resume":
        if (parsed.positionals.length !== 1) {
          throw new Error(
            "resume requires one workflow run ID"
          );
        }

        await resumeCommand(
          parsed.positionals[0],
          parsed.flags
        );
        return;

      case "status":
        if (
          parsed.positionals.length > 0 ||
          parsed.flags.size > 0
        ) {
          throw new Error("status takes no arguments");
        }

        await statusCommand();
        return;

      case "reconcile":
        if (parsed.positionals.length !== 1) {
          throw new Error(
            "reconcile requires one task ID"
          );
        }

        await reconcileCommand(
          parsed.positionals[0],
          parsed.flags
        );
        return;

      case "requeue":
        if (parsed.positionals.length !== 1) {
          throw new Error(
            "requeue requires one task ID"
          );
        }

        await requeueCommand(
          parsed.positionals[0],
          parsed.flags
        );
        return;

      case "monitor": {
        if (parsed.positionals.length > 0) {
          throw new Error("monitor takes no positional arguments");
        }

        assertKnownOptions(parsed.flags, ["once"]);
        const once = hasFlag(parsed.flags, "once");

        await monitorCommand(once);
        return;
      }
      case "report":
        if (parsed.positionals.length > 0) {
          throw new Error("report takes options only");
        }

        await reportCommand(parsed.flags);
        return;

      default:
        throw new Error(`unknown command: ${command}`);
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "unexpected NightWatch failure";

    console.error(
      `NightWatch stopped safely: ${message}`
    );

    process.exitCode = 1;
  }
}

export const NIGHTWATCH_DEFAULT_STATE_DIRECTORY =
  NIGHTWATCH_RUNTIME_DIR;

export const NIGHTWATCH_DEFAULT_PILOT = PILOT_ISSUE;
