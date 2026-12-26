import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { spawn } from "node:child_process";
import type { EvalResult } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;
const KILL_GRACE_MS = 2_000;

export interface IsolatedEvalParams {
  evalCommand: string;
  workspaceDir: string;
  artifactPaths: string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Optional environment variables merged over `process.env` when spawning the evaluation command. */
  env?: Record<string, string>;
  evalHarnessDir?: string;
  /** When true, strip credential/token environment variables before executing evalCommand. */
  isolateEnv?: boolean;
  /** Optional cooperative cancellation signal for long-running evaluations. */
  signal?: AbortSignal;
}

const SENSITIVE_ENV_KEY_RE =
  /(?:_TOKEN|_KEY|_SECRET|_PASSWORD|_CREDENTIAL|^(?:ANTHROPIC|OPENAI|CLAUDE|GEMINI|CODEX|AWS_SECRET|AWS_SESSION|GITHUB_TOKEN|HF_TOKEN|API_KEY))/i;

export function buildSanitizedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (!SENSITIVE_ENV_KEY_RE.test(key)) {
      filtered[key] = value;
    }
  }
  return { ...filtered, ...extraEnv };
}

function buildEvalEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string> | undefined,
  isolateEnv: boolean,
): NodeJS.ProcessEnv {
  if (!isolateEnv) {
    return { ...baseEnv, ...overrides };
  }
  return buildSanitizedEnv(baseEnv, overrides);
}

interface HarnessEntry {
  relPath: string;
  isDir: boolean;
}

interface TailBuffer {
  append(chunk: Buffer): void;
  toString(): string;
  isTruncated(): boolean;
}

/**
 * Bounded byte buffer that keeps the trailing `maxBytes` of output so final
 * score lines (SCORE=, score:, JSON) are preserved without unbounded memory growth.
 */
function createTailBuffer(maxBytes: number): TailBuffer {
  let chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  return {
    append(chunk: Buffer): void {
      if (chunk.byteLength === 0) return;

      if (chunk.byteLength >= maxBytes) {
        // Copy only the retained tail so an oversized chunk can be GC'd.
        const wasOverflow = chunk.byteLength > maxBytes || totalBytes > 0;
        chunks = [Buffer.from(chunk.subarray(chunk.byteLength - maxBytes))];
        totalBytes = maxBytes;
        if (wasOverflow) truncated = true;
        return;
      }

      chunks.push(chunk);
      totalBytes += chunk.byteLength;

      while (totalBytes > maxBytes) {
        truncated = true;
        const overflow = totalBytes - maxBytes;
        const head = chunks[0];
        if (!head) break;

        if (head.byteLength <= overflow) {
          chunks.shift();
          totalBytes -= head.byteLength;
        } else {
          chunks[0] = Buffer.from(head.subarray(overflow));
          totalBytes -= overflow;
        }
      }
    },

    toString(): string {
      const combined = Buffer.concat(chunks, totalBytes);
      let start = 0;
      if (truncated) {
        // Skip any partial UTF-8 continuation bytes left at the truncation boundary.
        while (start < combined.byteLength && (combined[start]! & 0xc0) === 0x80) {
          start++;
        }
      }
      const text = combined.subarray(start).toString("utf8");
      if (!truncated) return text;
      return `[...output truncated to last ${maxBytes} bytes...]\n${text}`;
    },

    isTruncated(): boolean {
      return truncated;
    },
  };
}

/**
 * Resolve a relative path against baseDir and verify it does not escape baseDir.
 */
