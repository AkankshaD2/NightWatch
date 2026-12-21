import type { ProcessResult } from "./process.js";
import { runProcess } from "./process.js";
import type { SonarIssue } from "./sonarqube.js";

export interface TirionStructuredResult {
  readonly schemaVersion: 1;
  readonly outcomeStatus: string;
  readonly exitCode: number;
  readonly exitClassification: string;
}

export interface TirionWorkerResult {
  readonly status: "completed" | "incomplete" | "failed" | "cancelled" | "invalid_result" | "timeout" | "aborted" | "output_limit" | "launch_error" | "provider_unverified";
  readonly exitCode: number | null;
  readonly exitClassification?: string;
  readonly outcomeStatus?: string;
  readonly durationMs: number;
}

export interface TirionWorkerRequest {
  readonly checkoutPath: string;
  readonly issue: SonarIssue;
  readonly signal?: AbortSignal;
}

export interface TirionOAuthProfileVerifier {
  isCodexOAuthProfile(profile: string, checkoutPath: string, signal?: AbortSignal): Promise<boolean>;
}

export interface TirionWorkerOptions {
  readonly executable?: string;
  readonly buildProviderProfile?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly commandFactory?: (request: TirionWorkerRequest, prompt: string) => { readonly executable: string; readonly args: readonly string[] };
  readonly processRunner?: typeof runProcess;
  readonly oauthProfileVerifier?: TirionOAuthProfileVerifier;
}

function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

export function parseTirionStructuredResult(stdout: string): TirionStructuredResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error("Tirion did not return valid result-json");
  }
  const root = requiredRecord(parsed, "Tirion result");
  let outcome: Record<string, unknown>;
  try {
    outcome = requiredRecord(root.outcome, "Tirion outcome");
  } catch {
    throw new Error("Tirion result-json did not match the supported schema");
  }
  if (root.schema_version !== 1 || typeof outcome.status !== "string" ||
      !Number.isSafeInteger(root.exit_code) || typeof root.exit_classification !== "string") {
    throw new Error("Tirion result-json did not match the supported schema");
  }
  return {
    schemaVersion: 1,
    outcomeStatus: outcome.status,
    exitCode: root.exit_code as number,
    exitClassification: root.exit_classification
  };
}

export function parseTirionOAuthProfileStatus(stdout: string, expectedProfile: string): boolean {
  try {
    const root = requiredRecord(JSON.parse(stdout) as unknown, "Tirion auth status");
    if (root.schema !== 1 || root.command !== "auth.status") return false;
    const data = requiredRecord(root.data, "Tirion auth status data");
    if (!Array.isArray(data.statuses)) return false;
    const matching = data.statuses.filter((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const row = value as Record<string, unknown>;
      return row.profile === expectedProfile || row.provider === expectedProfile;
    });
    if (matching.length !== 1) return false;
    const row = requiredRecord(matching[0], "Tirion auth status row");
    return row.section === "openai_codex" &&
      row.oauth === true &&
      row.oauth_configured === true &&
      typeof row.effective_source === "string" && /oauth/i.test(row.effective_source) &&
      typeof row.oauth_token === "object" && row.oauth_token !== null && !Array.isArray(row.oauth_token);
  } catch {
    return false;
  }
}

const SAFE_PROVIDER_PROFILE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export class CliTirionOAuthProfileVerifier implements TirionOAuthProfileVerifier {
  constructor(
    private readonly executable = "tirion",
    private readonly processRunner: typeof runProcess = runProcess,
    private readonly timeoutMs = 10_000
  ) {}

  async isCodexOAuthProfile(profile: string, checkoutPath: string, signal?: AbortSignal): Promise<boolean> {
    if (!SAFE_PROVIDER_PROFILE.test(profile)) return false;
    const result = await this.processRunner(this.executable, ["auth", "status", profile, "--json"], {
      cwd: checkoutPath,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: 16_384,
      signal
    });
    return result.status === "completed" && result.exitCode === 0 && parseTirionOAuthProfileStatus(result.stdout, profile);
  }
}

