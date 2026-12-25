import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkForUpdates,
  compareSemver,
  getUpdateCachePath,
  readCachedUpdateInfo,
} from '../shared/update-checker.mjs';

function makeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test('compareSemver handles major/minor/patch, v-prefix, and prereleases', () => {
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0);
  assert.equal(compareSemver('v0.2.1', '0.2.0'), 1);
  assert.equal(compareSemver('0.2.0', 'v0.2.1'), -1);
  assert.equal(compareSemver('0.10.0', '0.2.9'), 1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemver('0.3.0-beta.1', '0.3.0'), -1);
  assert.equal(compareSemver('0.3.0', '0.3.0-beta.1'), 1);
  assert.equal(compareSemver('0.3.0-beta.2', '0.3.0-beta.10'), -1);
  assert.equal(compareSemver('0.2.1+build.42', '0.2.1'), 0);
});

test('checkForUpdates uses GitHub Releases API, caches result, and respects force flag', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upd-rel-'));
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPd = process.env.PLUGIN_DATA;
  try {
    process.env.AGY_DATA_DIR = root;
    delete process.env.PLUGIN_DATA;

    let calls = 0;
    const fakeFetch = async (url) => {
      calls++;
      assert.ok(url.includes('/releases/latest'));
      return makeResponse(200, {
        tag_name: 'v0.3.0',
        name: 'Release 0.3.0',
        html_url: 'https://github.com/KSLengYu/agy-chat-tools/releases/tag/v0.3.0',
        body: 'Streaming tar.gz and loop fix.',
        published_at: '2026-12-22T00:00:00Z',
      });
    };

    const res1 = await checkForUpdates({
      pluginName: 'agy-chat-sync',
      currentVersion: '0.2.1',
      fetchImpl: fakeFetch,
    });
    assert.equal(calls, 1);
    assert.equal(res1.ok, true);
    assert.equal(res1.source, 'github-release');
    assert.equal(res1.latestVersion, '0.3.0');
    assert.equal(res1.hasUpdate, true);
    assert.equal(res1.fromCache, false);
    assert.equal(fs.existsSync(getUpdateCachePath('agy-chat-sync')), true);

    // Second call hits cache
    const res2 = await checkForUpdates({
      pluginName: 'agy-chat-sync',
      currentVersion: '0.2.1',
      fetchImpl: fakeFetch,
    });
    assert.equal(calls, 1);
    assert.equal(res2.fromCache, true);
    assert.equal(res2.hasUpdate, true);

    // Force bypasses cache
    const res3 = await checkForUpdates({
      pluginName: 'agy-chat-sync',
      currentVersion: '0.2.1',
      force: true,
      fetchImpl: fakeFetch,
    });
    assert.equal(calls, 2);
    assert.equal(res3.fromCache, false);

    // Recompute hasUpdate once installed version catches up
    const caughtUp = readCachedUpdateInfo('agy-chat-sync', '0.3.0');
    assert.equal(caughtUp.hasUpdate, false);
    assert.equal(caughtUp.currentVersion, '0.3.0');
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPd === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPd;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkForUpdates falls back to raw main plugin.json on 404/403 and degrades gracefully offline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upd-fb-'));
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPd = process.env.PLUGIN_DATA;
  try {
    process.env.AGY_DATA_DIR = root;
    delete process.env.PLUGIN_DATA;

    const fallbackFetch = (status) => async (url) => {
      if (url.includes('/releases/latest')) return makeResponse(status, { message: 'none' });
      if (url.includes('raw.githubusercontent.com')) {
        return makeResponse(200, { name: 'agy-chat-backup', version: '0.2.5' });
      }
      throw new Error(`unexpected URL: ${url}`);
    };

    const res404 = await checkForUpdates({
      pluginName: 'agy-chat-backup',
      currentVersion: '0.2.1',
      force: true,
      fetchImpl: fallbackFetch(404),
    });
    assert.equal(res404.ok, true);
    assert.equal(res404.source, 'github-main');
    assert.equal(res404.latestVersion, '0.2.5');
    assert.equal(res404.hasUpdate, true);

    const res403 = await checkForUpdates({
      pluginName: 'agy-chat-backup',
      currentVersion: '0.2.5',
      force: true,
      fetchImpl: fallbackFetch(403),
    });
    assert.equal(res403.ok, true);
    assert.equal(res403.source, 'github-main');
    assert.equal(res403.hasUpdate, false);

    // Offline failure does not throw and preserves existing valid cache
    const resOffline = await checkForUpdates({
      pluginName: 'agy-chat-backup',
      currentVersion: '0.2.5',
      force: true,
      fetchImpl: async () => { throw new Error('network down'); },
    });
    assert.equal(resOffline.ok, false);
    assert.equal(resOffline.hasUpdate, false);
    assert.ok(resOffline.error.includes('network down'));

    const preserved = readCachedUpdateInfo('agy-chat-backup', '0.2.5');
    assert.equal(preserved.ok, true);
    assert.equal(preserved.latestVersion, '0.2.5');
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPd === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPd;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