function resolveSafeChild(baseDir: string, relPath: string): string {
  if (path.isAbsolute(relPath)) {
    throw new Error(`Unsafe absolute path rejected: ${relPath}`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  const relative = path.relative(resolvedBase, resolvedTarget);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return resolvedTarget;
}

/**
 * Compute a deterministic SHA-256 hash over a directory tree (or specific relative paths).
 * Rejects symlinks to prevent symlink-based escape or substitution attacks.
 */
export function hashDirectory(dir: string, onlyRelPaths?: string[]): string {
  const hash = crypto.createHash("sha256");
  const root = path.resolve(dir);

  const collectAll = (currentDir: string, out: string[]): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(root, fullPath).split(path.sep).join("/");
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        hash.update(`S:${relPath}\0`);
        continue;
      }
      if (stat.isDirectory()) {
        out.push(relPath);
        hash.update(`D:${relPath}\0`);
        collectAll(fullPath, out);
      } else if (stat.isFile()) {
        out.push(relPath);
        const content = fs.readFileSync(fullPath);
        hash.update(`F:${relPath}:${content.byteLength}\0`);
        hash.update(content);
        hash.update("\0");
      }
    }
  };

  if (onlyRelPaths) {
    const sorted = [...onlyRelPaths].sort((a, b) => a.localeCompare(b));
    for (const relPath of sorted) {
      const fullPath = path.join(root, relPath);
      if (!fs.existsSync(fullPath)) {
        hash.update(`MISSING:${relPath}\0`);
        continue;
      }
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        hash.update(`SYMLINK:${relPath}\0`);
        continue;
      }
      if (stat.isDirectory()) {
        hash.update(`D:${relPath}\0`);
      } else if (stat.isFile()) {
        const content = fs.readFileSync(fullPath);
        hash.update(`F:${relPath}:${content.byteLength}\0`);
        hash.update(content);
        hash.update("\0");
      }
    }
  } else {
    if (!fs.existsSync(root)) {
      hash.update("MISSING_ROOT\0");
    } else {
      const entries: string[] = [];
      collectAll(root, entries);
    }
  }

  return hash.digest("hex");
}

/**
 * Copy a file or directory safely from src to dest, rejecting symlinks.
 */
function copyPathNoSymlinks(src: string, dest: string, readOnly: boolean, trackedHarness?: HarnessEntry[], harnessRoot?: string): void {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) {
    throw new Error(`Symbolic link rejected for isolated eval copy: ${src}`);
  }

  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    if (trackedHarness && harnessRoot) {
      const rel = path.relative(harnessRoot, dest).split(path.sep).join("/");
      if (rel) trackedHarness.push({ relPath: rel, isDir: true });
    }
    const entries = fs.readdirSync(src).sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      copyPathNoSymlinks(
        path.join(src, entry),
        path.join(dest, entry),
        readOnly,
        trackedHarness,
        harnessRoot,
      );
    }
    if (readOnly) {
      fs.chmodSync(dest, 0o555);
    }
  } else if (stat.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    if (trackedHarness && harnessRoot) {
      const rel = path.relative(harnessRoot, dest).split(path.sep).join("/");
      if (rel) trackedHarness.push({ relPath: rel, isDir: false });
    }
    if (readOnly) {
      // Preserve execute bit if original file was executable, remove all write bits.
      const origMode = stat.mode & 0o777;
      const roMode = (origMode & 0o111) !== 0 ? 0o555 : 0o444;
      fs.chmodSync(dest, roMode);
    }
  }
}

/**
 * Restore write/execute permissions recursively so temporary directories can be removed cleanly.
 */
function makeWritableRecursive(targetDir: string): void {
  if (!fs.existsSync(targetDir)) return;
  try {
    const stat = fs.lstatSync(targetDir);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      fs.chmodSync(targetDir, 0o700);
      for (const entry of fs.readdirSync(targetDir)) {
        makeWritableRecursive(path.join(targetDir, entry));
      }
    } else if (stat.isFile()) {
      fs.chmodSync(targetDir, 0o600);
    }
  } catch {
    // Best-effort permission restoration for cleanup.
  }
}

/**
 * Verify that copied read-only harness files were not altered, deleted, or replaced with symlinks.
 */
function hashHarnessSnapshot(evalDir: string, entries: HarnessEntry[]): string {
  const relPaths = entries.map((e) => e.relPath);
  const baseHash = hashDirectory(evalDir, relPaths);
  const hash = crypto.createHash("sha256");
  hash.update(baseHash);
  hash.update("\0");
  for (const entry of [...entries].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    const fullPath = path.join(evalDir, entry.relPath);
    if (!fs.existsSync(fullPath)) {
      hash.update(`GONE:${entry.relPath}\0`);
      continue;
    }
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink() || stat.isDirectory() !== entry.isDir) {
      hash.update(`TYPE_CHANGED:${entry.relPath}\0`);
      continue;
    }
    if (entry.isDir) {
      hash.update(`TREE:${entry.relPath}:${hashDirectory(fullPath)}\0`);
    }
  }
  return hash.digest("hex");
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

