import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams, SpawnOptions } from "node:child_process";

const ENVIRONMENT_ALLOWLIST = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "LANG", "LC_ALL", "TERM"
]);

export type ProcessStatus = "completed" | "timeout" | "aborted" | "output_limit" | "launch_error";

export interface ProcessResult {
  readonly status: ProcessStatus;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly errorCode?: string;
}

export interface RunProcessOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes?: number;
  readonly input?: string;
  readonly signal?: AbortSignal;
  readonly envSource?: NodeJS.ProcessEnv;
}

export function filteredProcessEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (ENVIRONMENT_ALLOWLIST.has(key.toUpperCase()) && value !== undefined) safe[key] = value;
  }
  return safe;
}

export async function runProcess(
  executable: string,
  args: readonly string[],
  options: RunProcessOptions
): Promise<ProcessResult> {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new TypeError("timeoutMs must be positive");
  if (options.signal?.aborted) {
    return { status: "aborted", exitCode: null, signal: null, stdout: "", stderr: "", durationMs: 0 };
  }
  const maxOutputBytes = options.maxOutputBytes ?? 1_000_000;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) throw new TypeError("maxOutputBytes must be positive");
  const startedAt = Date.now();
  let child: ChildProcessWithoutNullStreams;
  try {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: filteredProcessEnvironment(options.envSource),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    };
    child = spawn(executable, [...args], spawnOptions) as ChildProcessWithoutNullStreams;
  } catch {
    return { status: "launch_error", exitCode: null, signal: null, stdout: "", stderr: "", durationMs: Date.now() - startedAt };
  }

  return await new Promise<ProcessResult>((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let captured = 0;
    let status: ProcessStatus = "completed";
    let settled = false;
    let errorCode: string | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const requestKill = (nextStatus: ProcessStatus): void => {
      if (status === "completed") status = nextStatus;
      if (!child.killed) child.kill();
      if (killTimer === undefined) killTimer = setTimeout(() => child.kill(), 1_000);
    };
    const timer = setTimeout(() => requestKill("timeout"), options.timeoutMs);
    const onAbort = (): void => requestKill("aborted");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const acceptChunk = (destination: Buffer[], chunk: Buffer): void => {
      captured += chunk.byteLength;
      if (captured > maxOutputBytes) {
        requestKill("output_limit");
        return;
      }
      destination.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => acceptChunk(stdout, Buffer.from(chunk)));
    child.stderr.on("data", (chunk: Buffer) => acceptChunk(stderr, Buffer.from(chunk)));
    child.on("error", (error: NodeJS.ErrnoException) => {
      errorCode = error.code ?? "SPAWN_ERROR";
      status = "launch_error";
    });
    child.on("close", (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.input !== undefined && child.stdin.writable) child.stdin.end();
      resolve({
        status,
        exitCode,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        durationMs: Date.now() - startedAt,
        ...(errorCode === undefined ? {} : { errorCode })
      });
    });
    if (options.input !== undefined) child.stdin.end(options.input, "utf8");
  });
}
