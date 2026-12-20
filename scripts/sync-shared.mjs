#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SHARED_DIR = path.join(ROOT, 'shared');
const TARGETS = [
  path.join(ROOT, 'plugins', 'agy-chat-backup', 'lib', 'core'),
  path.join(ROOT, 'plugins', 'agy-chat-sync', 'lib', 'core'),
];

const checkOnly = process.argv.includes('--check');

function listMjs(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort();
}

const sharedFiles = listMjs(SHARED_DIR);
let drift = 0;

for (const target of TARGETS) {
  if (checkOnly) {
    if (!fs.existsSync(target)) {
      console.error(`MISSING target dir: ${target}`);
      drift++;
      continue;
    }
    const targetFiles = listMjs(target);
    if (JSON.stringify(targetFiles) !== JSON.stringify(sharedFiles)) {
      console.error(`FILE LIST MISMATCH in ${target}: expected [${sharedFiles.join(', ')}], got [${targetFiles.join(', ')}]`);
      drift++;
      continue;
    }
    for (const file of sharedFiles) {
      const a = fs.readFileSync(path.join(SHARED_DIR, file));
      const b = fs.readFileSync(path.join(target, file));
      if (!a.equals(b)) {
        console.error(`CONTENT MISMATCH: ${path.join(target, file)}`);
        drift++;
      }
    }
  } else {
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    for (const file of sharedFiles) {
      fs.copyFileSync(path.join(SHARED_DIR, file), path.join(target, file));
    }
    console.log(`Synced ${sharedFiles.length} modules -> ${path.relative(ROOT, target)}`);
  }
}

if (checkOnly) {
  if (drift > 0) {
    console.error(`Shared sync check FAILED (${drift} issue(s)). Run: node scripts/sync-shared.mjs`);
    process.exit(1);
  }
  console.log(`Shared sync check OK (${sharedFiles.length} files identical across ${TARGETS.length} plugins).`);
}
