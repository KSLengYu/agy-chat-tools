import { icon } from './icons.mjs';
import { createMcpBridge } from './mcp-bridge.mjs';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso) {
  if (!iso) return '尚未同步';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function init() {
  const root = document.getElementById('app');
  const state = {
    view: 'overview',
    loading: true,
    error: null,
    notice: null,
    dashboard: null,
    job: { running: false, id: null, mode: null, startedAt: null, result: null, error: null },
    convs: [],
    convsLoading: false,
    search: '',
    selectedCid: null,
    peekData: null,
    peekLoading: false,
    conflicts: [],
    conflictOverview: null,
    conflictsLoaded: false,
    conflictsLoading: false,
    compareOpen: false,
    compareLoading: false,
    compareData: null,
    compareTarget: null,
    confirmState: null,
    resolveBusy: false,
    paths: null,
    pathsLoading: false,
    newMapKey: '',
    newMapPath: '',
    newGitRoot: '',
    form: null,
    savingForm: false,
    scheduleBusy: false,
    pollTimer: null,
    startingJob: false,
    clearingLock: false,
    updateInfo: null,
    checkingUpdate: false,
    autoCheckedUpdate: false,
  };

  let bridge = null;

  function setNotice(kind, text) {
    state.notice = { kind, text };
    render();
  }

  function syncFormFromConfig(cfg) {
    if (!cfg) return;
    state.form = {
      remote: cfg.remote || '',
      deviceName: cfg.deviceName || '',
      profile: cfg.profile || 'core',
      conflictPolicy: cfg.conflictPolicy || 'keep-winner',
      concurrency: cfg.concurrency ?? 4,
      walQuietSec: cfg.walQuietSec ?? 15,
      trashRetentionDays: cfg.trashRetentionDays ?? 7,
      maxTrashMb: cfg.maxTrashMb ?? 512,
      autoHook: Boolean(cfg.autoHook),
      hookMinIntervalMin: cfg.hookMinIntervalMin ?? 5,
    };
  }

  async function refreshDashboard(silent = false) {
    if (!silent) {
      state.loading = true;
      state.error = null;
      render();
    }
    try {
      const data = await bridge.callTool('sync_dashboard_state', {});
      state.dashboard = data;
      if (data?.updateInfo && !state.updateInfo) state.updateInfo = data.updateInfo;
      if (!state.form || !silent) syncFormFromConfig(data.config);
      if (data.activeJob) {
        state.job = { ...state.job, ...data.activeJob };
        if (data.activeJob.running) schedulePoll();
      }
      state.error = null;
      maybeAutoCheckUpdate();
    } catch (err) {
      state.error = err.message || String(err);
    } finally {
      state.loading = false;
      render();
    }
  }

  async function loadConversations() {
    state.convsLoading = true;
    render();
    try {
      const res = await bridge.callTool('sync_list_conversations', {});
      state.convs = res.conversations || [];
    } catch (err) {
      setNotice('err', `加载会话列表失败：${err.message}`);
    } finally {
      state.convsLoading = false;
      render();
    }
  }

  async function loadPeek(cid) {
    state.selectedCid = cid;
    state.peekLoading = true;
    state.peekData = null;
    render();
    try {
      state.peekData = await bridge.callTool('sync_peek', { conversationId: cid, tail: 30 });
    } catch (err) {
      setNotice('err', `读取会话预览失败：${err.message}`);
    } finally {
      state.peekLoading = false;
      render();
    }
  }

  async function loadConflicts() {
    state.conflictsLoading = true;
    render();
    try {
      const res = await bridge.callTool('sync_list_conflicts', {});
      state.conflicts = res.conflicts || res.history || [];
      state.conflictOverview = {
        pendingConflicts: res.pendingConflicts || [],
        busyStaged: res.busyStaged || [],
        activeForks: res.activeForks || [],
        history: res.history || res.conflicts || [],
      };
      state.conflictsLoaded = true;
    } catch (err) {
      setNotice('err', `读取冲突记录失败：${err.message}`);
    } finally {
      state.conflictsLoading = false;
      render();
    }
  }

  async function openCompare(target) {
    state.compareTarget = target;
    state.compareOpen = true;
    state.compareLoading = true;
    state.compareData = null;
    render();
    try {
      const args = target.kind === 'staged'
        ? { stagedCid: target.cid, tail: 12 }
        : { originalCid: target.originalCid || undefined, forkCid: target.forkCid, tail: 12 };
      state.compareData = await bridge.callTool('sync_compare_conflict', args);
    } catch (err) {
      state.compareOpen = false;
      setNotice('err', `读取对比差异失败：${err.message}`);
    } finally {
      state.compareLoading = false;
      render();
    }
  }

  async function executeResolve(payload, successText) {
    if (state.resolveBusy) return;
    state.resolveBusy = true;
    render();
    try {
      const res = await bridge.callTool('sync_resolve_conflict', payload);
      state.confirmState = null;
      state.compareOpen = false;
      state.compareData = null;
      state.compareTarget = null;
      const msg = res?.warning ? `${successText}（提示：${res.warning}）` : successText;
      setNotice(res?.warning ? 'warn' : 'ok', msg);
      await Promise.all([refreshDashboard(true), loadConflicts()]);
    } catch (err) {
      state.confirmState = null;
      setNotice('err', `操作失败：${err.message}`);
    } finally {
      state.resolveBusy = false;
      render();
    }
  }

  function requestResolveAction(item) {
    if (item.skipConfirm) {
      executeResolve(item.payload, item.successText);
      return;
    }
    state.confirmState = item;
    render();
  }

  async function loadPaths(discover = false) {
    state.pathsLoading = true;
    render();
    try {
      state.paths = await bridge.callTool('sync_manage_paths', { action: discover ? 'discover' : 'list' });
    } catch (err) {
      setNotice('err', `加载路径映射失败：${err.message}`);
    } finally {
      state.pathsLoading = false;
      render();
    }
  }

  function fmtJobSource(src) {
    if (src === 'hook') return 'Stop Hook';
    if (src === 'schedule') return '定时任务';
    if (src === 'mcp-ui') return '图形界面';
    if (src === 'cli') return '命令行';
    return '后台任务';
  }

  function schedulePoll() {
    if (state.pollTimer) return;
    state.pollTimer = setTimeout(async () => {
      state.pollTimer = null;
      if (!state.job.id && !state.job.running) return;
      try {
        const res = await bridge.callTool('sync_job_status', { jobId: state.job.id });
        state.job = { ...state.job, ...res };
        if (res.running) {
          render();
          schedulePoll();
        } else {
          if (res.error) setNotice('err', `同步失败：${res.error}`);
          else if (res.result) {
            const r = res.result;
            const prefix = r.dryRun ? '试运行完成' : '同步完成';
            setNotice(
              r.errors?.length || r.conflicts ? 'warn' : 'ok',
              `${prefix}：推送 ${r.pushed}，拉取 ${r.pulled}，元数据合并 ${r.mergedMeta}，未变 ${r.unchanged}，暂存 ${r.staged}，冲突 ${r.conflicts}，报错 ${r.errors?.length || 0}。`,
            );
          } else if (res.external) {
            setNotice('ok', '后台同步已完成，状态已刷新。');
          }
          await refreshDashboard(true);
          if (state.view === 'conflicts') await loadConflicts();
          if (state.view === 'peek') await loadConversations();
        }
      } catch (err) {
        state.job.running = false;
        setNotice('err', `读取任务状态失败：${err.message}`);
      }
    }, 1500);
  }

  async function startSyncJob(mode, dryRun) {
    if (state.startingJob || state.job.running) return;
    state.startingJob = true;
    state.notice = null;
    render();
    try {
      const res = await bridge.callTool('sync_start_job', { mode, dryRun });
      state.job = {
        running: true,
        id: res.jobId,
        mode: dryRun ? 'dry-run' : mode,
        external: Boolean(res.external),
        source: res.source || 'mcp-ui',
        pid: res.pid || null,
        startedAt: res.startedAt,
        result: null,
        error: null,
      };
      if (res.attached) {
        setNotice('info', `已有后台任务正在运行（来源：${fmtJobSource(res.source)}），已自动接入进度并等待完成。`);
      }
      render();
      schedulePoll();
    } catch (err) {
      setNotice('err', `无法启动同步：${err.message}`);
    } finally {
      state.startingJob = false;
      render();
    }
  }

  async function clearActiveLock() {
    if (state.clearingLock) return;
    state.clearingLock = true;
    render();
    try {
      const res = await bridge.callTool('sync_clear_lock', { force: true });
      if (res.action === 'abort-requested') {
        setNotice('info', '已请求停止当前同步任务，正在安全收尾…');
      } else if (res.cleared) {
        state.job = { running: false, id: null, mode: null, external: false, source: null, pid: null, startedAt: null, result: null, error: null };
        setNotice('ok', res.killedPid ? `已停止后台同步进程（PID ${res.killedPid}）并释放锁。` : '已清理残留同步锁。');
      } else {
        setNotice('warn', `未能解除锁：${res.reason || '无可用锁'}`);
      }
      await refreshDashboard(true);
    } catch (err) {
      setNotice('err', `解除锁失败：${err.message}`);
    } finally {
      state.clearingLock = false;
      render();
    }
  }

  async function applyAllStaged() {
    try {
      const res = await bridge.callTool('sync_apply_staged', {});
      const applied = (res.results || []).filter((r) => r.action === 'applied').length;
      const busy = (res.results || []).filter((r) => r.action === 'still-busy' || r.action === 'still-locked').length;
      setNotice(busy ? 'warn' : 'ok', `已合入 ${applied} 个暂存更新${busy ? `，仍有 ${busy} 个会话正在使用中` : ''}。`);
      await refreshDashboard(true);
    } catch (err) {
      setNotice('err', `合入暂存失败：${err.message}`);
    }
  }

  async function saveConfigForm(patchOverride) {
    state.savingForm = true;
    render();
    try {
      const payload = patchOverride || {
        remote: state.form.remote.trim(),
        deviceName: state.form.deviceName.trim(),
        profile: state.form.profile,
        conflictPolicy: state.form.conflictPolicy,
        concurrency: Number(state.form.concurrency) || 4,
        walQuietSec: Number(state.form.walQuietSec) || 15,
        trashRetentionDays: Number(state.form.trashRetentionDays) || 7,
        maxTrashMb: Number(state.form.maxTrashMb) || 512,
        autoHook: Boolean(state.form.autoHook),
        hookMinIntervalMin: Number(state.form.hookMinIntervalMin) || 5,
      };
      const updated = await bridge.callTool('sync_update_config', payload);
      state.dashboard = { ...state.dashboard, config: updated.config, configured: Boolean(updated.config?.remote) };
      syncFormFromConfig(updated.config);
      setNotice('ok', '同步配置已保存。');
      await refreshDashboard(true);
    } catch (err) {
      setNotice('err', `保存失败：${err.message}`);
    } finally {
      state.savingForm = false;
      render();
    }
  }

  async function manageSchedule(action, intervalMin) {
    state.scheduleBusy = true;
    render();
    try {
      await bridge.callTool('sync_manage_schedule', { action, intervalMin });
      setNotice('ok', action === 'install' ? `已启用每 ${intervalMin} 分钟自动同步。` : '已停用自动同步。');
      await refreshDashboard(true);
    } catch (err) {
      setNotice('err', `定时任务操作失败：${err.message}`);
    } finally {
      state.scheduleBusy = false;
      render();
    }
  }

  async function mutatePath(payload) {
    try {
      state.paths = await bridge.callTool('sync_manage_paths', payload);
      state.newMapKey = '';
      state.newMapPath = '';
      state.newGitRoot = '';
      setNotice('ok', '路径配置已更新。');
    } catch (err) {
      setNotice('err', `路径操作失败：${err.message}`);
    }
  }

  async function copyUpdateCommand(cmd) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cmd);
        setNotice('ok', '更新命令已复制到剪贴板。');
        return;
      }
    } catch {
      // fall back to showing command
    }
    setNotice('info', `请复制并在终端运行：${cmd}`);
  }

  async function checkUpdate(force = false) {
    if (!bridge || state.checkingUpdate) return;
    state.checkingUpdate = true;
    if (force) render();
    try {
      const res = await bridge.callTool('sync_check_update', { force });
      state.updateInfo = res;
      if (force) {
        if (!res.ok) setNotice('err', `检查更新失败：${res.error || '未知错误'}`);
        else if (res.hasUpdate) setNotice('info', `发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}）。`);
        else setNotice('ok', `当前已是最新版本 v${res.currentVersion}。`);
      }
    } catch (err) {
      if (force) setNotice('err', `检查更新失败：${err.message}`);
    } finally {
      state.checkingUpdate = false;
      render();
    }
  }

  function maybeAutoCheckUpdate() {
    if (state.autoCheckedUpdate || !bridge) return;
    const u = state.updateInfo;
    if (!u || u.stale) {
      state.autoCheckedUpdate = true;
      checkUpdate(false);
    }
  }

  function renderUpdateBanner() {
    const u = state.updateInfo;
    if (!u?.hasUpdate) return '';
    const url = u.releaseUrl || 'https://github.com/KSLengYu/agy-chat-tools';
    const cmd = u.updateCommand || 'git clone https://github.com/KSLengYu/agy-chat-tools.git && cd agy-chat-tools && node scripts/install.mjs';
    return `
      <div class="banner banner--info" role="status" style="flex-wrap:wrap;gap:10px">
        <div class="banner-lead">${icon('download', 16)}<span>发现新版本 <strong>v${esc(u.latestVersion)}</strong>（当前 v${esc(u.currentVersion)}）</span></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn--sm" type="button" data-copy-update="${esc(cmd)}">复制更新命令</button>
          <button class="btn btn--sm btn--primary" type="button" data-open-url="${esc(url)}">查看发布</button>
        </div>
      </div>
    `;
  }

  function renderUpdateSection() {
    const d = state.dashboard;
    const u = state.updateInfo;
    const curr = d?.version || u?.currentVersion || '0.2.1';
    const sourceLabel = u?.source === 'github-release' ? 'GitHub Release' : u?.source === 'github-main' ? 'GitHub main' : '';
    const repoUrl = u?.releaseUrl || 'https://github.com/KSLengYu/agy-chat-tools';
    let pill = `<span class="pill pill--idle"><span class="pill-dot"></span>未检查</span>`;
    if (state.checkingUpdate) pill = `<span class="pill pill--accent"><span class="pill-dot"></span>检查中…</span>`;
    else if (u?.hasUpdate) pill = `<span class="pill pill--warn"><span class="pill-dot"></span>有新版本 v${esc(u.latestVersion)}</span>`;
    else if (u && u.ok) pill = `<span class="pill pill--ok"><span class="pill-dot"></span>已是最新</span>`;
    else if (u && !u.ok) pill = `<span class="pill pill--err"><span class="pill-dot"></span>检查失败</span>`;

    return `
      <section class="section">
        <div class="section-header">
          <h2 class="section-title">版本与更新</h2>
          <button class="btn btn--sm" type="button" data-action="check-update" ${state.checkingUpdate ? 'disabled' : ''}>${state.checkingUpdate ? '检查中…' : '检查更新'}</button>
        </div>
        <div class="group">
          <div class="row">
            <div class="row-main"><span class="row-label">当前版本</span><span class="row-desc mono">v${esc(curr)}</span></div>
            ${pill}
          </div>
          ${u ? `
            <div class="row">
              <div class="row-main">
                <span class="row-label">${u.ok ? `远端版本 v${esc(u.latestVersion)}` : '上次检查失败'}</span>
                <span class="row-desc">${u.ok ? `${esc(sourceLabel)} · ${fmtTime(u.checkedAt)}` : esc(u.error || '无法连接 GitHub')}</span>
              </div>
              <button class="btn btn--sm" type="button" data-open-url="${esc(repoUrl)}">${u.hasUpdate ? '查看发布' : '打开仓库'}</button>
            </div>
          ` : ''}
          ${u?.hasUpdate ? `
            <div class="row row--stack">
              <div class="row-main">
                <span class="row-label">更新方式</span>
                ${u.releaseNotes ? `<span class="row-desc">${esc(u.releaseNotes.slice(0, 220))}</span>` : ''}
              </div>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <code class="mono" style="font-size:12px;color:var(--label-2);word-break:break-all;flex:1">${esc(u.updateCommand || '')}</code>
                <button class="btn btn--sm" type="button" data-copy-update="${esc(u.updateCommand || '')}">复制命令</button>
              </div>
            </div>
          ` : ''}
        </div>
      </section>
    `;
  }

  function renderStatusPill() {
    const d = state.dashboard;
    if (state.job.running) {
      const label = state.job.mode === 'dry-run' ? '试运行中' : state.job.mode === 'pull' ? '拉取中' : '同步中';
      return `<span class="pill pill--accent"><span class="pill-dot"></span>${label}</span>`;
    }
    if (!d) return `<span class="pill pill--idle"><span class="pill-dot"></span>连接中</span>`;
    if (!d.configured) return `<span class="pill pill--warn"><span class="pill-dot"></span>未配置</span>`;
    if (d.doctor?.remoteCheck?.ok) return `<span class="pill pill--ok"><span class="pill-dot"></span>已连接</span>`;
    return `<span class="pill pill--err"><span class="pill-dot"></span>远端异常</span>`;
  }

  function renderSidebar() {
    const d = state.dashboard;
    const alertCount = (d?.pendingConflictCount || 0) + (d?.activeForkCount || 0) + (d?.busyStagedCount || 0) + (d?.pendingJournals || 0);
    const items = [
      { id: 'overview', label: '总览', ic: 'home' },
      { id: 'peek', label: '预览', ic: 'eye' },
      { id: 'conflicts', label: '冲突', ic: 'layers', badge: alertCount },
      { id: 'paths', label: '路径', ic: 'folderGit' },
      { id: 'settings', label: '设置', ic: 'settings' },
    ];
    return `
      <aside class="sidebar" aria-label="Chat Sync 导航">
        <div class="brand">
          <div class="brand-id">
            <span class="brand-mark">${icon('sync', 15)}</span>
            <span class="brand-title">Chat Sync</span>
          </div>
          ${renderStatusPill()}
        </div>
        <nav class="nav-list">
          ${items.map((it) => `
            <button class="nav-item" type="button" data-nav="${it.id}" ${state.view === it.id ? 'aria-current="page"' : ''}>
              ${icon(it.ic, 15)}
              <span>${it.label}</span>
              ${it.badge ? `<span class="nav-badge">${it.badge}</span>` : ''}
            </button>
          `).join('')}
        </nav>
        <div class="sidebar-footer">
          <span class="truncate">${esc(d?.config?.deviceName || '本机')}${d?.version ? ` · v${esc(d.version)}` : ''}</span>
          <span class="truncate mono">${esc(d?.config?.remote || '未设置远端')}</span>
        </div>
      </aside>
    `;
  }

  function renderNotice() {
    if (!state.notice) return '';
    const ic = state.notice.kind === 'ok' ? 'check' : 'alert';
    return `
      <div class="banner banner--${state.notice.kind}" role="status">
        <div class="banner-lead">${icon(ic, 16)}<span>${esc(state.notice.text)}</span></div>
        <button class="icon-btn" type="button" data-dismiss-notice aria-label="关闭提示">${icon('x', 14)}</button>
      </div>
    `;
  }

  function renderOverview() {
    const d = state.dashboard;
    const busy = state.job.running || state.startingJob;
    const devices = d?.devices || [];

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">同步总览</h1>
          <p class="page-subtitle">双端/多端三方同步（零丢失冲突分叉、删除墓碑、写前意图日志）。</p>
        </div>
        <div class="header-actions">
          <button class="btn" type="button" data-sync-job="sync:true" ${busy || !d?.configured ? 'disabled' : ''}>${icon('eye', 14)}试运行</button>
          <button class="btn" type="button" data-sync-job="pull:false" ${busy || !d?.configured ? 'disabled' : ''}>${icon('download', 14)}仅拉取</button>
          <button class="btn btn--primary" type="button" data-sync-job="sync:false" ${busy || !d?.configured ? 'disabled' : ''}>${icon('sync', 14)}${busy ? '同步中…' : '立即双向同步'}</button>
        </div>
      </div>

      ${renderNotice()}
      ${renderUpdateBanner()}

      ${state.job.running ? `
        <div class="group">
          <div class="row row--stack">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;flex-wrap:wrap">
              <div class="row-main">
                <span class="row-label">${state.job.external ? '后台自动同步正在运行…' : (state.job.mode === 'dry-run' ? '正在对比本地与远端索引…' : '正在并发执行三方同步…')}</span>
                <span class="row-desc tabular">${state.job.external ? `来源：${fmtJobSource(state.job.source)}${state.job.pid ? ` · PID ${state.job.pid}` : ''} · 开始于 ${fmtTime(state.job.startedAt)}，完成后自动刷新。` : `开始于 ${fmtTime(state.job.startedAt)}，切换页面不影响后台进度。`}</span>
              </div>
              <button class="btn btn--sm" type="button" data-action="clear-lock" ${state.clearingLock ? 'disabled' : ''}>${state.clearingLock ? '处理中…' : '停止 / 解除锁'}</button>
            </div>
            <div class="progress-track"><div class="progress-bar"></div></div>
          </div>
        </div>
      ` : ''}

      ${((d?.pendingConflictCount || 0) > 0 || (d?.activeForkCount || 0) > 0) ? `
        <div class="banner banner--warn">
          <div class="banner-lead">${icon('alert', 16)}<span>当前有 ${d.pendingConflictCount || 0} 个待确认冲突、${d.activeForkCount || 0} 个冲突副本等待处理，可对比步骤差异后一键保留或归档。</span></div>
          <button class="btn btn--sm" type="button" data-nav="conflicts">去处理</button>
        </div>
      ` : ''}

      ${(d?.busyStagedCount ?? d?.stagedCount ?? 0) > 0 ? `
        <div class="banner banner--info">
          <div class="banner-lead">${icon('alert', 16)}<span>有 ${d.busyStagedCount ?? d.stagedCount} 个活跃会话的常规更新已暂存，空闲后可一键合入或先在「免重启预览」查看内容。</span></div>
          <button class="btn btn--sm" type="button" data-action="apply-staged">合入暂存</button>
        </div>
      ` : ''}

      <div class="summary-strip summary-strip--5" role="region" aria-label="同步统计">
        <div class="strip-cell"><span class="strip-label">本地会话</span><span class="strip-value">${d?.localConversations ?? 0}</span></div>
        <div class="strip-cell"><span class="strip-label">已追踪</span><span class="strip-value">${d?.trackedConversations ?? 0}</span></div>
        <div class="strip-cell"><span class="strip-label">暂存队列</span><span class="strip-value">${d?.stagedCount ?? 0}</span></div>
        <div class="strip-cell"><span class="strip-label">冲突记录</span><span class="strip-value">${d?.conflictCount ?? 0}</span></div>
        <div class="strip-cell"><span class="strip-label">意图日志</span><span class="strip-value">${d?.pendingJournals ?? 0}</span></div>
      </div>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">已接入设备</h2>
          <span class="section-meta tabular">最近同步：${fmtTime(d?.lastSyncAt)}</span>
        </div>
        <div class="group">
          ${devices.length ? devices.map((dev) => `
            <div class="row">
              <div class="row-main">
                <span class="row-label">${esc(dev.deviceName || dev.deviceId)}${dev.deviceId === d?.config?.deviceId ? '（本机）' : ''}</span>
                <span class="row-desc tabular">${esc(dev.platform || 'unknown')} · ${esc(dev.profile || 'core')} · ${fmtTime(dev.lastSeenAt)}</span>
              </div>
              <span class="pill ${dev.deviceId === d?.config?.deviceId ? 'pill--accent' : 'pill--ok'}"><span class="pill-dot"></span>${dev.deviceId === d?.config?.deviceId ? '当前' : '在线记录'}</span>
            </div>
          `).join('') : `
            <div class="empty-state">
              ${icon('laptop', 22)}
              <p class="empty-title">尚未发现远端设备清单</p>
              <p class="empty-desc">配置远端后运行一次同步，这里会自动列出每台已接入的 macOS / Windows / Linux 设备。</p>
            </div>
          `}
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">快捷入口</h2>
        </div>
        <div class="group">
          <div class="row row--clickable" data-nav="peek">
            <div class="row-main"><span class="row-label">免重启预览会话</span><span class="row-desc">直接查看刚同步下来或处于暂存区的聊天记录，无需重启 Antigravity</span></div>
            <span class="row-value">${icon('chevronRight', 16)}</span>
          </div>
          <div class="row row--clickable" data-nav="paths">
            <div class="row-main"><span class="row-label">跨系统路径映射</span><span class="row-desc">自动识别 Git origin remote 并管理 macOS / Windows 路径映射</span></div>
            <span class="row-value">${icon('chevronRight', 16)}</span>
          </div>
        </div>
      </section>
    `;
  }

  function renderPeek() {
    const q = state.search.trim().toLowerCase();
    const list = state.convs.filter((c) => {
      if (!q) return true;
      return String(c.title || '').toLowerCase().includes(q) || String(c.conversationId || '').toLowerCase().includes(q);
    });

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">免重启预览</h1>
          <p class="page-subtitle">只读浏览本地或暂存区里最新同步过来的消息内容。</p>
        </div>
        <div class="header-actions">
          <button class="btn" type="button" data-action="refresh-convs" ${state.convsLoading ? 'disabled' : ''}>${icon('sync', 14)}刷新列表</button>
        </div>
      </div>

      ${renderNotice()}

      <div class="split-pane">
        <div style="display:flex;flex-direction:column;gap:8px;min-width:0">
          <div class="search-wrap">
            <span class="search-icon">${icon('search', 14)}</span>
            <input class="input" type="search" id="sync-search" placeholder="筛选标题或 UUID" value="${esc(state.search)}" aria-label="筛选会话">
          </div>
          <div class="group chat-list">
            ${state.convsLoading && !list.length ? `
              <div class="row"><div class="skeleton" style="width:70%"></div></div>
              <div class="row"><div class="skeleton" style="width:50%"></div></div>
            ` : list.length ? list.slice(0, 120).map((c) => `
              <div class="row row--clickable ${state.selectedCid === c.conversationId ? 'row--selected' : ''}" data-peek-cid="${esc(c.conversationId)}">
                <div class="row-main">
                  <span class="row-label truncate" style="font-size:0.875rem">${esc(c.title || c.conversationId)}</span>
                  <span class="row-desc tabular">${c.stepCount ?? 0} 步 · ${fmtTime(c.lastModifiedTime)}</span>
                </div>
                ${c.staged ? '<span class="pill pill--warn"><span class="pill-dot"></span>暂存</span>' : ''}
              </div>
            `).join('') : `
              <div class="empty-state">
                <p class="empty-title">${q ? '没有匹配会话' : '暂无会话'}</p>
              </div>
            `}
          </div>
        </div>

        <div class="group">
          ${state.peekLoading ? `
            <div class="msg-stream">
              <div class="skeleton" style="width:65%;height:36px"></div>
              <div class="skeleton" style="width:80%;height:52px"></div>
              <div class="skeleton" style="width:55%;height:36px"></div>
            </div>
          ` : state.peekData ? `
            <div class="row">
              <div class="row-main">
                <span class="row-label">${esc(state.peekData.meta?.title || state.peekData.conversationId)}</span>
                <span class="row-desc mono">${esc(state.peekData.conversationId)} · 来源：${state.peekData.source === 'staged' ? '暂存区' : '本地'} · 共 ${state.peekData.totalMessages} 条</span>
              </div>
              <span class="pill ${state.peekData.source === 'staged' ? 'pill--warn' : 'pill--idle'}"><span class="pill-dot"></span>${state.peekData.source === 'staged' ? '暂存' : '本地'}</span>
            </div>
            <div class="msg-stream">
              ${state.peekData.messages?.length ? state.peekData.messages.map((m) => `
                <div class="msg-bubble ${m.role === 'user' ? 'msg-bubble--user' : ''}">
                  <span class="msg-role">${m.role === 'user' ? '用户' : '助手'}${m.createdAt ? ` · ${fmtTime(m.createdAt)}` : ''}</span>
                  <p class="msg-text">${esc(m.content)}</p>
                </div>
              `).join('') : `
                <div class="empty-state"><p class="empty-title">暂无文本消息</p><p class="empty-desc">未找到 transcript.jsonl 或内容为空，完整步骤仍保存在 SQLite 库中。</p></div>
              `}
            </div>
          ` : `
            <div class="empty-state">
              ${icon('eye', 22)}
              <p class="empty-title">从左侧选择一个会话</p>
              <p class="empty-desc">点击任意本地或暂存会话即可只读查看最近消息，不会修改运行中的数据库。</p>
            </div>
          `}
        </div>
      </div>
    `;
  }

  function fmtPolicyBadge(c) {
    if (c.policy === 'keep-winner') return '<span class="pill pill--ok"><span class="pill-dot"></span>自动选优</span>';
    if (c.resolved) return '<span class="pill pill--ok"><span class="pill-dot"></span>已解决</span>';
    if (c.policy === 'manual') return '<span class="pill pill--warn"><span class="pill-dot"></span>手动分叉</span>';
    return '<span class="pill pill--warn"><span class="pill-dot"></span>待处理</span>';
  }

  function fmtResolution(res) {
    if (res === 'auto-keep-winner') return '保留步数更多/更新的一端';
    if (res === 'keep-original') return '保留主会话，副本已归档';
    if (res === 'use-fork') return '改用副本覆盖主会话';
    if (res === 'keep-both') return '转为独立分支保留';
    if (res === 'manual-keep-local') return '手动保留本机版本';
    if (res === 'manual-use-remote') return '手动应用远端版本';
    if (res === 'manual-fork') return '手动保留双份';
    return '';
  }

  function renderConflicts() {
    const ov = state.conflictOverview || {
      pendingConflicts: [],
      busyStaged: state.dashboard?.staged || [],
      activeForks: [],
      history: state.conflicts || [],
    };
    const pending = ov.pendingConflicts || [];
    const forks = ov.activeForks || [];
    const busyStaged = ov.busyStaged || [];
    const history = ov.history || [];

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">冲突与暂存</h1>
          <p class="page-subtitle">默认自动保留步数更多或更新的一端，失败方归档至 sync-trash/ 随时可恢复。</p>
        </div>
        <div class="header-actions">
          <button class="btn" type="button" data-action="refresh-conflicts" ${state.conflictsLoading ? 'disabled' : ''}>${icon('sync', 14)}刷新</button>
          <button class="btn btn--primary" type="button" data-action="apply-staged" ${busyStaged.length ? '' : 'disabled'}>合入全部空闲暂存</button>
        </div>
      </div>

      ${renderNotice()}

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">待确认冲突</h2>
          <span class="section-meta tabular">${pending.length} 条</span>
        </div>
        <div class="group">
          ${pending.length ? pending.map((p) => `
            <div class="row row--stack">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <span class="row-label">${esc(p.title || p.conversationId)}</span>
                <span class="pill pill--warn"><span class="pill-dot"></span>本机 ${p.localStepCount ?? '?'} 步 vs 远端 ${p.stepCount} 步</span>
              </div>
              <span class="row-desc mono">UUID：${esc(p.conversationId)} · 远端设备：${esc(p.updatedByName || 'remote')} · ${fmtTime(p.updatedAt || p.stagedAt)}</span>
              <div class="conflict-actions">
                <button class="btn btn--sm" type="button" data-compare-staged="${esc(p.conversationId)}">${icon('eye', 13)}对比差异</button>
                <button class="btn btn--sm" type="button" data-resolve-staged="keep-local:${esc(p.conversationId)}" data-title="${esc(p.title || p.conversationId)}" ${state.resolveBusy ? 'disabled' : ''}>保留本地</button>
                <button class="btn btn--sm btn--ghost-danger" type="button" data-resolve-staged="use-remote:${esc(p.conversationId)}" data-title="${esc(p.title || p.conversationId)}" ${state.resolveBusy ? 'disabled' : ''}>使用远端</button>
                <button class="btn btn--sm" type="button" data-resolve-staged="fork:${esc(p.conversationId)}" data-title="${esc(p.title || p.conversationId)}" ${state.resolveBusy ? 'disabled' : ''}>保留双份</button>
              </div>
            </div>
          `).join('') : `
            <div class="empty-state">
              ${icon('check', 22)}
              <p class="empty-title">没有待确认冲突</p>
              <p class="empty-desc">切换设置中的冲突策略为「手动确认」后，分叉会话会停在这里等待你选择。</p>
            </div>
          `}
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">现有冲突副本</h2>
          <span class="section-meta tabular">${forks.length} 条</span>
        </div>
        <div class="group">
          ${forks.length ? forks.map((f) => `
            <div class="row row--stack">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <span class="row-label">${esc(f.forkTitle)}</span>
                <span class="pill pill--warn"><span class="pill-dot"></span>${f.originalConversationId ? `主会话 ${f.originalSteps} 步 vs 副本 ${f.forkSteps} 步` : `副本 ${f.forkSteps} 步（未匹配主会话）`}</span>
              </div>
              <span class="row-desc mono">副本：${esc(f.forkConversationId)}${f.originalConversationId ? ` · 主会话：${esc(f.originalConversationId)}` : ''} · 来源：${esc(f.forkDeviceName)}</span>
              <div class="conflict-actions">
                <button class="btn btn--sm" type="button" data-compare-fork="${esc(f.forkConversationId)}" data-orig="${esc(f.originalConversationId || '')}">${icon('eye', 13)}对比差异</button>
                <button class="btn btn--sm btn--ghost-danger" type="button" data-resolve-fork="keep-original:${esc(f.forkConversationId)}" data-orig="${esc(f.originalConversationId || '')}" data-title="${esc(f.forkTitle)}" ${state.resolveBusy ? 'disabled' : ''}>保留主会话</button>
                <button class="btn btn--sm" type="button" data-resolve-fork="use-fork:${esc(f.forkConversationId)}" data-orig="${esc(f.originalConversationId || '')}" data-title="${esc(f.forkTitle)}" ${state.resolveBusy || !f.originalConversationId ? 'disabled' : ''}>改用副本</button>
                <button class="btn btn--sm" type="button" data-resolve-fork="keep-both:${esc(f.forkConversationId)}" data-orig="${esc(f.originalConversationId || '')}" data-title="${esc(f.forkTitle)}" ${state.resolveBusy ? 'disabled' : ''}>转为独立分支</button>
              </div>
            </div>
          `).join('') : `
            <div class="empty-state">
              ${icon('shield', 22)}
              <p class="empty-title">侧边栏没有残留冲突副本</p>
              <p class="empty-desc">如其他设备同步来 [冲突副本 - 设备名] 会话，也会自动汇聚到这里方便对比清理。</p>
            </div>
          `}
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">暂存队列（活跃会话）</h2>
          <span class="section-meta tabular">${busyStaged.length} 条</span>
        </div>
        <div class="group">
          ${busyStaged.length ? busyStaged.map((s) => `
            <div class="row">
              <div class="row-main">
                <span class="row-label">${esc(s.title || s.conversationId)}</span>
                <span class="row-desc mono">${esc(s.conversationId.slice(0, 13))}… · 原因：${esc(s.reason || 'busy')} · ${fmtTime(s.stagedAt)}</span>
              </div>
              <button class="btn btn--sm" type="button" data-jump-peek="${esc(s.conversationId)}">${icon('eye', 13)}预览</button>
            </div>
          `).join('') : `
            <div class="empty-state">
              ${icon('check', 22)}
              <p class="empty-title">暂存队列为空</p>
              <p class="empty-desc">所有常规远端更新都已安全落盘到本地数据库与索引中。</p>
            </div>
          `}
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">冲突历史与恢复</h2>
          <span class="section-meta tabular">${history.length} 条</span>
        </div>
        <div class="group">
          ${history.length ? history.map((c) => `
            <div class="row row--stack">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <span class="row-label">${esc(c.title || c.forkTitle || c.originalConversationId)}</span>
                <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                  ${fmtPolicyBadge(c)}
                  <span class="pill pill--idle"><span class="pill-dot"></span>胜出：${esc(c.winner)}（${c.localSteps} vs ${c.remoteSteps} 步）</span>
                </div>
              </div>
              <span class="row-desc mono">原会话：${esc(c.originalConversationId)}${c.forkConversationId ? ` · 副本：${esc(c.forkConversationId)}${c.forkStillExists ? '（存在）' : '（已清理）'}` : ''}${fmtResolution(c.resolution) ? ` · ${fmtResolution(c.resolution)}` : ''} · ${fmtTime(c.recordedAt)}</span>
              ${c.trashPath ? `
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                  <span class="row-desc mono truncate" style="max-width:560px">备份：${esc(c.trashPath)}</span>
                  ${c.trashExists ? `<button class="btn btn--sm" type="button" data-restore-trash="${esc(c.trashPath)}" ${state.resolveBusy ? 'disabled' : ''}>恢复为新会话</button>` : '<span class="row-desc">备份已过期清理</span>'}
                </div>
              ` : ''}
            </div>
          `).join('') : `
            <div class="empty-state">
              ${icon('shield', 22)}
              <p class="empty-title">暂无冲突记录</p>
              <p class="empty-desc">两端分别聊不同会话或顺序续聊都不会产生冲突；遇到真正分叉时也会记录在这里并提供一键恢复。</p>
            </div>
          `}
        </div>
      </section>
    `;
  }

  function renderCompareDialog() {
    if (!state.compareOpen) return '';
    const d = state.compareData;
    const t = state.compareTarget;
    const diff = d?.diff;
    let diffText = '';
    if (diff) {
      if (diff.isAPrefixOfB && diff.stepsB > diff.stepsA) diffText = `左侧是右侧的前缀（前 ${diff.commonPrefix} 步相同）`;
      else if (diff.isBPrefixOfA && diff.stepsA >= diff.stepsB) diffText = `右侧是左侧的前缀（前 ${diff.commonPrefix} 步相同）`;
      else if (diff.commonPrefix === 0 && diff.matchingSteps > 0) diffText = `前 0 步连续一致（可能经过上下文压缩，其中 ${diff.matchingSteps} 步内容一致）`;
      else diffText = `共同前缀 ${diff.commonPrefix} 步 · 分叉尾部 ${diff.diffTail} 步`;
    }

    const renderCol = (side) => `
      <div class="compare-col">
        <div class="compare-col-head">
          <span class="row-label truncate">${esc(side?.label || '')} · ${esc(side?.deviceName || '')}</span>
          <span class="row-desc tabular">${side?.stepCount ?? 0} 步 · ${fmtTime(side?.lastModifiedTime)}</span>
        </div>
        <div class="compare-msgs">
          ${side?.messages?.length ? side.messages.map((m) => `
            <div class="msg-bubble ${m.role === 'user' ? 'msg-bubble--user' : ''}">
              <span class="msg-role">${m.role === 'user' ? '用户' : '助手'}${m.createdAt ? ` · ${fmtTime(m.createdAt)}` : ''}</span>
              <p class="msg-text">${esc(m.content)}</p>
            </div>
          `).join('') : '<p class="row-desc">暂无 transcript 消息预览</p>'}
        </div>
      </div>
    `;

    let footActions = '<button class="btn" type="button" data-close-compare>关闭</button>';
    if (d && t?.kind === 'staged') {
      footActions = `
        <button class="btn" type="button" data-close-compare>关闭</button>
        <button class="btn" type="button" data-resolve-staged="fork:${esc(t.cid)}" data-title="${esc(d.left?.title || t.cid)}">保留双份</button>
        <button class="btn" type="button" data-resolve-staged="keep-local:${esc(t.cid)}" data-title="${esc(d.left?.title || t.cid)}">保留本地</button>
        <button class="btn btn--danger" type="button" data-resolve-staged="use-remote:${esc(t.cid)}" data-title="${esc(d.left?.title || t.cid)}">使用远端</button>
      `;
    } else if (d && t?.kind === 'fork') {
      footActions = `
        <button class="btn" type="button" data-close-compare>关闭</button>
        <button class="btn" type="button" data-resolve-fork="keep-both:${esc(t.forkCid)}" data-orig="${esc(d.left?.conversationId || '')}" data-title="${esc(d.right?.title || t.forkCid)}">转为独立分支</button>
        <button class="btn" type="button" data-resolve-fork="use-fork:${esc(t.forkCid)}" data-orig="${esc(d.left?.conversationId || '')}" data-title="${esc(d.right?.title || t.forkCid)}" ${d.left?.conversationId ? '' : 'disabled'}>改用副本</button>
        <button class="btn btn--danger" type="button" data-resolve-fork="keep-original:${esc(t.forkCid)}" data-orig="${esc(d.left?.conversationId || '')}" data-title="${esc(d.right?.title || t.forkCid)}">保留主会话</button>
      `;
    }

    return `
      <dialog class="sheet sheet--wide" id="compare-dialog" aria-labelledby="compare-title">
        <div class="sheet-head">
          <h2 class="sheet-title" id="compare-title">${esc(d?.left?.title || '对比会话差异')}</h2>
          <button class="icon-btn" type="button" data-close-compare aria-label="关闭">${icon('x', 16)}</button>
        </div>
        <div class="sheet-body">
          ${state.compareLoading ? `
            <div style="display:flex;flex-direction:column;gap:10px">
              <div class="skeleton" style="width:55%"></div>
              <div class="skeleton" style="width:90%;height:120px"></div>
            </div>
          ` : d ? `
            <div style="display:flex;flex-direction:column;gap:12px">
              <div class="banner banner--info">
                <div class="banner-lead">${icon('layers', 15)}<span>${esc(diffText)}</span></div>
              </div>
              <div class="compare-grid">
                ${renderCol(d.left)}
                ${renderCol(d.right)}
              </div>
            </div>
          ` : '<p class="row-desc">未能读取对比内容。</p>'}
        </div>
        <div class="sheet-foot">${footActions}</div>
      </dialog>
    `;
  }

  function renderConfirmDialog() {
    const c = state.confirmState;
    if (!c) return '';
    return `
      <dialog class="sheet" id="resolve-confirm-dialog" aria-labelledby="confirm-title">
        <div class="sheet-head">
          <h2 class="sheet-title" id="confirm-title">${esc(c.title)}</h2>
          <button class="icon-btn" type="button" data-cancel-confirm aria-label="关闭">${icon('x', 16)}</button>
        </div>
        <div class="sheet-body">
          <p style="margin:0">${esc(c.message)}</p>
        </div>
        <div class="sheet-foot">
          <button class="btn" type="button" data-cancel-confirm>取消</button>
          <button class="btn btn--danger" type="button" data-exec-confirm ${state.resolveBusy ? 'disabled' : ''}>${state.resolveBusy ? '处理中…' : esc(c.confirmLabel || '确认执行')}</button>
        </div>
      </dialog>
    `;
  }

  function renderPaths() {
    const p = state.paths;
    const mapEntries = Object.entries(p?.pathMap || {});
    const roots = p?.gitScanRoots || [];
    const repos = p?.repos || [];

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">路径映射</h1>
          <p class="page-subtitle">优先按手动 pathMap 映射，其次自动匹配 Git origin remote，最后回退到相对主目录。</p>
        </div>
        <div class="header-actions">
          <button class="btn" type="button" data-action="discover-git" ${state.pathsLoading ? 'disabled' : ''}>${icon('sync', 14)}重新扫描仓库</button>
        </div>
      </div>

      ${renderNotice()}

      <section class="section">
        <h2 class="section-title">手动 pathMap</h2>
        <div class="group">
          ${mapEntries.length ? mapEntries.map(([k, v]) => `
            <div class="row">
              <div class="row-main"><span class="row-label mono">${esc(k)}</span><span class="row-desc mono">${esc(v)}</span></div>
              <button class="icon-btn" type="button" data-rm-map="${esc(k)}" aria-label="删除映射 ${esc(k)}">${icon('trash', 14)}</button>
            </div>
          `).join('') : `<div class="row"><span class="row-desc">暂无手动映射；相同 Git 仓库无需手填，会自动对齐。</span></div>`}
          <div class="row row--stack">
            <div class="field-grid field-grid--2">
              <input class="input mono" type="text" id="new-map-key" placeholder="映射键名（如 work）" value="${esc(state.newMapKey)}" aria-label="映射键名">
              <input class="input mono" type="text" id="new-map-path" placeholder="本机路径（如 /Users/alice/Code/work 或 D:\\Code\\work）" value="${esc(state.newMapPath)}" aria-label="本机路径">
              <button class="btn btn--primary" type="button" data-action="add-map">${icon('plus', 14)}添加</button>
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <h2 class="section-title">Git 扫描根目录</h2>
        <div class="group">
          ${roots.map((r) => `
            <div class="row"><span class="row-label mono">${esc(r)}</span></div>
          `).join('')}
          <div class="row row--stack">
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <input class="input mono" style="flex:1;min-width:200px" type="text" id="new-git-root" placeholder="新增扫描目录（如 ~/Code 或 D:\\Repos）" value="${esc(state.newGitRoot)}" aria-label="新增扫描目录">
              <button class="btn" type="button" data-action="add-git-root">${icon('plus', 14)}添加根目录</button>
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">已发现的 Git 仓库</h2>
          <span class="section-meta tabular">${repos.length} 个</span>
        </div>
        <div class="group">
          ${repos.length ? repos.slice(0, 40).map((r) => `
            <div class="row">
              <div class="row-main">
                <span class="row-label mono truncate">${esc(r.remoteUrl)}</span>
                <span class="row-desc mono truncate">${esc(r.repoPath)}</span>
              </div>
            </div>
          `).join('') : `
            <div class="empty-state">
              <p class="empty-title">当前扫描目录下未发现 Git 仓库</p>
              <p class="empty-desc">添加你的代码目录后点击右上角「重新扫描仓库」。</p>
            </div>
          `}
        </div>
      </section>
    `;
  }

  function renderSettings() {
    const d = state.dashboard;
    const f = state.form || {};
    const sched = d?.schedule || {};
    const active = Boolean(sched.loaded || sched.registered || sched.active);
    const doc = d?.doctor;
    const intervals = [5, 15, 30, 60];

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">自动化与设置</h1>
          <p class="page-subtitle">配置定时同步、Stop Hook 防抖以及设备参数。</p>
        </div>
        <div class="header-actions">
          <button class="btn btn--primary" type="button" data-action="save-config" ${state.savingForm ? 'disabled' : ''}>${state.savingForm ? '保存中…' : '保存配置'}</button>
        </div>
      </div>

      ${renderNotice()}
      ${renderUpdateBanner()}

      <section class="section">
        <h2 class="section-title">定时同步与 Hook</h2>
        <div class="group">
          <div class="row">
            <div class="row-main"><span class="row-label">系统定时任务（${esc(sched.platform || 'macos')}）</span><span class="row-desc">${active ? '已注册并运行中' : '未启用'}</span></div>
            <button class="btn ${active ? 'btn--ghost-danger' : 'btn--primary'}" type="button" data-schedule-toggle="${active ? 'uninstall' : 'install'}" ${state.scheduleBusy ? 'disabled' : ''}>${active ? '停用定时' : '启用每 15 分钟'}</button>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">执行间隔</span></div>
            <div class="segmented" role="group" aria-label="同步间隔">
              ${intervals.map((m) => `<button class="seg-btn" type="button" data-set-interval="${m}" aria-pressed="false" ${state.scheduleBusy ? 'disabled' : ''}>${m}分</button>`).join('')}
            </div>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">启用 Stop Hook</span><span class="row-desc">对话结束后后台防抖自动同步</span></div>
            <label class="switch">
              <input type="checkbox" id="cfg-hook" ${f.autoHook ? 'checked' : ''} aria-label="启用 Stop Hook">
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">Hook 防抖间隔（分钟）</span></div>
            <input class="input input--narrow tabular" type="number" min="1" max="1440" id="cfg-hook-min" value="${esc(f.hookMinIntervalMin ?? 5)}" aria-label="Hook 防抖间隔">
          </div>
        </div>
      </section>

      <section class="section">
        <h2 class="section-title">同步参数</h2>
        <div class="group">
          <div class="row row--stack">
            <div class="row-main"><span class="row-label">远端路径</span><span class="row-desc">必须与 Chat Backup 使用不同目录</span></div>
            <input class="input mono" type="text" id="cfg-remote" value="${esc(f.remote || '')}" placeholder="gdrive:AGY-Chat-Sync" aria-label="远端路径">
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">设备名称</span><span class="row-desc">用于冲突副本前缀 [冲突副本 - 设备名]</span></div>
            <input class="input input--medium" type="text" id="cfg-device" value="${esc(f.deviceName || '')}" aria-label="设备名称">
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">同步档位</span></div>
            <div class="segmented" role="group" aria-label="同步档位">
              ${['core', 'standard', 'full'].map((p) => `<button class="seg-btn" type="button" data-set-profile="${p}" aria-pressed="${f.profile === p ? 'true' : 'false'}">${p}</button>`).join('')}
            </div>
          </div>
          <div class="row row--stack">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <div class="row-main">
                <span class="row-label">冲突处理策略</span>
                <span class="row-desc">智能选优：保留步数更多/更新端，失败方归档到 sync-trash/；手动确认：暂存等你对比决定；自动分叉：生成 [冲突副本]。</span>
              </div>
              <div class="segmented" role="group" aria-label="冲突处理策略">
                ${[['keep-winner', '智能选优'], ['manual', '手动确认'], ['fork', '自动分叉']].map(([v, label]) => `<button class="seg-btn" type="button" data-set-policy="${v}" aria-pressed="${(f.conflictPolicy || 'keep-winner') === v ? 'true' : 'false'}">${label}</button>`).join('')}
              </div>
            </div>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">并发数</span></div>
            <input class="input input--narrow tabular" type="number" min="1" max="8" id="cfg-concurrency" value="${esc(f.concurrency ?? 4)}" aria-label="并发数">
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">WAL 静默阈值（秒）</span><span class="row-desc">在此时间内有写入的会话将被跳过或暂存</span></div>
            <input class="input input--narrow tabular" type="number" min="0" max="600" id="cfg-wal" value="${esc(f.walQuietSec ?? 15)}" aria-label="WAL 静默阈值">
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">sync-trash 保留天数</span></div>
            <input class="input input--narrow tabular" type="number" min="1" max="365" id="cfg-trash" value="${esc(f.trashRetentionDays ?? 7)}" aria-label="sync-trash 保留天数">
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">sync-trash 容量上限（MB）</span><span class="row-desc">超过上限后自动清理最旧的可回收条目（保护待恢复日志）</span></div>
            <input class="input input--narrow tabular" type="number" min="64" max="8192" id="cfg-trash-mb" value="${esc(f.maxTrashMb ?? 512)}" aria-label="sync-trash 容量上限">
          </div>
        </div>
      </section>

      ${renderUpdateSection()}

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">环境诊断</h2>
          <button class="btn btn--sm" type="button" data-action="refresh-dash">重新检测</button>
        </div>
        <div class="group">
          <div class="row"><div class="row-main"><span class="row-label">Node.js</span></div><span class="pill pill--ok"><span class="pill-dot"></span>${esc(doc?.nodeVersion || 'unknown')}</span></div>
          <div class="row"><div class="row-main"><span class="row-label">SQLite 在线快照</span></div><span class="pill ${doc?.sqlite?.nodeSqliteBackup ? 'pill--ok' : 'pill--warn'}"><span class="pill-dot"></span>${doc?.sqlite?.nodeSqliteBackup ? 'node:sqlite' : '回退模式'}</span></div>
          <div class="row"><div class="row-main"><span class="row-label">rclone</span></div><span class="pill ${doc?.rclone?.found ? 'pill--ok' : 'pill--warn'}"><span class="pill-dot"></span>${doc?.rclone?.found ? esc(doc.rclone.version) : '未找到'}</span></div>
          <div class="row"><div class="row-main"><span class="row-label">远端连通性</span>${doc?.remoteCheck?.reason ? `<span class="row-desc">${esc(doc.remoteCheck.reason)}</span>` : ''}</div><span class="pill ${doc?.remoteCheck?.ok ? 'pill--ok' : 'pill--err'}"><span class="pill-dot"></span>${doc?.remoteCheck?.ok ? '正常' : '异常'}</span></div>
          <div class="row"><div class="row-main"><span class="row-label">待恢复意图日志</span></div><span class="pill ${(doc?.pendingJournals || 0) === 0 ? 'pill--ok' : 'pill--warn'}"><span class="pill-dot"></span>${doc?.pendingJournals ?? 0} 条</span></div>
        </div>
      </section>
    `;
  }

  function render() {
    let body = '';
    if (state.loading && !state.dashboard) {
      body = `
        <div class="page-header"><h1 class="page-title">同步总览</h1></div>
        <div class="group">
          <div class="row"><div class="skeleton" style="width:45%"></div></div>
          <div class="row"><div class="skeleton" style="width:72%"></div></div>
          <div class="row"><div class="skeleton" style="width:55%"></div></div>
        </div>
      `;
    } else if (state.error && !state.dashboard) {
      body = `
        <div class="page-header"><h1 class="page-title">Chat Sync</h1></div>
        <div class="banner banner--err">
          <div class="banner-lead">${icon('alert', 16)}<span>读取状态失败：${esc(state.error)}</span></div>
          <button class="btn btn--sm" type="button" data-action="refresh-dash">重试</button>
        </div>
      `;
    } else if (state.view === 'peek') {
      body = renderPeek();
    } else if (state.view === 'conflicts') {
      body = renderConflicts();
    } else if (state.view === 'paths') {
      body = renderPaths();
    } else if (state.view === 'settings') {
      body = renderSettings();
    } else {
      body = renderOverview();
    }

    root.innerHTML = `
      <div class="shell">
        ${renderSidebar()}
        <main class="main"><div class="view">${body}</div></main>
      </div>
      ${renderCompareDialog()}
      ${renderConfirmDialog()}
    `;
    bindEvents();
  }

  function bindEvents() {
    root.querySelectorAll('[data-nav]').forEach((el) => {
      el.addEventListener('click', () => {
        const next = el.getAttribute('data-nav');
        if (!next) return;
        state.view = next;
        state.notice = null;
        render();
        if (next === 'peek' && !state.convs.length && !state.convsLoading) loadConversations();
        if (next === 'conflicts' && !state.conflictsLoaded) loadConflicts();
        if (next === 'paths' && !state.paths && !state.pathsLoading) loadPaths(true);
      });
    });

    root.querySelector('[data-dismiss-notice]')?.addEventListener('click', () => { state.notice = null; render(); });
    root.querySelector('[data-action="refresh-dash"]')?.addEventListener('click', () => refreshDashboard(false));
    root.querySelector('[data-action="refresh-convs"]')?.addEventListener('click', () => loadConversations());
    root.querySelector('[data-action="refresh-conflicts"]')?.addEventListener('click', () => loadConflicts());
    root.querySelector('[data-action="apply-staged"]')?.addEventListener('click', () => applyAllStaged());
    root.querySelector('[data-action="discover-git"]')?.addEventListener('click', () => loadPaths(true));
    root.querySelector('[data-action="clear-lock"]')?.addEventListener('click', () => clearActiveLock());
    root.querySelector('[data-action="check-update"]')?.addEventListener('click', () => checkUpdate(true));
    root.querySelectorAll('[data-open-url]').forEach((el) => {
      el.addEventListener('click', () => bridge?.openLink(el.getAttribute('data-open-url')));
    });
    root.querySelectorAll('[data-copy-update]').forEach((el) => {
      el.addEventListener('click', () => copyUpdateCommand(el.getAttribute('data-copy-update') || ''));
    });

    root.querySelectorAll('[data-sync-job]').forEach((el) => {
      el.addEventListener('click', () => {
        const [mode, dryStr] = el.getAttribute('data-sync-job').split(':');
        startSyncJob(mode, dryStr === 'true');
      });
    });

    root.querySelectorAll('[data-peek-cid]').forEach((el) => {
      el.addEventListener('click', () => loadPeek(el.getAttribute('data-peek-cid')));
    });
    root.querySelectorAll('[data-jump-peek]').forEach((el) => {
      el.addEventListener('click', () => {
        const cid = el.getAttribute('data-jump-peek');
        state.view = 'peek';
        loadConversations();
        loadPeek(cid);
      });
    });

    const searchInput = document.getElementById('sync-search');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        state.search = e.target.value;
        const pos = e.target.selectionStart;
        render();
        const next = document.getElementById('sync-search');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      });
    }

    root.querySelectorAll('[data-rm-map]').forEach((el) => {
      el.addEventListener('click', () => mutatePath({ action: 'remove', key: el.getAttribute('data-rm-map') }));
    });
    root.querySelector('[data-action="add-map"]')?.addEventListener('click', () => {
      const k = document.getElementById('new-map-key')?.value.trim();
      const p = document.getElementById('new-map-path')?.value.trim();
      if (!k || !p) { setNotice('warn', '请同时填写映射键名和本机路径。'); return; }
      mutatePath({ action: 'set', key: k, localPath: p });
    });
    root.querySelector('[data-action="add-git-root"]')?.addEventListener('click', () => {
      const dir = document.getElementById('new-git-root')?.value.trim();
      if (!dir) { setNotice('warn', '请填写 Git 扫描目录路径。'); return; }
      mutatePath({ action: 'add-git-root', dir });
    });

    root.querySelector('[data-schedule-toggle]')?.addEventListener('click', (e) => {
      const action = e.currentTarget.getAttribute('data-schedule-toggle');
      manageSchedule(action, 15);
    });
    root.querySelectorAll('[data-set-interval]').forEach((el) => {
      el.addEventListener('click', () => manageSchedule('install', Number(el.getAttribute('data-set-interval')) || 15));
    });

    root.querySelectorAll('[data-set-profile]').forEach((el) => {
      el.addEventListener('click', () => {
        state.form = { ...state.form, profile: el.getAttribute('data-set-profile') };
        render();
      });
    });

    root.querySelectorAll('[data-set-policy]').forEach((el) => {
      el.addEventListener('click', () => {
        state.form = { ...state.form, conflictPolicy: el.getAttribute('data-set-policy') };
        render();
      });
    });

    root.querySelectorAll('[data-compare-staged]').forEach((el) => {
      el.addEventListener('click', () => openCompare({ kind: 'staged', cid: el.getAttribute('data-compare-staged') }));
    });
    root.querySelectorAll('[data-compare-fork]').forEach((el) => {
      el.addEventListener('click', () => openCompare({
        kind: 'fork',
        forkCid: el.getAttribute('data-compare-fork'),
        originalCid: el.getAttribute('data-orig') || null,
      }));
    });
    root.querySelectorAll('[data-resolve-fork]').forEach((el) => {
      el.addEventListener('click', () => {
        const [action, forkCid] = (el.getAttribute('data-resolve-fork') || '').split(':');
        const originalCid = el.getAttribute('data-orig') || undefined;
        const title = el.getAttribute('data-title') || forkCid;
        if (action === 'keep-both') {
          requestResolveAction({
            skipConfirm: true,
            payload: { kind: 'fork', forkCid, originalCid, action },
            successText: `已将「${title}」转为独立分支。`,
          });
        } else if (action === 'keep-original') {
          requestResolveAction({
            title: '确认保留主会话？',
            message: `冲突副本「${title}」会被移动到 sync-trash/ 归档并从侧边栏移除（同时尝试向远端推送删除墓碑）。后续可在冲突历史里随时恢复为新会话。`,
            confirmLabel: '归档副本',
            payload: { kind: 'fork', forkCid, originalCid, action },
            successText: `已归档冲突副本「${title}」。`,
          });
        } else if (action === 'use-fork') {
          requestResolveAction({
            title: '确认改用副本覆盖主会话？',
            message: `原主会话和「${title}」都会先备份到 sync-trash/，再用副本内容替换主会话并归档副本。`,
            confirmLabel: '改用副本',
            payload: { kind: 'fork', forkCid, originalCid, action },
            successText: `已用「${title}」替换主会话。`,
          });
        }
      });
    });
    root.querySelectorAll('[data-resolve-staged]').forEach((el) => {
      el.addEventListener('click', () => {
        const [choice, cid] = (el.getAttribute('data-resolve-staged') || '').split(':');
        const title = el.getAttribute('data-title') || cid;
        if (choice === 'fork') {
          requestResolveAction({
            skipConfirm: true,
            payload: { kind: 'staged', cid, choice },
            successText: `已为「${title}」保留双份（原分支克隆为冲突副本）。`,
          });
        } else if (choice === 'keep-local') {
          requestResolveAction({
            title: '确认保留本地版本？',
            message: `远端暂存版本「${title}」会先归档到 sync-trash/，本地版本会推送覆盖远端。`,
            confirmLabel: '保留本地',
            payload: { kind: 'staged', cid, choice },
            successText: `已保留本地版本「${title}」。`,
          });
        } else if (choice === 'use-remote') {
          requestResolveAction({
            title: '确认使用远端版本？',
            message: `本地会话「${title}」会先备份到 sync-trash/，再用远端暂存版本覆盖本地。`,
            confirmLabel: '使用远端',
            payload: { kind: 'staged', cid, choice },
            successText: `已应用远端版本「${title}」。`,
          });
        }
      });
    });
    root.querySelectorAll('[data-restore-trash]').forEach((el) => {
      el.addEventListener('click', () => {
        const trashPath = el.getAttribute('data-restore-trash');
        requestResolveAction({
          skipConfirm: true,
          payload: { kind: 'restore', trashPath },
          successText: '已从回收站恢复为新会话（前缀 [已恢复分支]）。',
        });
      });
    });

    const compareDlg = document.getElementById('compare-dialog');
    if (compareDlg && typeof compareDlg.showModal === 'function' && !compareDlg.open) {
      compareDlg.showModal();
      compareDlg.addEventListener('cancel', (e) => {
        e.preventDefault();
        state.compareOpen = false;
        state.compareData = null;
        render();
      });
    }
    root.querySelectorAll('[data-close-compare]').forEach((el) => {
      el.addEventListener('click', () => {
        state.compareOpen = false;
        state.compareData = null;
        render();
      });
    });

    const confirmDlg = document.getElementById('resolve-confirm-dialog');
    if (confirmDlg && typeof confirmDlg.showModal === 'function' && !confirmDlg.open) {
      confirmDlg.showModal();
      confirmDlg.addEventListener('cancel', (e) => {
        e.preventDefault();
        state.confirmState = null;
        render();
      });
    }
    root.querySelectorAll('[data-cancel-confirm]').forEach((el) => {
      el.addEventListener('click', () => {
        state.confirmState = null;
        render();
      });
    });
    root.querySelector('[data-exec-confirm]')?.addEventListener('click', () => {
      if (state.confirmState) executeResolve(state.confirmState.payload, state.confirmState.successText);
    });

    const syncInputs = () => {
      const r = document.getElementById('cfg-remote'); if (r) state.form.remote = r.value;
      const d = document.getElementById('cfg-device'); if (d) state.form.deviceName = d.value;
      const c = document.getElementById('cfg-concurrency'); if (c) state.form.concurrency = Number(c.value) || 4;
      const w = document.getElementById('cfg-wal'); if (w) state.form.walQuietSec = Number(w.value) || 15;
      const t = document.getElementById('cfg-trash'); if (t) state.form.trashRetentionDays = Number(t.value) || 7;
      const tm = document.getElementById('cfg-trash-mb'); if (tm) state.form.maxTrashMb = Number(tm.value) || 512;
      const h = document.getElementById('cfg-hook'); if (h) state.form.autoHook = h.checked;
      const hm = document.getElementById('cfg-hook-min'); if (hm) state.form.hookMinIntervalMin = Number(hm.value) || 5;
    };
    ['cfg-remote', 'cfg-device', 'cfg-concurrency', 'cfg-wal', 'cfg-trash', 'cfg-trash-mb', 'cfg-hook', 'cfg-hook-min'].forEach((id) => {
      document.getElementById(id)?.addEventListener('change', syncInputs);
    });
    root.querySelector('[data-action="save-config"]')?.addEventListener('click', () => {
      syncInputs();
      saveConfigForm();
    });
  }

  render();

  createMcpBridge({
    name: 'Chat Sync',
    version: '0.2.1',
    onInitialData: (data) => {
      state.dashboard = data;
      if (data?.updateInfo) state.updateInfo = data.updateInfo;
      syncFormFromConfig(data?.config);
      if (data?.activeJob) {
        state.job = { ...state.job, ...data.activeJob };
        if (data.activeJob.running) schedulePoll();
      }
      state.loading = false;
      render();
      maybeAutoCheckUpdate();
    },
  }).then((b) => {
    bridge = b;
    if (!state.dashboard) refreshDashboard(false);
    else maybeAutoCheckUpdate();
  }).catch((err) => {
    state.loading = false;
    state.error = err.message || String(err);
    render();
  });
}

init();