/**
 * Robustly parse a numeric score from evaluator output.
 * Priority:
 *  1. JSON object with numeric `score` field (whole stdout or last matching JSON line)
 *  2. Latest token by position among `SCORE=N` / `NANOCLIMB_SCORE=N` and `score: N` / `NANOCLIMB_SCORE: N` (case-insensitive)
 *  3. Final standalone numeric line
 */
export function parseScore(rawOutput: string): number | null {
  const trimmed = rawOutput.trim();
  if (trimmed.length === 0) return null;

  // 1a. Try parsing the entire output as JSON.
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && "score" in parsed) {
      const value = (parsed as { score: unknown }).score;
      if (typeof value === "number" && Number.isFinite(value)) {
        return normalizeZero(value);
      }
    }
  } catch {
    // Not a single JSON document; fall through to line scanning.
  }

  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);

  // 1b. Scan lines from bottom to top for JSON {"score": N}.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && line.startsWith("{") && line.endsWith("}")) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === "object" && "score" in parsed) {
          const value = (parsed as { score: unknown }).score;
          if (typeof value === "number" && Number.isFinite(value)) {
            return normalizeZero(value);
          }
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }
  }

  // 2. Match (NANOCLIMB_)SCORE=N and (nanoclimb_)score: N (case-insensitive) by last occurrence position in stdout.
  let bestMatchIndex = -1;
  let bestMatchValue: number | null = null;
  let bestMatchIsEquals = false;

  for (const match of trimmed.matchAll(/\b(?:NANOCLIMB_)?SCORE\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gi)) {
    const rawNum = match[1];
    const index = match.index;
    if (rawNum === undefined || index === undefined) continue;
    const value = Number(rawNum);
    if (!Number.isFinite(value)) continue;
    if (index > bestMatchIndex || (index === bestMatchIndex && !bestMatchIsEquals)) {
      bestMatchIndex = index;
      bestMatchValue = normalizeZero(value);
      bestMatchIsEquals = true;
    }
  }

  for (const match of trimmed.matchAll(/\b(?:nanoclimb_)?score\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gi)) {
    const rawNum = match[1];
    const index = match.index;
    if (rawNum === undefined || index === undefined) continue;
    const value = Number(rawNum);
    if (!Number.isFinite(value)) continue;
    if (index > bestMatchIndex) {
      bestMatchIndex = index;
      bestMatchValue = normalizeZero(value);
      bestMatchIsEquals = false;
    }
  }

  if (bestMatchValue !== null) {
    return normalizeZero(bestMatchValue);
  }

  // 3. Final standalone numeric line.
  const lastLine = lines[lines.length - 1];
  if (lastLine !== undefined && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(lastLine)) {
    const value = Number(lastLine);
    if (Number.isFinite(value)) return normalizeZero(value);
  }

  return null;
}

export interface ShellLaunchSpec {
  command: string;
  args: string[];
  detached: boolean;
  windowsVerbatimArguments?: boolean;
}

/**
 * Select a host-native shell without assuming POSIX tools on Windows.
 * On Windows, cmd.exe receives the command wrapped in one outer quote pair with
 * raw argv semantics so inner quotes and special characters survive intact;
 * this also supports commands beginning with a quoted executable path.
 */
export function getShellLaunchSpec(
  evalCommand: string,
  platform: NodeJS.Platform = process.platform,
): ShellLaunchSpec {
  if (platform === "win32") {
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", `"${evalCommand}"`],
      detached: false,
      windowsVerbatimArguments: true,
    };
  }
  return {
    command: "sh",
    args: ["-c", evalCommand],
    detached: true,
  };
}

/**
 * Resolve and create the base directory for isolated evaluations.
 * Honors TMPDIR when explicitly set, otherwise uses the cross-platform OS temp
 * directory (never a hard-coded "/tmp").
 */
export function resolveEvalTempBase(env: NodeJS.ProcessEnv = process.env): string {
  const configured = typeof env.TMPDIR === "string" ? env.TMPDIR.trim() : "";
  const base = path.resolve(configured.length > 0 ? configured : os.tmpdir());
  fs.mkdirSync(base, { recursive: true });
  return base;
}

interface TerminableChild {
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
}

