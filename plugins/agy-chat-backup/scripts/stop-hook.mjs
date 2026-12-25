import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHookStatePath, isLockActive, loadConfig } from '../lib/config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function drainStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (data.length < 65536) data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
    setTimeout(() => resolve(data), 100);
  });
}

async function main() {
  await drainStdin();
  let cfg;
  try {
    cfg = loadConfig();
  } catch {
    return;
  }
  if (!cfg.autoHook || !cfg.remote) return;
  if (isLockActive()) return;

  const minMs = Math.max(1, Number(cfg.hookMinIntervalMin || 15)) * 60 * 1000;
  const hookStatePath = getHookStatePath();
  let lastTriggerMs = 0;
  try {
    if (fs.existsSync(hookStatePath)) {
      const s = JSON.parse(fs.readFileSync(hookStatePath, 'utf8'));
      lastTriggerMs = Number(s.lastTriggerMs || 0);
    }
  } catch {
    // ignore
  }
  if (Date.now() - lastTriggerMs < minMs) return;

  fs.mkdirSync(path.dirname(hookStatePath), { recursive: true });
  fs.writeFileSync(hookStatePath, JSON.stringify({ lastTriggerMs: Date.now() }), 'utf8');

  const cliPath = path.join(__dirname, 'cli.mjs');
  const child = spawn(process.execPath, [cliPath, 'backup', '--quiet', '--source', 'hook'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

main().catch(() => {
  // Hooks must always fail open with exit 0
});
