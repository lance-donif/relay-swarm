import * as fs from "node:fs";
import * as path from "node:path";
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
  env?: Record<string, string>;
  evalHarnessDir?: string;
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
        chunks = [Buffer.from(chunk.subarray(chunk.byteLength - maxBytes))];
        totalBytes = maxBytes;
        truncated = true;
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
  // Also guard against unexpected new files injected into harness directories?
  // Note: the eval runner itself may create outputs in evalDir root, so we check
  // the exact manifest of harness files and directories.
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
    }
  }
  return hash.digest("hex");
}

/**
 * Robustly parse a numeric score from evaluator output.
 * Priority:
 *  1. JSON object with numeric `score` field (whole stdout or last matching JSON line)
 *  2. Last `SCORE=N` token
 *  3. Last `score: N` token (case-insensitive)
 *  4. Final standalone numeric line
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
        return value;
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
            return value;
          }
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }
  }

  // 2 & 3. Match SCORE=N and score: N (case-insensitive) by last occurrence position in stdout.
  let bestMatchIndex = -1;
  let bestMatchValue: number | null = null;
  let bestMatchIsEquals = false;

  for (const match of trimmed.matchAll(/\bSCORE\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g)) {
    const rawNum = match[1];
    const index = match.index;
    if (rawNum === undefined || index === undefined) continue;
    const value = Number(rawNum);
    if (!Number.isFinite(value)) continue;
    if (index > bestMatchIndex || (index === bestMatchIndex && !bestMatchIsEquals)) {
      bestMatchIndex = index;
      bestMatchValue = value;
      bestMatchIsEquals = true;
    }
  }

  for (const match of trimmed.matchAll(/\bscore\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gi)) {
    const rawNum = match[1];
    const index = match.index;
    if (rawNum === undefined || index === undefined) continue;
    const value = Number(rawNum);
    if (!Number.isFinite(value)) continue;
    if (index > bestMatchIndex) {
      bestMatchIndex = index;
      bestMatchValue = value;
      bestMatchIsEquals = false;
    }
  }

  if (bestMatchValue !== null) {
    return bestMatchValue;
  }

  // 4. Final standalone numeric line.
  const lastLine = lines[lines.length - 1];
  if (lastLine !== undefined && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(lastLine)) {
    const value = Number(lastLine);
    if (Number.isFinite(value)) return value;
  }

  return null;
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

  const tmpBase = process.env.TMPDIR || "/tmp";
  let evalDir: string | null = null;
  const startedAt = Date.now();

  try {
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

      if (!fs.existsSync(srcPath)) {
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

      try {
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
      if (!fs.existsSync(resolvedHarness) || !fs.statSync(resolvedHarness).isDirectory()) {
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

    // Record SHA-256 of the entire isolated eval directory prior to execution.
    const preEvalDirHash = hashDirectory(evalDir);
    void preEvalDirHash;

    // 3. Execute evalCommand in the isolated directory with a hard timeout.
    const execEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    const execResult = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number;
      timedOut: boolean;
    }>((resolve) => {
      const stdoutBuf = createTailBuffer(maxOutputBytes);
      const stderrBuf = createTailBuffer(maxOutputBytes);
      let timedOut = false;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const isPosix = process.platform !== "win32";
      const child = spawn("sh", ["-c", evalCommand], {
        cwd: evalDir!,
        env: execEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: isPosix,
      });

      const killProcessTree = (signal: NodeJS.Signals): void => {
        if (child.pid !== undefined && isPosix) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === "ESRCH") return;
          }
        }
        try {
          child.kill(signal);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ESRCH") return;
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree("SIGTERM");
        child.stdout?.destroy();
        child.stderr?.destroy();
        killTimer = setTimeout(() => {
          killProcessTree("SIGKILL");
        }, KILL_GRACE_MS);
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf.append(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBuf.append(chunk);
      });

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve({
          stdout: stdoutBuf.toString(),
          stderr: stderrBuf.toString(),
          exitCode,
          timedOut,
        });
      };

      child.on("error", (err) => {
        stderrBuf.append(Buffer.from(`\n${err.message}`, "utf8"));
        finish(-1);
      });

      child.on("close", (code) => {
        finish(code ?? -1);
      });
    });

    // 4. Verify harness integrity post-execution if evalHarnessDir was provided.
    let tampered = false;
    let error: string | undefined;

    if (evalHarnessDir && harnessBeforeHash !== null) {
      const harnessAfterHash = hashHarnessSnapshot(evalDir, harnessEntries);
      if (harnessAfterHash !== harnessBeforeHash) {
        tampered = true;
        error = "Eval harness integrity check failed: SHA-256 mismatch after execution.";
      }
    }

    if (!error && execResult.timedOut) {
      error = `Evaluation timed out after ${timeoutMs}ms.`;
    }

    let score: number;
    if (execResult.exitCode !== 0) {
      score = Number.NaN;
      if (!error) {
        error = `Evaluation command exited with non-zero status ${execResult.exitCode}.`;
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
      exitCode: execResult.exitCode,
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