function safeKillDirect(child: TerminableChild, signal: NodeJS.Signals): string | null {
  try {
    child.kill(signal);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return null;
    return err instanceof Error ? err.message : String(err);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface TaskkillResult {
  ok: boolean;
  detail?: string;
}

function runTaskkillAsync(executable: string, pid: number): Promise<TaskkillResult> {
  return new Promise((resolve) => {
    let finished = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let stderrText = "";
    const finish = (result: TaskkillResult): void => {
      if (finished) return;
      finished = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      resolve(result);
    };

    let killer;
    try {
      killer = spawn(executable, ["/PID", String(pid), "/T", "/F"], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      finish({ ok: false, detail: err instanceof Error ? err.message : String(err) });
      return;
    }

    killer.stderr?.on("data", (chunk: Buffer) => {
      stderrText = `${stderrText}${chunk.toString("utf8")}`.slice(-4096);
    });
    killer.on("error", (err: Error) => {
      finish({ ok: false, detail: err.message });
    });
    killer.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      const detail = `taskkill exited with code ${String(code)}${signal ? ` (signal ${signal})` : ""}${stderrText.trim() ? `: ${stderrText.trim()}` : ""}`;
      finish({ ok: false, detail });
    });
    timeoutHandle = setTimeout(() => {
      try {
        killer.kill("SIGKILL");
      } catch {
        // Best effort.
      }
      finish({ ok: false, detail: "taskkill did not complete within 20000ms" });
    }, 20000);
    timeoutHandle.unref?.();
  });
}

/**
 * Terminate a child and its descendants and do not resolve until termination
 * has been attempted to completion. POSIX uses a detached process group.
 * Windows waits for taskkill /T /F asynchronously, verifies the root PID is
 * gone, retries failures, and only then falls back to a direct kill.
 */
export async function terminateProcessTree(
  child: TerminableChild,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const pid = child.pid;
  if (platform !== "win32") {
    if (typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, signal);
        return null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") return null;
      }
    }
    return safeKillDirect(child, signal);
  }

  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) {
    return safeKillDirect(child, "SIGKILL");
  }

  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const bundledTaskkill = path.join(systemRoot, "System32", "taskkill.exe");
  let executable = fs.existsSync(bundledTaskkill) ? bundledTaskkill : "taskkill";
  let lastDetail = "unknown taskkill failure";

  const waitForExit = async (waitMs: number): Promise<boolean> => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await sleep(50);
    }
    return !isPidAlive(pid);
  };

  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await runTaskkillAsync(executable, pid);
    if (result.ok) {
      if (await waitForExit(3000)) return null;
      lastDetail = `taskkill reported success but PID ${pid} is still alive`;
    } else {
      lastDetail = result.detail ?? "taskkill failed";
      if (!isPidAlive(pid)) return null;
      if (attempt === 1 && executable !== "taskkill" && /ENOENT|not found|no such file/i.test(lastDetail)) {
        executable = "taskkill";
      }
    }
    if (attempt < 3) await sleep(100 * attempt);
  }

  const fallbackError = safeKillDirect(child, "SIGKILL");
  if (await waitForExit(1500)) return null;
  return `Windows process-tree termination failed for PID ${pid}: ${lastDetail}${fallbackError ? `; direct kill fallback: ${fallbackError}` : "; direct kill fallback could not kill the process"}`;
}

/**
 * Execute an objective evaluation command inside a fresh, isolated temporary directory.
 * Copies only declared artifactPaths and optional read-only evalHarnessDir, verifies
 * harness integrity via SHA-256 before/after execution, enforces a hard timeout,
 * parses a numeric score robustly, and always cleans up the temporary directory.
 */
