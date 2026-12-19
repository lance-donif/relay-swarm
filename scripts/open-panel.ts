#!/usr/bin/env bun
/**
 * Minimal CLI to write a standalone Relay Swarm dashboard HTML file or start
 * the live loopback HTTP + SSE dashboard server.
 */

import {
  readSnapshotFromDataDir,
  startDashboardServer,
  writeDashboardHtmlFile,
} from '../src/dashboard-server.ts';
import { createDemoSnapshot } from '../src/dashboard-types.ts';

interface CliArgs {
  dataDir?: string;
  port?: number;
  out?: string;
  demo: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { demo: false };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--demo') {
      args.demo = true;
    } else if (token === '--data-dir') {
      const val = argv[i + 1];
      if (!val) throw new Error('Missing value for --data-dir');
      args.dataDir = val;
      i += 1;
    } else if (token === '--port') {
      const val = argv[i + 1];
      if (!val) throw new Error('Missing value for --port');
      const parsed = Number.parseInt(val, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${val}`);
      }
      args.port = parsed;
      i += 1;
    } else if (token === '--out') {
      const val = argv[i + 1];
      if (!val) throw new Error('Missing value for --out');
      args.out = val;
      i += 1;
    }
  }

  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.out) {
    const snapshot = args.dataDir
      ? readSnapshotFromDataDir(args.dataDir, {
          useDemoIfEmpty: args.demo,
        })
      : createDemoSnapshot();
    const writtenPath = writeDashboardHtmlFile(args.out, snapshot);
    process.stdout.write(`${writtenPath}\n`);
    return;
  }

  const handle = await startDashboardServer({
    dataDir: args.dataDir,
    port: args.port,
    useDemoIfEmpty: args.demo || !args.dataDir,
  });

  process.stdout.write(`${handle.url}\n`);

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.close().then(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
});
