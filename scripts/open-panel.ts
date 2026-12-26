#!/usr/bin/env node
/**
 * Minimal CLI to write a standalone Relay Swarm dashboard HTML file or start
 * the live loopback HTTP + SSE dashboard server.
 */

import {
  readSnapshotFromDataDir,
  startDashboardServer,
  writeDashboardHtmlFile,
} from '../src/dashboard-server.ts';
import { buildSnapshotFromState } from '../src/dashboard-types.ts';

interface CliArgs {
  dataDir?: string;
  port?: number;
  out?: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {};
  const parsePort = (val: string): number => {
    if (!/^\d+$/.test(val)) throw new Error(`Invalid port: ${val}`);
    const parsed = Number(val);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      throw new Error(`Invalid port: ${val}`);
    }
    return parsed;
  };
  const nextVal = (flag: string, i: number): string => {
    const val = argv[i + 1];
    if (!val || val.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token) continue;
    if (token === '--data-dir') {
      args.dataDir = nextVal(token, i);
      i += 1;
    } else if (token.startsWith('--data-dir=')) {
      const val = token.slice('--data-dir='.length);
      if (!val) throw new Error('Missing value for --data-dir');
      args.dataDir = val;
    } else if (token === '--port') {
      args.port = parsePort(nextVal(token, i));
      i += 1;
    } else if (token.startsWith('--port=')) {
      const val = token.slice('--port='.length);
      if (!val) throw new Error('Missing value for --port');
      args.port = parsePort(val);
    } else if (token === '--out') {
      args.out = nextVal(token, i);
      i += 1;
    } else if (token.startsWith('--out=')) {
      const val = token.slice('--out='.length);
      if (!val) throw new Error('Missing value for --out');
      args.out = val;
    }
  }

  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.out) {
    const snapshot = args.dataDir
      ? readSnapshotFromDataDir(args.dataDir)
      : buildSnapshotFromState({ pool: null, logs: [], metrics: null });
    const writtenPath = writeDashboardHtmlFile(args.out, snapshot);
    process.stdout.write(`${writtenPath}\n`);
    return;
  }

  const handle = await startDashboardServer({
    dataDir: args.dataDir,
    port: args.port,
  });

  process.stdout.write(`${handle.url}\n`);

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.close().then(
      () => {
        process.exit(0);
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.exit(1);
      },
    );
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
});
