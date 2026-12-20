import { isWalRecentlyModified } from './core/sqlite-backup.mjs';

/**
 * Checks whether a conversation is currently running via local Antigravity ConversationService API
 * (only when ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are present in env).
 */
export async function queryConversationRunState(cid, timeoutMs = 1500) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !token) return { available: false, runState: null };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
      body: JSON.stringify({ conversationId: cid }),
      signal: controller.signal,
    });
    if (!res.ok) return { available: true, runState: null };
    const data = await res.json();
    const runState = data?.conversation?.state?.runState || data?.state?.runState || null;
    return { available: true, runState };
  } catch {
    return { available: false, runState: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function isConversationBusyLocally(cid, dbPath, walQuietSec = 15) {
  const apiState = await queryConversationRunState(cid);
  if (apiState.runState === 'RUN_STATE_RUNNING' || apiState.runState === 'RUN_STATE_CANCELLING') {
    return { busy: true, reason: `api:${apiState.runState}` };
  }
  if (isWalRecentlyModified(dbPath, Math.max(0, walQuietSec) * 1000)) {
    return { busy: true, reason: 'wal-recently-modified' };
  }
  return { busy: false, reason: null };
}

export function readRemoteLease(transport, cid, nowMs = Date.now()) {
  try {
    const lease = transport.readJson(`leases/${cid}.json`);
    if (!lease || !lease.updatedAt) return null;
    const ttlMs = Math.max(10, Number(lease.ttlSec || 120)) * 1000;
    const ageMs = nowMs - Date.parse(lease.updatedAt);
    return { ...lease, active: Number.isFinite(ageMs) && ageMs >= 0 && ageMs < ttlMs, ageMs };
  } catch {
    return null;
  }
}

export function writeRemoteLease(transport, cid, { deviceId, deviceName, ttlSec = 120 }) {
  try {
    transport.writeJsonAtomic(`leases/${cid}.json`, {
      conversationId: cid,
      deviceId,
      deviceName,
      ttlSec,
      updatedAt: new Date().toISOString(),
    });
  } catch {
    // Soft lease is best-effort
  }
}

export function clearRemoteLease(transport, cid, deviceId) {
  try {
    const current = transport.readJson(`leases/${cid}.json`);
    if (!current || current.deviceId === deviceId) {
      transport.deleteFile(`leases/${cid}.json`);
    }
  } catch {
    // ignore
  }
}
