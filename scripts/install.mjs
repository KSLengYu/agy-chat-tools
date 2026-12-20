#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function getPluginsConfigDir() {
  if (process.env.AGY_PLUGINS_DIR && process.env.AGY_PLUGINS_DIR.trim()) {
    return path.resolve(process.env.AGY_PLUGINS_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

function copyDirClean(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, entry.name);
    const dp = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirClean(sp, dp);
    else if (entry.isFile()) fs.copyFileSync(sp, dp);
  }
}

const args = new Set(process.argv.slice(2));
const backupOnly = args.has('--backup-only');
const syncOnly = args.has('--sync-only');
const uninstall = args.has('--uninstall');

const selected = backupOnly
  ? ['agy-chat-backup']
  : syncOnly
    ? ['agy-chat-sync']
    : ['agy-chat-backup', 'agy-chat-sync'];

const destRoot = getPluginsConfigDir();
fs.mkdirSync(destRoot, { recursive: true });

if (uninstall) {
  for (const name of selected) {
    const target = path.join(destRoot, name);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      console.log(`Removed ${target}`);
    } else {
      console.log(`Not installed: ${target}`);
    }
  }
  process.exit(0);
}

// Always ensure shared core copies are up to date before installing
const syncRes = spawnSync(process.execPath, [path.join(__dirname, 'sync-shared.mjs')], {
  stdio: 'inherit',
  windowsHide: true,
});
if (syncRes.status !== 0) {
  process.exit(syncRes.status || 1);
}

for (const name of selected) {
  const src = path.join(ROOT, 'plugins', name);
  const dst = path.join(destRoot, name);
  copyDirClean(src, dst);
  console.log(`Installed ${name} -> ${dst}`);
}

console.log('Done. Note: this installer never edits ~/.gemini/config/config.json.');
console.log('If Antigravity is already running, reload or restart it so newly added plugins appear in Plugins.');
