import os from 'node:os';
import path from 'node:path';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function getAgyDataDir() {
  if (process.env.AGY_DATA_DIR && process.env.AGY_DATA_DIR.trim()) {
    return path.resolve(process.env.AGY_DATA_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function getPluginsConfigDir() {
  if (process.env.AGY_PLUGINS_DIR && process.env.AGY_PLUGINS_DIR.trim()) {
    return path.resolve(process.env.AGY_PLUGINS_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

export function getPluginDataDir(pluginName) {
  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    const candidate = path.resolve(process.env.PLUGIN_DATA.trim());
    // Guard against inherited PLUGIN_DATA pointing to a different plugin (e.g. agy-fast)
    if (path.basename(candidate) === pluginName) {
      return candidate;
    }
  }
  return path.join(getAgyDataDir(), 'plugin_data', pluginName);
}

export function getAgyPaths(agyDataDir = getAgyDataDir()) {
  const root = path.resolve(agyDataDir);
  return {
    root,
    conversationsDir: path.join(root, 'conversations'),
    brainDir: path.join(root, 'brain'),
    annotationsDir: path.join(root, 'annotations'),
    chapterTitlesDir: path.join(root, 'chapter_titles'),
    summariesDb: path.join(root, 'conversation_summaries.db'),
    hubSummariesPb: path.join(root, 'agyhub_summaries_proto.pb'),
    conversationDb: (cid) => path.join(root, 'conversations', `${cid}.db`),
    conversationBrainDir: (cid) => path.join(root, 'brain', cid),
    annotationPbtxt: (cid) => path.join(root, 'annotations', `${cid}.pbtxt`),
    chapterTitlePb: (cid) => path.join(root, 'chapter_titles', `${cid}.pb`),
  };
}

export function toPosixPath(p) {
  return String(p).replace(/\\/g, '/');
}

export function getPlatformKind(platform = process.platform) {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}
