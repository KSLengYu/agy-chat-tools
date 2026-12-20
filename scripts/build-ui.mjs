#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CSS_PATH = path.join(ROOT, 'ui-src', 'apple-console.css');

const TARGETS = [
  {
    name: 'agy-chat-backup',
    title: 'Chat Backup',
    entry: path.join(ROOT, 'ui-src', 'backup-app.mjs'),
    outHtml: path.join(ROOT, 'plugins', 'agy-chat-backup', 'ui', 'app.html'),
  },
  {
    name: 'agy-chat-sync',
    title: 'Chat Sync',
    entry: path.join(ROOT, 'ui-src', 'sync-app.mjs'),
    outHtml: path.join(ROOT, 'plugins', 'agy-chat-sync', 'ui', 'app.html'),
  },
];

const css = fs.readFileSync(CSS_PATH, 'utf8');

function wrapHtml(title, styleText, scriptText) {
  // Prevent accidental </script> or </style> closing in bundled code
  const safeScript = scriptText.replace(/<\/script/gi, '<\\/script');
  const safeStyle = styleText.replace(/<\/style/gi, '<\\/style');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
${safeStyle}
</style>
</head>
<body>
<div id="app"></div>
<script>
${safeScript}
</script>
</body>
</html>
`;
}

async function main() {
  for (const t of TARGETS) {
    const result = await esbuild.build({
      entryPoints: [t.entry],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2020'],
      minify: true,
      write: false,
    });
    const js = result.outputFiles[0].text;
    const html = wrapHtml(t.title, css, js);
    const bytes = Buffer.byteLength(html, 'utf8');
    if (bytes > 10 * 1024 * 1024) {
      throw new Error(`${t.name} UI exceeds 10 MiB MCP App limit (${bytes} bytes)`);
    }
    if (/<script[^>]+src=/i.test(html) || /<link[^>]+href=/i.test(html)) {
      throw new Error(`${t.name} UI contains external script/link tag`);
    }
    fs.mkdirSync(path.dirname(t.outHtml), { recursive: true });
    fs.writeFileSync(t.outHtml, html, 'utf8');
    console.log(`Built ${path.relative(ROOT, t.outHtml)} (${(bytes / 1024).toFixed(1)} KB)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
