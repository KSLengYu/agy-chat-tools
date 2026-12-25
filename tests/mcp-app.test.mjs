import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createMcpClient(scriptPath, env) {
  const proc = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  const pending = new Map();
  let stderr = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (c) => { stderr += c; });

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  });

  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const notify = (method, params = {}) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const close = () => new Promise((resolve) => {
    proc.once('exit', () => {
      rl.close();
      resolve(stderr);
    });
    proc.stdin.end();
    setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, 2000).unref();
  });

  return { request, notify, close };
}

test('agy-chat-backup MCP App handshake, metadata, HTML resource, and app tools', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-bkp-'));
  const agyDir = path.join(root, 'agy');
  const remoteDir = path.join(root, 'remote');
  fs.mkdirSync(path.join(agyDir, 'conversations'), { recursive: true });
  const client = createMcpClient(
    path.join(ROOT, 'plugins/agy-chat-backup/scripts/mcp-server.mjs'),
    { AGY_DATA_DIR: agyDir, PLUGIN_DATA: '' },
  );
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.serverInfo.name, 'agy-chat-backup');
    assert.ok(init.capabilities.tools);
    assert.ok(init.capabilities.resources);
    client.notify('notifications/initialized');

    const toolsRes = await client.request('tools/list');
    const openTool = toolsRes.tools.find((t) => t.name === 'open_chat_backup');
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, 'ui://agy-chat-backup/app.html');
    const epTypes = openTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type).sort();
    assert.deepEqual(epTypes, ['aux_pane', 'global']);

    for (const t of toolsRes.tools) {
      if (t.name !== 'open_chat_backup') {
        assert.deepEqual(t._meta?.ui?.visibility, ['app']);
      }
    }

    const resRead = await client.request('resources/read', { uri: 'ui://agy-chat-backup/app.html' });
    const item = resRead.contents[0];
    assert.equal(item.mimeType, 'text/html;profile=mcp-app');
    assert.ok(item.text.length > 10000 && item.text.length < 10 * 1024 * 1024);
    assert.equal(/<script[^>]+src=/i.test(item.text), false);
    assert.equal(/<link[^>]+href=/i.test(item.text), false);

    // Update config & read dashboard state
    const upd = await client.request('tools/call', {
      name: 'backup_update_config',
      arguments: { remote: `local:${remoteDir}`, deviceName: 'TestMac', concurrency: 2 },
    });
    assert.equal(upd.structuredContent.ok, true);
    assert.equal(upd.structuredContent.config.remote, `local:${remoteDir}`);

    const openRes = await client.request('tools/call', { name: 'open_chat_backup', arguments: {} });
    assert.ok(openRes.content[0].text.includes('Chat Backup ready'));
    assert.equal(openRes.structuredContent.configured, true);
    assert.equal(openRes.structuredContent.version, '0.2.1');
    assert.ok(toolsRes.tools.find((t) => t.name === 'backup_check_update'));
    assert.ok(toolsRes.tools.find((t) => t.name === 'backup_clear_lock'));

    const jobStart = await client.request('tools/call', { name: 'backup_start_job', arguments: { dryRun: true } });
    assert.ok(jobStart.structuredContent.jobId);

    // Poll until dry-run finishes
    let status;
    for (let i = 0; i < 20; i++) {
      status = (await client.request('tools/call', { name: 'backup_job_status', arguments: { jobId: jobStart.structuredContent.jobId } })).structuredContent;
      if (!status.running) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status.running, false);
    assert.equal(status.error, null);
    assert.equal(status.result.dryRun, true);

    const stderr = await client.close();
    assert.equal(stderr.trim(), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('agy-chat-sync MCP App handshake, metadata, HTML resource, and app tools', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-sync-'));
  const agyDir = path.join(root, 'agy');
  const remoteDir = path.join(root, 'remote');
  fs.mkdirSync(path.join(agyDir, 'conversations'), { recursive: true });
  const client = createMcpClient(
    path.join(ROOT, 'plugins/agy-chat-sync/scripts/mcp-server.mjs'),
    { AGY_DATA_DIR: agyDir, PLUGIN_DATA: '' },
  );
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.serverInfo.name, 'agy-chat-sync');
    client.notify('notifications/initialized');

    const toolsRes = await client.request('tools/list');
    const openTool = toolsRes.tools.find((t) => t.name === 'open_chat_sync');
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, 'ui://agy-chat-sync/app.html');
    const epTypes = openTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type).sort();
    assert.deepEqual(epTypes, ['aux_pane', 'global']);

    for (const t of toolsRes.tools) {
      if (t.name !== 'open_chat_sync') {
        assert.deepEqual(t._meta?.ui?.visibility, ['app']);
      }
    }

    const resRead = await client.request('resources/read', { uri: 'ui://agy-chat-sync/app.html' });
    const item = resRead.contents[0];
    assert.equal(item.mimeType, 'text/html;profile=mcp-app');
    assert.ok(item.text.length > 10000 && item.text.length < 10 * 1024 * 1024);

    await client.request('tools/call', {
      name: 'sync_update_config',
      arguments: { remote: `local:${remoteDir}`, deviceName: 'TestSync', conflictPolicy: 'manual' },
    });

    const dash = (await client.request('tools/call', { name: 'sync_dashboard_state', arguments: {} })).structuredContent;
    assert.equal(dash.configured, true);
    assert.equal(dash.pendingJournals, 0);
    assert.equal(dash.version, '0.2.1');
    assert.equal(dash.config.conflictPolicy, 'manual');
    assert.equal(dash.pendingConflictCount, 0);
    assert.equal(dash.activeForkCount, 0);
    assert.equal(dash.busyStagedCount, 0);
    assert.ok(toolsRes.tools.find((t) => t.name === 'sync_check_update'));
    assert.ok(toolsRes.tools.find((t) => t.name === 'sync_clear_lock'));
    assert.ok(toolsRes.tools.find((t) => t.name === 'sync_compare_conflict'));
    assert.ok(toolsRes.tools.find((t) => t.name === 'sync_resolve_conflict'));

    // Simulate active external background hook lock -> UI attaches cleanly without throwing
    const lockPath = path.join(agyDir, 'plugin_data', 'agy-chat-sync', 'sync.lock');
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      token: 'ext-hook-test',
      source: 'hook',
      mode: 'sync',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    const dashBusy = (await client.request('tools/call', { name: 'sync_dashboard_state', arguments: {} })).structuredContent;
    assert.equal(dashBusy.activeJob?.running, true);
    assert.equal(dashBusy.activeJob?.external, true);
    assert.equal(dashBusy.activeJob?.source, 'hook');

    const attached = (await client.request('tools/call', { name: 'sync_start_job', arguments: { mode: 'sync', dryRun: false } })).structuredContent;
    assert.equal(attached.running, true);
    assert.equal(attached.attached, true);
    assert.equal(attached.external, true);
    assert.equal(attached.jobId, 'external');

    fs.unlinkSync(lockPath);
    const doneExt = (await client.request('tools/call', { name: 'sync_job_status', arguments: { jobId: 'external' } })).structuredContent;
    assert.equal(doneExt.running, false);

    const mapped = (await client.request('tools/call', {
      name: 'sync_manage_paths',
      arguments: { action: 'set', key: 'work', localPath: '/tmp/work' },
    })).structuredContent;
    assert.equal(mapped.pathMap.work, '/tmp/work');

    const conflicts = (await client.request('tools/call', { name: 'sync_list_conflicts', arguments: {} })).structuredContent;
    assert.equal(conflicts.count, 0);
    assert.deepEqual(conflicts.pendingConflicts, []);
    assert.deepEqual(conflicts.activeForks, []);
    assert.deepEqual(conflicts.busyStaged, []);
    assert.deepEqual(conflicts.history, []);

    const list = (await client.request('tools/call', { name: 'sync_list_conversations', arguments: {} })).structuredContent;
    assert.deepEqual(list.conversations, []);

    const stderr = await client.close();
    assert.equal(stderr.trim(), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
