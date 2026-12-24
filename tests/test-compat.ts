import assert from 'node:assert/strict';
import { spawnSync as cpSpawnSync, type SpawnSyncOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  afterEach as nodeAfterEach,
  beforeEach as nodeBeforeEach,
  describe as nodeDescribe,
  test as nodeTest,
} from 'node:test';

export const describe = nodeDescribe;
export const afterEach = nodeAfterEach;
export const beforeEach = nodeBeforeEach;

type TestFn = () => void | Promise<void>;

export function test(name: string, fn: TestFn, timeoutMs?: number): void {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    void nodeTest(name, { timeout: timeoutMs }, fn);
  } else {
    void nodeTest(name, fn);
  }
}

export function which(command: string): string | null {
  if (!command) return null;
  if (command.includes('/') || command.includes('\\')) {
    return fs.existsSync(command) ? path.resolve(command) : null;
  }
  const rawPath = process.env.PATH ?? process.env.Path ?? '';
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of rawPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (process.platform !== 'win32') {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Keep searching PATH.
      }
    }
  }
  return null;
}

export interface CompatSpawnSyncResult {
  success: boolean;
  exitCode: number | null;
  exitedDueToTimeout: boolean;
  stdout: Buffer;
  stderr: Buffer;
  error?: Error;
}

export function runSync(
  argv: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: Buffer | string | 'ignore' | 'pipe';
    stdout?: 'pipe' | 'ignore' | 'inherit';
    stderr?: 'pipe' | 'ignore' | 'inherit';
    timeout?: number;
  } = {},
): CompatSpawnSyncResult {
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error('runSync requires a non-empty argv');
  const input =
    typeof options.stdin === 'string' && (options.stdin === 'ignore' || options.stdin === 'pipe')
      ? undefined
      : options.stdin;
  const opts: SpawnSyncOptions = {
    cwd: options.cwd,
    env: options.env,
    input,
    timeout: options.timeout,
    windowsHide: true,
  };
  const res = cpSpawnSync(cmd, args, opts);
  const exitedDueToTimeout = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  return {
    success: res.status === 0 && !res.error,
    exitCode: res.status,
    exitedDueToTimeout,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ''),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr : Buffer.from(res.stderr ?? ''),
    ...(res.error ? { error: res.error } : {}),
  };
}

function isObjectLike(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function matchesSubset(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((item, i) => matchesSubset(actual[i], item));
  }
  if (isObjectLike(expected)) {
    if (!isObjectLike(actual)) return false;
    return Object.entries(expected).every(([k, v]) => k in actual && matchesSubset(actual[k], v));
  }
  return false;
}

function matchesError(err: unknown, matcher?: string | RegExp | (new (...args: never[]) => Error)): boolean {
  if (matcher === undefined) return true;
  const msg = err instanceof Error ? err.message : String(err);
  if (typeof matcher === 'string') return msg.includes(matcher);
  if (matcher instanceof RegExp) return matcher.test(msg);
  return err instanceof matcher;
}

function withMsg(base: string, custom?: string): string {
  return custom ? `${custom}: ${base}` : base;
}