export function createTirionRepairPrompt(request: TirionWorkerRequest): string {
  const { issue } = request;
  return [
    "Repair the single SonarQube issue identified below in this checkout.",
    "Inspect only the relevant source and project test instructions; do not read .env files, credential stores, private keys, local Tirion configuration, or other private credential files.",
    "Do not read, print, copy, transmit, or ask for SonarQube or GitHub credentials.",
    "Do not create, switch, push, or merge branches; do not commit; do not open or publish a pull request.",
    "Make the smallest source change needed. Do not claim success unless the change and relevant tests are completed.",
    `Issue key: ${issue.key}`,
    `Rule: ${issue.ruleKey}`,
    `File: ${issue.filePath}`,
    `Reported line: ${issue.line ?? "not supplied"}`,
    "Return a concise summary of the source change and any tests actually run."
  ].join("\n");
}

function mapProcessFailure(result: ProcessResult): TirionWorkerResult | null {
  if (result.status === "completed") return null;
  return {
    status: result.status,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    ...(result.status === "launch_error" && result.errorCode ? { exitClassification: result.errorCode } : {})
  };
}

export class TirionWorker {
  private readonly executable: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly commandFactory: NonNullable<TirionWorkerOptions["commandFactory"]>;
  private readonly processRunner: typeof runProcess;
  private readonly oauthProfileVerifier: TirionOAuthProfileVerifier;
  private readonly buildProviderProfile?: string;

  constructor(options: TirionWorkerOptions = {}) {
    this.executable = options.executable ?? "tirion";
    this.buildProviderProfile = options.buildProviderProfile;
    this.timeoutMs = options.timeoutMs ?? 15 * 60_000;
    this.maxOutputBytes = options.maxOutputBytes ?? 1_000_000;
    this.processRunner = options.processRunner ?? runProcess;
    this.oauthProfileVerifier = options.oauthProfileVerifier ?? new CliTirionOAuthProfileVerifier(this.executable, this.processRunner);
    this.commandFactory = options.commandFactory ?? ((request) => ({
      executable: this.executable,
      args: [
        ...(this.buildProviderProfile === undefined ? [] : ["--build-provider-profile", this.buildProviderProfile]),
        "--mode", "build",
        "--cd", request.checkoutPath,
        "--prompt", "-",
        "--format", "result-json",
        "--prompt-permission-mode", "fail-on-ask",
        "--timeout", String(Math.max(1, Math.floor((this.timeoutMs - 1_000) / 1_000)))
      ]
    }));
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) throw new TypeError("Tirion timeoutMs must be positive");
  }

  async run(request: TirionWorkerRequest): Promise<TirionWorkerResult> {
    if (request.signal?.aborted) return { status: "aborted", exitCode: null, durationMs: 0 };
    if (!this.buildProviderProfile ||
        !await this.oauthProfileVerifier.isCodexOAuthProfile(this.buildProviderProfile, request.checkoutPath, request.signal)) {
      return { status: "provider_unverified", exitCode: null, durationMs: 0 };
    }
    const prompt = createTirionRepairPrompt(request);
    const command = this.commandFactory(request, prompt);
    const processResult = await this.processRunner(command.executable, command.args, {
      cwd: request.checkoutPath,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      input: prompt,
      signal: request.signal
    });
    const mappedFailure = mapProcessFailure(processResult);
    if (mappedFailure) return mappedFailure;

    let result: TirionStructuredResult;
    try {
      result = parseTirionStructuredResult(processResult.stdout);
    } catch {
      return {
        status: "invalid_result",
        exitCode: processResult.exitCode,
        durationMs: processResult.durationMs
      };
    }
    if (result.exitCode !== processResult.exitCode) {
      return { status: "invalid_result", exitCode: processResult.exitCode, durationMs: processResult.durationMs };
    }
    const succeeded = result.exitCode === 0 && result.exitClassification === "success" && result.outcomeStatus === "completed";
    return {
      status: succeeded ? "completed" : result.outcomeStatus === "incomplete" ? "incomplete" : result.outcomeStatus === "cancelled" ? "cancelled" : "failed",
      exitCode: processResult.exitCode,
      exitClassification: result.exitClassification,
      outcomeStatus: result.outcomeStatus,
      durationMs: processResult.durationMs
    };
  }
}

