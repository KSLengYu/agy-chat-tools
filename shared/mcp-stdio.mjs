import fs from 'node:fs';
import readline from 'node:readline';

const MCP_APP_MIME = 'text/html;profile=mcp-app';

function sendMessage(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const error = data !== undefined ? { code, message, data } : { code, message };
  sendMessage({ jsonrpc: '2.0', id, error });
}

/**
 * Minimal zero-dependency MCP stdio JSON-RPC 2.0 server supporting tools & ui:// MCP App resources.
 * All diagnostic logs go strictly to stderr so stdout carries only valid JSON-RPC lines.
 */
export function createMcpStdioServer({
  name,
  version = '0.1.0',
  tools = [],
  resources = [],
}) {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const resourceMap = new Map(resources.map((r) => [r.uri, r]));

  async function handleRequest(msg) {
    if (!msg || msg.jsonrpc !== '2.0') return;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'initialize') {
      if (isNotification) return;
      sendResult(id, {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: { name, version },
      });
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      if (isNotification) return;
      sendResult(id, {
        tools: tools.map((t) => ({
          name: t.name,
          title: t.title || t.name,
          description: t.description || '',
          inputSchema: t.inputSchema || { type: 'object', properties: {}, additionalProperties: true },
          ...(t._meta ? { _meta: t._meta } : {}),
        })),
      });
      return;
    }

    if (method === 'tools/call') {
      if (isNotification) return;
      const toolName = params?.name;
      const tool = toolMap.get(toolName);
      if (!tool) {
        sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      try {
        const res = await tool.handler(params?.arguments || {});
        if (res && Array.isArray(res.content)) {
          sendResult(id, {
            content: res.content,
            ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
            ...(res.isError ? { isError: true } : {}),
          });
        } else {
          const text = typeof res === 'string' ? res : JSON.stringify(res, null, 2);
          sendResult(id, {
            content: [{ type: 'text', text }],
            ...(res && typeof res === 'object' ? { structuredContent: res } : {}),
          });
        }
      } catch (err) {
        sendResult(id, {
          content: [{ type: 'text', text: String(err?.message || err) }],
          isError: true,
        });
      }
      return;
    }

    if (method === 'resources/list') {
      if (isNotification) return;
      sendResult(id, {
        resources: resources.map((r) => ({
          uri: r.uri,
          name: r.name || r.uri,
          description: r.description || '',
          mimeType: r.mimeType || MCP_APP_MIME,
          ...(r._meta ? { _meta: r._meta } : {}),
        })),
      });
      return;
    }

    if (method === 'resources/read') {
      if (isNotification) return;
      const uri = params?.uri;
      const resource = resourceMap.get(uri);
      if (!resource) {
        sendError(id, -32602, `Unknown resource: ${uri}`);
        return;
      }
      try {
        const text = await resource.read();
        sendResult(id, {
          contents: [
            {
              uri: resource.uri,
              mimeType: resource.mimeType || MCP_APP_MIME,
              text,
              ...(resource._meta ? { _meta: resource._meta } : {}),
            },
          ],
        });
      } catch (err) {
        sendError(id, -32603, `Failed to read resource ${uri}: ${err?.message || err}`);
      }
      return;
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  }

  return {
    start() {
      const rl = readline.createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
      });

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch (err) {
          process.stderr.write(`[${name}] Invalid JSON on stdin: ${err.message}\n`);
          sendError(null, -32700, 'Parse error');
          return;
        }
        handleRequest(msg).catch((err) => {
          process.stderr.write(`[${name}] Unhandled error: ${err?.stack || err}\n`);
        });
      });

      rl.on('close', () => {
        process.exit(0);
      });
    },
  };
}

export function loadAppHtmlWithEnvFallback(envVar, bundledPath) {
  const override = envVar && process.env[envVar] ? process.env[envVar].trim() : '';
  const target = override && fs.existsSync(override) ? override : bundledPath;
  return fs.readFileSync(target, 'utf8');
}