export async function runIsolatedEval(params: IsolatedEvalParams): Promise<EvalResult> {
  const {
    evalCommand,
    workspaceDir,
    artifactPaths,
    env,
    evalHarnessDir,
  } = params;
  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxOutputBytes =
    typeof params.maxOutputBytes === "number" &&
    Number.isFinite(params.maxOutputBytes) &&
    params.maxOutputBytes > 0
      ? Math.floor(params.maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;

  let evalDir: string | null = null;
  const startedAt = Date.now();

  try {
    if (params.signal?.aborted) {
      return {
        score: Number.NaN,
        rawOutput: "",
        stderr: "",
        durationMs: Date.now() - startedAt,
        exitCode: -1,
        tampered: false,
        error: "Evaluation canceled.",
      };
    }

    const tmpBase = resolveEvalTempBase();
    evalDir = fs.mkdtempSync(path.join(tmpBase, "relay-swarm-eval-"));

    // 1. Copy only declared artifact paths from workspaceDir into isolated evalDir.
    for (const relPath of artifactPaths) {
      let srcPath: string;
      let destPath: string;
      try {
        srcPath = resolveSafeChild(workspaceDir, relPath);
        destPath = resolveSafeChild(evalDir, relPath);
      } catch (err) {
        return {
          score: Number.NaN,
          rawOutput: "",
          stderr: "",
          durationMs: Date.now() - startedAt,
          exitCode: -1,
          tampered: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      let srcStat: fs.Stats | null = null;
      try {
        srcStat = fs.lstatSync(srcPath);
      } catch {
        srcStat = null;
      }
      if (!srcStat) {
        return {
          score: Number.NaN,
          rawOutput: "",
          stderr: "",
          durationMs: Date.now() - startedAt,
          exitCode: -1,
          tampered: false,
          error: `Declared artifact path not found: ${relPath}`,
        };
      }
      if (srcStat.isSymbolicLink()) {
        return {
          score: Number.NaN,
          rawOutput: "",
          stderr: "",
          durationMs: Date.now() - startedAt,
          exitCode: -1,
          tampered: true,
          error: `Artifact path must not be a symlink: ${relPath}`,
        };
      }

      try {
        const realWorkspace = fs.realpathSync(workspaceDir);
        const realSrc = fs.realpathSync(srcPath);
        const relToWorkspace = path.relative(realWorkspace, realSrc);
        if (relToWorkspace.startsWith("..") || path.isAbsolute(relToWorkspace)) {
          throw new Error(`Artifact path escapes workspace via symlink: ${relPath}`);
        }
        copyPathNoSymlinks(srcPath, destPath, false);
      } catch (err) {
        return {
          score: Number.NaN,
          rawOutput: "",
          stderr: "",
          durationMs: Date.now() - startedAt,
          exitCode: -1,
          tampered: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // 2. If evalHarnessDir is provided, copy it read-only and capture pre-exec SHA-256.
    const harnessEntries: HarnessEntry[] = [];
    let harnessBeforeHash: string | null = null;
    if (evalHarnessDir) {
      const resolvedHarness = path.resolve(evalHarnessDir);
      let harnessStat: fs.Stats | null = null;
      try {
        harnessStat = fs.lstatSync(resolvedHarness);
      } catch {
        harnessStat = null;
      }
      if (!harnessStat || harnessStat.isSymbolicLink() || !harnessStat.isDirectory()) {
        return {
          score: Number.NaN,
          rawOutput: "",
          stderr: "",
          durationMs: Date.now() - startedAt,
          exitCode: -1,
          tampered: false,
          error: `Eval harness directory not found: ${evalHarnessDir}`,
        };
      }

      const entries = fs.readdirSync(resolvedHarness).sort((a, b) => a.localeCompare(b));
      for (const entry of entries) {
        copyPathNoSymlinks(
          path.join(resolvedHarness, entry),
          path.join(evalDir, entry),
          true,
          harnessEntries,
          evalDir,
        );
      }
      harnessBeforeHash = hashHarnessSnapshot(evalDir, harnessEntries);
    }

    // 3. Execute evalCommand in the isolated directory with a hard timeout.
    const execEnv = buildEvalEnv(process.env, env, params.isolateEnv === true);
    const shell = getShellLaunchSpec(evalCommand);
    const execResult = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number;
      timedOut: boolean;
      canceled: boolean;
    }>((resolve) => {
      const stdoutBuf = createTailBuffer(maxOutputBytes);
      const stderrBuf = createTailBuffer(maxOutputBytes);
      let timedOut = false;
      let canceled = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let abortListener: (() => void) | null = null;
      let terminationPromise: Promise<void> | null = null;

      const child = spawn(shell.command, shell.args, {
        cwd: evalDir!,
        env: execEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: shell.detached,
        windowsHide: true,
        ...(shell.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });

      const appendTerminationDiagnostic = (message: string | null): void => {
        if (message) {
          stderrBuf.append(Buffer.from(`\n[relay-swarm evaluator] ${message}\n`, "utf8"));
        }
      };

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const finalize = () => {
          if (killTimer && process.platform !== "win32" && typeof child.pid === "number") {
            try {
              process.kill(-child.pid, 0);
            } catch {
              clearTimeout(killTimer);
            }
          } else if (killTimer) {
            clearTimeout(killTimer);
          }
          if (abortListener && params.signal) {
            params.signal.removeEventListener("abort", abortListener);
          }
          resolve({
            stdout: stdoutBuf.toString(),
            stderr: stderrBuf.toString(),
            exitCode,
            timedOut,
            canceled,
          });
        };
        if (terminationPromise) {
          void terminationPromise.then(finalize, finalize);
        } else {
          finalize();
        }
      };

      const triggerTermination = (): Promise<void> => {
        if (terminationPromise) return terminationPromise;
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (process.platform === "win32") {
          // taskkill /T /F already force-kills the full tree; wait for it to complete before returning.
          terminationPromise = terminateProcessTree(child, "SIGKILL").then((diagnostic) => {
            appendTerminationDiagnostic(diagnostic);
          });
          return terminationPromise;
        }
        terminationPromise = terminateProcessTree(child, "SIGTERM").then((diagnostic) => {
          appendTerminationDiagnostic(diagnostic);
          killTimer = setTimeout(() => {
            void terminateProcessTree(child, "SIGKILL").then((killDiagnostic) => {
              appendTerminationDiagnostic(killDiagnostic);
            });
          }, KILL_GRACE_MS);
          killTimer.unref?.();
        });
        return terminationPromise;
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf.append(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBuf.append(chunk);
      });

      child.on("error", (err) => {
        stderrBuf.append(Buffer.from(`\n${err.message}`, "utf8"));
        finish(-1);
      });

      child.on("close", (code) => {
        finish(code ?? -1);
      });

      timer = setTimeout(() => {
        if (settled || canceled) return;
        timedOut = true;
        triggerTermination();
      }, timeoutMs);

      if (params.signal) {
        abortListener = () => {
          if (settled || canceled || timedOut) return;
          canceled = true;
          triggerTermination();
        };
        params.signal.addEventListener("abort", abortListener, { once: true });
        if (params.signal.aborted) abortListener();
      }
    });

    // 4. Verify harness integrity post-execution if evalHarnessDir was provided.
    let tampered = false;
    let error: string | undefined;

    if (evalHarnessDir && harnessBeforeHash !== null) {
      try {
        const harnessAfterHash = hashHarnessSnapshot(evalDir, harnessEntries);
        if (harnessAfterHash !== harnessBeforeHash) {
          tampered = true;
          error = "Eval harness integrity check failed: SHA-256 mismatch after execution.";
        }
      } catch (err) {
        tampered = true;
        error = `Eval harness integrity check failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (!error && execResult.canceled) {
      error = "Evaluation canceled.";
    }

    if (!error && execResult.timedOut) {
      error = `Evaluation timed out after ${timeoutMs}ms.`;
    }

    const effectiveExitCode =
      execResult.timedOut || execResult.canceled ? -1 : execResult.exitCode;
    let score: number;
    if (effectiveExitCode !== 0 || tampered) {
      score = Number.NaN;
      if (!error) {
        error = `Evaluation command exited with non-zero status ${effectiveExitCode}.`;
      }
    } else {
      const parsedScore = parseScore(execResult.stdout);
      score = parsedScore !== null ? parsedScore : Number.NaN;
      if (!error && parsedScore === null) {
        error = "Could not parse numeric score from evaluator output.";
      }
    }

    return {
      score,
      rawOutput: execResult.stdout,
      stderr: execResult.stderr,
      durationMs: Date.now() - startedAt,
      exitCode: effectiveExitCode,
      tampered,
      ...(error !== undefined ? { error } : {}),
    };
  } catch (err) {
    return {
      score: Number.NaN,
      rawOutput: "",
      stderr: "",
      durationMs: Date.now() - startedAt,
      exitCode: -1,
      tampered: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (evalDir) {
      try {
        makeWritableRecursive(evalDir);
        fs.rmSync(evalDir, { recursive: true, force: true });
      } catch {
        // Never let cleanup errors obscure evaluation results.
      }
    }
  }
}