function makeMatchers(actual: unknown, negated: boolean, customMessage?: string) {
  const check = (pass: boolean, failMsg: string): void => {
    if (negated ? pass : !pass) {
      assert.fail(withMsg(failMsg, customMessage));
    }
  };

  return {
    toBe(expected: unknown): void {
      if (negated) {
        if (customMessage !== undefined) assert.notStrictEqual(actual, expected, customMessage);
        else assert.notStrictEqual(actual, expected);
      } else {
        if (customMessage !== undefined) assert.strictEqual(actual, expected, customMessage);
        else assert.strictEqual(actual, expected);
      }
    },
    toEqual(expected: unknown): void {
      if (expected instanceof ArrayContainingMatcher) {
        const ok = Array.isArray(actual) && expected.items.every((item) => actual.includes(item));
        check(ok, `Expected ${JSON.stringify(actual)} ${negated ? 'not ' : ''}to contain all of ${JSON.stringify(expected.items)}`);
        return;
      }
      const normActual = Array.isArray(actual) ? Array.from(actual) : actual;
      const normExpected = Array.isArray(expected) ? Array.from(expected) : expected;
      if (negated) {
        if (customMessage !== undefined) assert.notDeepStrictEqual(normActual, normExpected, customMessage);
        else assert.notDeepStrictEqual(normActual, normExpected);
      } else {
        if (customMessage !== undefined) assert.deepStrictEqual(normActual, normExpected, customMessage);
        else assert.deepStrictEqual(normActual, normExpected);
      }
    },
    toMatchObject(expected: Record<string, unknown>): void {
      check(
        matchesSubset(actual, expected),
        `Expected ${JSON.stringify(actual)} ${negated ? 'not ' : ''}to match object ${JSON.stringify(expected)}`,
      );
    },
    toContain(expected: unknown): void {
      let contains = false;
      if (typeof actual === 'string') {
        contains = actual.includes(String(expected));
      } else if (Array.isArray(actual)) {
        contains = actual.includes(expected);
      } else if (actual instanceof Set) {
        contains = actual.has(expected);
      }
      check(contains, `Expected ${JSON.stringify(actual)} ${negated ? 'not ' : ''}to contain ${JSON.stringify(expected)}`);
    },
    toMatch(pattern: RegExp | string): void {
      const str = String(actual);
      const ok = typeof pattern === 'string' ? str.includes(pattern) : pattern.test(str);
      check(ok, `Expected ${JSON.stringify(str)} ${negated ? 'not ' : ''}to match ${String(pattern)}`);
    },
    toHaveLength(expected: number): void {
      const len = (actual as { length?: number } | null | undefined)?.length;
      check(len === expected, `Expected length ${String(len)} ${negated ? 'not ' : ''}to be ${expected}`);
    },
    toHaveProperty(keyPath: string, value?: unknown): void {
      const parts = keyPath.split('.');
      let cur: unknown = actual;
      let exists = true;
      for (const part of parts) {
        if (isObjectLike(cur) && part in cur) {
          cur = cur[part];
        } else {
          exists = false;
          break;
        }
      }
      const ok = exists && (arguments.length < 2 || Object.is(cur, value));
      check(ok, `Expected object ${negated ? 'not ' : ''}to have property "${keyPath}"`);
    },
    toBeDefined(): void {
      check(actual !== undefined, `Expected value ${negated ? 'not ' : ''}to be defined`);
    },
    toBeUndefined(): void {
      check(actual === undefined, `Expected ${JSON.stringify(actual)} ${negated ? 'not ' : ''}to be undefined`);
    },
    toBeNull(): void {
      check(actual === null, `Expected ${JSON.stringify(actual)} ${negated ? 'not ' : ''}to be null`);
    },
    toBeTruthy(): void {
      check(Boolean(actual), `Expected ${JSON.stringify(actual)} ${negated ? 'not ' : ''}to be truthy`);
    },
    toBeGreaterThan(expected: number): void {
      check(typeof actual === 'number' && actual > expected, `Expected ${String(actual)} > ${expected}`);
    },
    toBeGreaterThanOrEqual(expected: number): void {
      check(typeof actual === 'number' && actual >= expected, `Expected ${String(actual)} >= ${expected}`);
    },
    toBeLessThan(expected: number): void {
      check(typeof actual === 'number' && actual < expected, `Expected ${String(actual)} < ${expected}`);
    },
    toBeLessThanOrEqual(expected: number): void {
      check(typeof actual === 'number' && actual <= expected, `Expected ${String(actual)} <= ${expected}`);
    },
    toBeCloseTo(expected: number, numDigits = 2): void {
      const precision = Math.pow(10, -numDigits) / 2;
      const ok = typeof actual === 'number' && Math.abs(actual - expected) < precision;
      check(ok, `Expected ${String(actual)} to be close to ${expected} (precision ${precision})`);
    },
    toThrow(matcher?: string | RegExp | (new (...args: never[]) => Error)): void {
      let threw = false;
      let caught: unknown;
      try {
        (actual as () => unknown)();
      } catch (err) {
        threw = true;
        caught = err;
      }
      const ok = threw && matchesError(caught, matcher);
      check(
        ok,
        threw
          ? `Thrown error did not match ${String(matcher)}: ${caught instanceof Error ? caught.message : String(caught)}`
          : 'Expected function to throw',
      );
    },
  };
}

class ArrayContainingMatcher {
  readonly items: readonly unknown[];
  constructor(items: readonly unknown[]) {
    this.items = items;
  }
}

export function expect<T = unknown>(actual: T, customMessage?: string) {
  return {
    ...makeMatchers(actual, false, customMessage),
    not: makeMatchers(actual, true, customMessage),
    rejects: {
      async toThrow(matcher?: string | RegExp | (new (...args: never[]) => Error)): Promise<void> {
        let threw = false;
        let caught: unknown;
        try {
          await (actual as Promise<unknown>);
        } catch (err) {
          threw = true;
          caught = err;
        }
        if (!threw) {
          assert.fail(withMsg('Expected promise to reject', customMessage));
        }
        if (!matchesError(caught, matcher)) {
          assert.fail(
            withMsg(
              `Rejected error did not match ${String(matcher)}: ${caught instanceof Error ? caught.message : String(caught)}`,
              customMessage,
            ),
          );
        }
      },
    },
  };
}

expect.arrayContaining = (items: readonly unknown[]): unknown => new ArrayContainingMatcher(items);
