import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    document.documentElement.dataset.theme = ctx.theme;
    try { applyDocumentTheme(ctx.theme); } catch { /* ignore */ }
  }
  if (ctx.styles?.variables) {
    try { applyHostStyleVariables(ctx.styles.variables); } catch { /* ignore */ }
  }
}

export async function createMcpBridge({ name, version = '0.1.0', onInitialData }) {
  // Standalone preview fallback (used only for local visual checks outside iframe)
  if (window.parent === window && !window.__FORCE_MCP__) {
    if (window.__PREVIEW_THEME__ === 'dark' || window.__PREVIEW_THEME__ === 'light') {
      document.documentElement.dataset.theme = window.__PREVIEW_THEME__;
    }
    const callTool = async (toolName, args = {}) => {
      if (window.__PREVIEW_MOCK__) {
        return window.__PREVIEW_MOCK__(toolName, args);
      }
      const res = await fetch('/api/tool', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: toolName, arguments: args }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    if (window.__PREVIEW_DATA__) {
      onInitialData?.(window.__PREVIEW_DATA__);
    }
    return {
      isStandalone: true,
      callTool,
      openLink: (url) => {
        if (url) window.open(url, '_blank', 'noopener,noreferrer');
      },
      getCapabilities: () => ({ serverTools: {} }),
    };
  }

  const app = new App({ name, version }, {});
  let receivedInitial = false;

  app.ontoolinput = () => {};
  app.ontoolresult = (result) => {
    receivedInitial = true;
    const data = result?.structuredContent;
    if (data) onInitialData?.(data);
  };
  app.onhostcontextchanged = (ctx) => applyTheme(ctx);

  await app.connect();
  const ctx = app.getHostContext();
  applyTheme(ctx);

  const callTool = async (toolName, args = {}) => {
    const res = await app.callServerTool({ name: toolName, arguments: args });
    if (res?.isError) {
      const msg = res?.content?.[0]?.text || 'Tool call failed';
      throw new Error(msg);
    }
    if (res?.structuredContent !== undefined) return res.structuredContent;
    const text = res?.content?.[0]?.text;
    if (text) {
      try { return JSON.parse(text); } catch { return { text }; }
    }
    return {};
  };

  return {
    isStandalone: false,
    receivedInitial: () => receivedInitial,
    callTool,
    openLink: async (url) => {
      if (!url) return;
      try {
        if (typeof app.openLink === 'function') {
          await app.openLink({ url });
          return;
        }
      } catch {
        // fall back to window.open
      }
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    getCapabilities: () => app.getHostCapabilities() || {},
  };
}
