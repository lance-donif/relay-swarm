import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function hasNonEmptyEnv(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Codex 0.171 injects PLUGIN_DATA into plugin hooks, but legacy compatibility
 * .mcp.json launchers do not receive it automatically. When launched from
 * <CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>, derive the exact
 * legacy plugin data root (<CODEX_HOME>/plugins/data/<plugin>-<marketplace>)
 * so the MCP server and bundled Codex hooks share one data directory.
 */
export function deriveCodexPluginDataDir(pluginRoot) {
  const root = path.resolve(pluginRoot);
  const pluginDir = path.dirname(root);
  const marketplaceDir = path.dirname(pluginDir);
  const cacheDir = path.dirname(marketplaceDir);
  const pluginsDir = path.dirname(cacheDir);
  const codexHome = path.dirname(pluginsDir);
  if (
    path.basename(cacheDir).toLowerCase() !== 'cache' ||
    path.basename(pluginsDir).toLowerCase() !== 'plugins'
  ) {
    return null;
  }
  const pluginName = path.basename(pluginDir);
  const marketplaceName = path.basename(marketplaceDir);
  const versionName = path.basename(root);
  if (!pluginName || !marketplaceName || !versionName || !codexHome) return null;
  return path.join(codexHome, 'plugins', 'data', `${pluginName}-${marketplaceName}`);
}

function isDirectExecution() {
  try {
    const modulePath = fileURLToPath(import.meta.url);
    const bunMain = globalThis.Bun?.main;
    if (bunMain && (bunMain === import.meta.url || path.resolve(bunMain) === path.resolve(modulePath))) {
      return true;
    }
    if (!process.argv[1]) return false;
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(modulePath).toLowerCase();
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(scriptDir, '..');
  if (!hasNonEmptyEnv('RELAY_SWARM_DATA_DIR') && !hasNonEmptyEnv('PLUGIN_DATA')) {
    const derived = deriveCodexPluginDataDir(pluginRoot);
    if (derived) {
      fs.mkdirSync(derived, { recursive: true });
      process.env.PLUGIN_DATA = derived;
    }
  }
  const { startMcpServer } = await import('../src/mcp-server.ts');
  startMcpServer();
}
