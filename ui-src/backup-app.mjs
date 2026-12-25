import { icon } from './icons.mjs';
import { createMcpBridge } from './mcp-bridge.mjs';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBytes(n) {
  const num = Number(n || 0);
  if (!num) return '0 B';
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / 1024 / 1024).toFixed(1)} MB`;
  return `${(num / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(iso) {
  if (!iso) return '尚未备份';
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
    remote: null,
    remoteLoading: false,
    remoteError: null,
    search: '',
    job: { running: false, id: null, kind: null, startedAt: null, result: null, error: null },
    mdPreview: null,
    confirmRestore: null,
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
      profile: cfg.profile || 'core',
      concurrency: cfg.concurrency ?? 4,
      keepSnapshots: cfg.keepSnapshots ?? 30,
      maxBrainFileMb: cfg.maxBrainFileMb ?? 50,
      exportMarkdown: Boolean(cfg.exportMarkdown ?? true),
      deviceName: cfg.deviceName || '',
      autoHook: Boolean(cfg.autoHook),
      hookMinIntervalMin: cfg.hookMinIntervalMin ?? 15,
    };
  }

  async function refreshDashboard(silent = false) {
    if (!silent) {
      state.loading = true;
      state.error = null;
      render();
    }
    try {
      const data = await bridge.callTool('backup_dashboard_state', {});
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

  async function loadRemote() {
    state.remoteLoading = true;
    state.remoteError = null;
    render();
    try {
      state.remote = await bridge.callTool('backup_list_remote', {});
    } catch (err) {
      state.remoteError = err.message || String(err);
    } finally {
      state.remoteLoading = false;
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
        const res = await bridge.callTool('backup_job_status', { jobId: state.job.id });
        state.job = { ...state.job, ...res };
        if (res.running) {
          render();
          schedulePoll();
        } else {
          if (res.error) setNotice('err', `任务失败：${res.error}`);
          else if (res.result) {
            const r = res.result;
            const prefix = r.dryRun ? '试运行完成' : '备份完成';
            setNotice(
              r.errors?.length ? 'warn' : 'ok',
              `${prefix}：扫描 ${r.scanned}，上传 ${r.uploaded}，未变 ${r.skippedUnchanged}，报错 ${r.errors?.length || 0}（${fmtBytes(r.dryRun ? r.approxUploadBytes : r.actualUploadBytes)}）。`,
            );
          } else if (res.external) {
            setNotice('ok', '后台备份已完成，状态已刷新。');
          }
          await refreshDashboard(true);
          if (state.view === 'snapshots') await loadRemote();
        }
      } catch (err) {
        state.job.running = false;
        setNotice('err', `读取任务状态失败：${err.message}`);
      }
    }, 1500);
  }

  async function startBackupJob(dryRun) {
    if (state.startingJob || state.job.running) return;
    state.startingJob = true;
    state.notice = null;
    render();
    try {
      const res = await bridge.callTool('backup_start_job', { dryRun });
      state.job = {
        running: true,
        id: res.jobId,
        kind: dryRun ? 'dry-run' : 'backup',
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
      setNotice('err', `无法启动备份：${err.message}`);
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
      const res = await bridge.callTool('backup_clear_lock', { force: true });
      if (res.action === 'abort-requested') {
        setNotice('info', '已请求停止当前备份任务，正在安全收尾…');
      } else if (res.cleared) {
        state.job = { running: false, id: null, kind: null, external: false, source: null, pid: null, startedAt: null, result: null, error: null };
        setNotice('ok', res.killedPid ? `已停止后台备份进程（PID ${res.killedPid}）并释放锁。` : '已清理残留备份锁。');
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

  async function runRestoreAction({ conversationId, snapshotId, overwrite, dryRun }) {
    try {
      const res = await bridge.callTool('backup_restore', {
        conversationId,
        snapshotId,
        overwrite,
        dryRun,
      });
      if (res.errors?.length) {
        setNotice('warn', `还原完成但有 ${res.errors.length} 个错误：${res.errors[0].error || '请查看详情'}`);
      } else {
        setNotice('ok', `${dryRun ? '试运行还原' : '还原'}完成：目标 ${res.totalTargets}，处理 ${res.restored}，跳过已存在 ${res.skipped}。`);
      }
      state.confirmRestore = null;
      await refreshDashboard(true);
    } catch (err) {
      setNotice('err', `还原失败：${err.message}`);
    }
  }

  async function previewMarkdown(conversationId) {
    try {
      const res = await bridge.callTool('backup_export_markdown', { conversationId });
      state.mdPreview = res;
      render();
      const dlg = document.getElementById('md-dialog');
      if (dlg && !dlg.open) dlg.showModal();
    } catch (err) {
      setNotice('err', `导出 Markdown 失败：${err.message}`);
    }
  }

  async function saveConfigForm(patchOverride) {
    state.savingForm = true;
    render();
    try {
      const payload = patchOverride || {
        remote: state.form.remote.trim(),
        profile: state.form.profile,
        concurrency: Number(state.form.concurrency) || 4,
        keepSnapshots: Number(state.form.keepSnapshots) || 30,
        maxBrainFileMb: Number(state.form.maxBrainFileMb) || 0,
        exportMarkdown: Boolean(state.form.exportMarkdown),
        deviceName: state.form.deviceName.trim(),
        autoHook: Boolean(state.form.autoHook),
        hookMinIntervalMin: Number(state.form.hookMinIntervalMin) || 15,
      };
      const updated = await bridge.callTool('backup_update_config', payload);
      state.dashboard = { ...state.dashboard, config: updated.config, configured: Boolean(updated.config?.remote) };
      syncFormFromConfig(updated.config);
      setNotice('ok', '配置已保存。');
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
      await bridge.callTool('backup_manage_schedule', { action, intervalMin });
      setNotice('ok', action === 'install' ? `已启用每 ${intervalMin} 分钟定时备份。` : '已停用定时备份。');
      await refreshDashboard(true);
    } catch (err) {
      setNotice('err', `定时任务操作失败：${err.message}`);
    } finally {
      state.scheduleBusy = false;
      render();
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
      const res = await bridge.callTool('backup_check_update', { force });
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
      return `<span class="pill pill--accent"><span class="pill-dot"></span>${state.job.kind === 'dry-run' ? '试运行中' : '备份中'}</span>`;
    }
    if (!d) return `<span class="pill pill--idle"><span class="pill-dot"></span>连接中</span>`;
    if (!d.configured) return `<span class="pill pill--warn"><span class="pill-dot"></span>未配置</span>`;
    if (d.doctor?.remoteCheck?.ok) return `<span class="pill pill--ok"><span class="pill-dot"></span>已连接</span>`;
    return `<span class="pill pill--err"><span class="pill-dot"></span>远端异常</span>`;
  }

  function renderSidebar() {
    const items = [
      { id: 'overview', label: '总览', ic: 'home' },
      { id: 'snapshots', label: '快照与还原', ic: 'archive' },
      { id: 'schedule', label: '自动备份', ic: 'clock' },
      { id: 'settings', label: '配置与诊断', ic: 'settings' },
    ];
    const d = state.dashboard;
    return `
      <aside class="sidebar" aria-label="Chat Backup 导航">
        <div class="brand">
          <div class="brand-id">
            <span class="brand-mark">${icon('cloud', 15)}</span>
            <span class="brand-title">Chat Backup</span>
          </div>
          ${renderStatusPill()}
        </div>
        <nav class="nav-list">
          ${items.map((it) => `
            <button class="nav-item" type="button" data-nav="${it.id}" ${state.view === it.id ? 'aria-current="page"' : ''}>
              ${icon(it.ic, 15)}
              <span>${it.label}</span>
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
    const ic = state.notice.kind === 'ok' ? 'check' : state.notice.kind === 'err' ? 'alert' : 'alert';
    return `
      <div class="banner banner--${state.notice.kind}" role="status">
        <div class="banner-lead">${icon(ic, 16)}<span>${esc(state.notice.text)}</span></div>
        <button class="icon-btn" type="button" data-dismiss-notice aria-label="关闭提示">${icon('x', 14)}</button>
      </div>
    `;
  }

  function renderOverview() {
    const d = state.dashboard;
    const snapCount = d?.snapshotCount ?? d?.recentSnapshots?.length ?? 0;
    const localCount = d?.localConversations ?? 0;
    const trackedCount = d?.trackedConversations ?? 0;
    const busy = state.job.running || state.startingJob;

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">备份总览</h1>
          <p class="page-subtitle">单向增量快照至 ${esc(d?.config?.remote || '未配置的远端目录')} · SQLite 在线备份并自动做完整性校验。</p>
        </div>
        <div class="header-actions">
          <button class="btn" type="button" data-action="dry-run" ${busy || !d?.configured ? 'disabled' : ''}>${icon('eye', 14)}试运行</button>
          <button class="btn btn--primary" type="button" data-action="backup-now" ${busy || !d?.configured ? 'disabled' : ''}>${icon('upload', 14)}${busy ? '正在备份…' : '立即备份'}</button>
        </div>
      </div>

      ${renderNotice()}
      ${renderUpdateBanner()}

      ${state.job.running ? `
        <div class="group">
          <div class="row row--stack">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;flex-wrap:wrap">
              <div class="row-main">
                <span class="row-label">${state.job.external ? '后台自动备份正在运行…' : (state.job.kind === 'dry-run' ? '正在扫描需要备份的会话…' : '正在打包并增量上传至远端…')}</span>
                <span class="row-desc tabular">${state.job.external ? `来源：${fmtJobSource(state.job.source)}${state.job.pid ? ` · PID ${state.job.pid}` : ''} · 开始于 ${fmtTime(state.job.startedAt)}，完成后自动刷新。` : `开始于 ${fmtTime(state.job.startedAt)}，可放心切换标签页，任务将在后台继续运行。`}</span>
              </div>
              <button class="btn btn--sm" type="button" data-action="clear-lock" ${state.clearingLock ? 'disabled' : ''}>${state.clearingLock ? '处理中…' : '停止 / 解除锁'}</button>
            </div>
            <div class="progress-track"><div class="progress-bar"></div></div>
          </div>
        </div>
      ` : ''}

      <div class="summary-strip summary-strip--4" role="region" aria-label="备份统计">
        <div class="strip-cell">
          <span class="strip-label">本地会话</span>
          <span class="strip-value">${localCount}</span>
        </div>
        <div class="strip-cell">
          <span class="strip-label">已备份</span>
          <span class="strip-value">${trackedCount}</span>
        </div>
        <div class="strip-cell">
          <span class="strip-label">远端快照</span>
          <span class="strip-value">${snapCount}</span>
        </div>
        <div class="strip-cell">
          <span class="strip-label">最近备份</span>
          <span class="strip-value strip-value--sm">${fmtTime(d?.lastBackupAt)}</span>
        </div>
      </div>

      ${!d?.configured ? `
        <div class="banner banner--warn">
          <div class="banner-lead">${icon('alert', 16)}<span>尚未配置远端目标。前往「配置与诊断」填写 rclone 地址（如 gdrive:AGY-Chat-Backup）或本地目录。</span></div>
          <button class="btn btn--sm" type="button" data-nav="settings">去配置</button>
        </div>
      ` : ''}

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">当前策略</h2>
          <button class="btn btn--sm" type="button" data-nav="settings">调整</button>
        </div>
        <div class="group">
          <div class="row">
            <div class="row-main"><span class="row-label">备份档位</span><span class="row-desc">core 跳过 scratch 和浏览器缓存，只保留正文、上传文件和关键产物</span></div>
            <span class="pill pill--idle">${esc(d?.config?.profile || 'core')}</span>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">并发与保留</span><span class="row-desc">最多保留最近 ${d?.config?.keepSnapshots ?? 30} 份快照，自动清理未被引用的旧版本</span></div>
            <span class="row-value tabular">${d?.config?.concurrency ?? 4} 并发 · 留 ${d?.config?.keepSnapshots ?? 30} 份</span>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">定时备份</span><span class="row-desc">${d?.schedule?.loaded || d?.schedule?.registered || d?.schedule?.active ? '系统后台计划任务已加载' : '尚未启用后台定时任务'}</span></div>
            <span class="pill ${d?.schedule?.loaded || d?.schedule?.registered || d?.schedule?.active ? 'pill--ok' : 'pill--idle'}"><span class="pill-dot"></span>${d?.schedule?.loaded || d?.schedule?.registered || d?.schedule?.active ? '运行中' : '未启用'}</span>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">会话结束自动备份（Stop Hook）</span><span class="row-desc">每 ${d?.config?.hookMinIntervalMin ?? 15} 分钟最多防抖触发一次</span></div>
            <span class="pill ${d?.config?.autoHook ? 'pill--ok' : 'pill--idle'}"><span class="pill-dot"></span>${d?.config?.autoHook ? '已开启' : '已关闭'}</span>
          </div>
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">最近快照</h2>
          <button class="btn btn--sm" type="button" data-nav="snapshots">全部快照与还原</button>
        </div>
        <div class="group">
          ${d?.recentSnapshots?.length ? d.recentSnapshots.slice(0, 5).map((s) => `
            <div class="row">
              <div class="row-main">
                <span class="row-label mono truncate">${esc(s.snapshotId)}</span>
                <span class="row-desc tabular">${esc(s.deviceName || 'host')} · ${esc(s.profile)} · ${s.conversationCount ?? 0} 个会话 · ${fmtTime(s.createdAt)}</span>
              </div>
              <button class="btn btn--sm" type="button" data-restore-snap="${esc(s.snapshotId)}">试运行还原</button>
            </div>
          `).join('') : `
            <div class="empty-state">
              ${icon('archive', 22)}
              <p class="empty-title">暂无快照记录</p>
              <p class="empty-desc">配置好远端目录后点击右上角「立即备份」，首次完成后这里会列出时间点快照。</p>
            </div>
          `}
        </div>
      </section>
    `;
  }

  function renderSnapshots() {
    const rem = state.remote;
    const q = state.search.trim().toLowerCase();
    const convs = (rem?.conversations || []).filter((c) => {
      if (!q) return true;
      return String(c.title || '').toLowerCase().includes(q) || String(c.conversationId || '').toLowerCase().includes(q);
    });

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">快照与还原</h1>
          <p class="page-subtitle">默认安全还原仅补回本地缺失的会话；覆盖还原前会自动备份原文件到 pre-restore-backup/。</p>
        </div>
        <div class="header-actions">
          <button class="btn" type="button" data-action="refresh-remote" ${state.remoteLoading ? 'disabled' : ''}>${icon('sync', 14)}刷新远端</button>
        </div>
      </div>

      ${renderNotice()}

      ${state.remoteError ? `<div class="banner banner--err"><div class="banner-lead">${icon('alert', 16)}<span>读取远端失败：${esc(state.remoteError)}</span></div></div>` : ''}

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">时间点快照</h2>
          <span class="section-meta tabular">${rem?.snapshots?.length || 0} 份</span>
        </div>
        <div class="group">
          ${state.remoteLoading && !rem ? `
            <div class="row"><div class="skeleton" style="width:60%"></div></div>
            <div class="row"><div class="skeleton" style="width:45%"></div></div>
          ` : rem?.snapshots?.length ? rem.snapshots.slice(0, 12).map((s) => `
            <div class="row">
              <div class="row-main">
                <span class="row-label mono truncate">${esc(s.snapshotId)}</span>
                <span class="row-desc tabular">${esc(s.deviceName || 'host')} · ${esc(s.profile)} · ${s.conversationCount} 个会话 · ${fmtTime(s.createdAt)}</span>
              </div>
              <div class="row-value">
                <button class="btn btn--sm" type="button" data-restore-snap="${esc(s.snapshotId)}">试运行</button>
                <button class="btn btn--sm" type="button" data-restore-snap-real="${esc(s.snapshotId)}">补回缺失</button>
              </div>
            </div>
          `).join('') : `
            <div class="empty-state">
              ${icon('archive', 22)}
              <p class="empty-title">远端还没有快照</p>
              <p class="empty-desc">回到总览运行一次备份后再回来查看与还原。</p>
            </div>
          `}
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">远端会话清单</h2>
          <span class="section-meta tabular">显示 ${convs.length} / ${rem?.conversations?.length || 0}</span>
        </div>
        <div class="search-wrap">
          <span class="search-icon">${icon('search', 14)}</span>
          <input class="input" type="search" id="backup-search" placeholder="按标题或 UUID 搜索备份会话" value="${esc(state.search)}" aria-label="搜索备份会话">
        </div>
        <div class="group table-wrap">
          ${convs.length ? `
            <table class="data-table">
              <thead>
                <tr>
                  <th>标题</th>
                  <th>步数</th>
                  <th>体积</th>
                  <th>更新时间</th>
                  <th style="text-align:right">操作</th>
                </tr>
              </thead>
              <tbody>
                ${convs.slice(0, 100).map((c) => `
                  <tr>
                    <td>
                      <div style="font-weight:500">${esc(c.title || c.conversationId)}</div>
                      <div class="row-desc mono">${esc(c.conversationId.slice(0, 13))}…</div>
                    </td>
                    <td class="tabular">${c.stepCount ?? 0}</td>
                    <td class="tabular">${fmtBytes(c.sizeBytes)}</td>
                    <td class="tabular">${fmtTime(c.lastModifiedTime)}</td>
                    <td style="text-align:right;white-space:nowrap">
                      <button class="btn btn--sm" type="button" data-export-md="${esc(c.conversationId)}" title="导出 Markdown">${icon('fileText', 13)}MD</button>
                      <button class="btn btn--sm" type="button" data-restore-id="${esc(c.conversationId)}">还原</button>
                      <button class="btn btn--sm btn--ghost-danger" type="button" data-confirm-overwrite="${esc(c.conversationId)}" data-confirm-title="${esc(c.title || c.conversationId)}">覆盖</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          ` : `
            <div class="empty-state">
              <p class="empty-title">${q ? '没有匹配的会话' : '暂无远端会话'}</p>
              <p class="empty-desc">${q ? '换个关键词试试。' : '点击右上角「刷新远端」拉取最新目录。'}</p>
            </div>
          `}
        </div>
      </section>
    `;
  }

  function renderSchedule() {
    const d = state.dashboard;
    const sched = d?.schedule || {};
    const active = Boolean(sched.loaded || sched.registered || sched.active);
    const intervals = [30, 60, 120, 360];
    const currentInterval = d?.config?.scheduleIntervalMin || 60;

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">自动备份</h1>
          <p class="page-subtitle">支持系统级定时任务（macOS launchd / Windows 计划任务 / Linux systemd）以及对话结束防抖 Hook。</p>
        </div>
      </div>

      ${renderNotice()}

      <section class="section">
        <h2 class="section-title">系统定时任务</h2>
        <div class="group">
          <div class="row">
            <div class="row-main">
              <span class="row-label">定时备份状态</span>
              <span class="row-desc">${esc(sched.platform || 'macos')} · ${active ? '已注册并运行中' : '未启用'}</span>
            </div>
            <button class="btn ${active ? 'btn--ghost-danger' : 'btn--primary'}" type="button" data-schedule-toggle="${active ? 'uninstall' : 'install'}" data-interval="${currentInterval}" ${state.scheduleBusy ? 'disabled' : ''}>
              ${active ? '停用定时' : '启用每 60 分钟'}
            </button>
          </div>
          <div class="row">
            <div class="row-main">
              <span class="row-label">执行周期</span>
              <span class="row-desc">切换周期会直接更新系统定时任务</span>
            </div>
            <div class="segmented" role="group" aria-label="备份周期">
              ${intervals.map((m) => `
                <button class="seg-btn" type="button" data-set-interval="${m}" aria-pressed="${active && currentInterval === m ? 'true' : 'false'}" ${state.scheduleBusy ? 'disabled' : ''}>${m >= 60 ? `${m / 60}小时` : `${m}分`}</button>
              `).join('')}
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <h2 class="section-title">对话结束自动备份（Stop Hook）</h2>
        <div class="group">
          <div class="row">
            <div class="row-main">
              <span class="row-label">启用 Stop Hook</span>
              <span class="row-desc">每轮对话结束后在后台防抖触发一次增量备份，不阻塞界面</span>
            </div>
            <label class="switch">
              <input type="checkbox" id="sched-hook-toggle" ${state.form?.autoHook ? 'checked' : ''} aria-label="启用 Stop Hook">
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="row">
            <div class="row-main">
              <span class="row-label">最小触发间隔（分钟）</span>
              <span class="row-desc">避免连续对话反复拉起上传</span>
            </div>
            <input class="input input--narrow tabular" type="number" min="1" max="1440" id="sched-hook-min" value="${esc(state.form?.hookMinIntervalMin ?? 15)}" aria-label="最小触发间隔">
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end">
          <button class="btn" type="button" data-action="save-hook" ${state.savingForm ? 'disabled' : ''}>保存 Hook 设置</button>
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">最近定时任务日志</h2>
          <button class="btn btn--sm" type="button" data-action="refresh-dash">刷新</button>
        </div>
        <pre class="log-box">${esc(d?.recentLog || '暂无定时任务日志输出（正常静默执行时为空）。')}</pre>
      </section>
    `;
  }

  function renderSettings() {
    const f = state.form || {};
    const doc = state.dashboard?.doctor;

    return `
      <div class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">配置与诊断</h1>
          <p class="page-subtitle">更改保存后立即写入 ${esc(state.dashboard?.configPath || 'config.json')}。</p>
        </div>
        <div class="header-actions">
          <button class="btn btn--primary" type="button" data-action="save-config" ${state.savingForm ? 'disabled' : ''}>${state.savingForm ? '保存中…' : '保存配置'}</button>
        </div>
      </div>

      ${renderNotice()}
      ${renderUpdateBanner()}

      <section class="section">
        <h2 class="section-title">远端与策略</h2>
        <div class="group">
          <div class="row row--stack">
            <div class="row-main">
              <span class="row-label">远端路径（rclone 或 local:）</span>
              <span class="row-desc">例如 gdrive:AGY-Chat-Backup，请不要与 Chat Sync 共用同一目录</span>
            </div>
            <input class="input mono" type="text" id="cfg-remote" value="${esc(f.remote || '')}" placeholder="gdrive:AGY-Chat-Backup" aria-label="远端路径">
          </div>
          <div class="row">
            <div class="row-main">
              <span class="row-label">设备名称</span>
              <span class="row-desc">标记在快照元数据中，方便区分多台设备</span>
            </div>
            <input class="input input--medium" type="text" id="cfg-device" value="${esc(f.deviceName || '')}" aria-label="设备名称">
          </div>
          <div class="row">
            <div class="row-main">
              <span class="row-label">备份档位</span>
              <span class="row-desc">core 默认跳过 scratch 与浏览器临时目录</span>
            </div>
            <div class="segmented" role="group" aria-label="备份档位">
              ${['core', 'standard', 'full'].map((p) => `
                <button class="seg-btn" type="button" data-set-profile="${p}" aria-pressed="${f.profile === p ? 'true' : 'false'}">${p}</button>
              `).join('')}
            </div>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">并发上传数</span><span class="row-desc">建议 3–4（1 至 8）</span></div>
            <input class="input input--narrow tabular" type="number" min="1" max="8" id="cfg-concurrency" value="${esc(f.concurrency ?? 4)}" aria-label="并发上传数">
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">快照保留份数</span><span class="row-desc">超过后自动清理未被任何保留快照引用的旧版本</span></div>
            <input class="input input--narrow tabular" type="number" min="1" max="365" id="cfg-keep" value="${esc(f.keepSnapshots ?? 30)}" aria-label="快照保留份数">
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">单附件上限（MB）</span><span class="row-desc">0 表示不限制；核心对话数据库不受此限制</span></div>
            <input class="input input--narrow tabular" type="number" min="0" max="2048" id="cfg-max-mb" value="${esc(f.maxBrainFileMb ?? 50)}" aria-label="单附件上限">
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">同时导出可读 Markdown</span><span class="row-desc">方便以后脱离客户端直接阅读历史记录</span></div>
            <label class="switch">
              <input type="checkbox" id="cfg-md" ${f.exportMarkdown ? 'checked' : ''} aria-label="同时导出可读 Markdown">
              <span class="switch-track"></span>
            </label>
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
          <div class="row">
            <div class="row-main"><span class="row-label">Node.js 运行时</span></div>
            <span class="pill pill--ok"><span class="pill-dot"></span>${esc(doc?.nodeVersion || 'unknown')}</span>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">SQLite 在线备份</span></div>
            <span class="pill ${doc?.sqlite?.nodeSqliteBackup || doc?.sqlite?.sqlite3Cli || doc?.sqlite?.python3 ? 'pill--ok' : 'pill--err'}"><span class="pill-dot"></span>${doc?.sqlite?.nodeSqliteBackup ? 'node:sqlite 原生支持' : doc?.sqlite?.sqlite3Cli ? 'sqlite3 CLI' : doc?.sqlite?.python3 ? 'python3 回退' : '不可用'}</span>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">rclone</span></div>
            <span class="pill ${doc?.rclone?.found ? 'pill--ok' : 'pill--warn'}"><span class="pill-dot"></span>${doc?.rclone?.found ? esc(doc.rclone.version) : '未找到'}</span>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">远端连通性</span>${doc?.remoteCheck?.reason ? `<span class="row-desc">${esc(doc.remoteCheck.reason)}</span>` : ''}</div>
            <span class="pill ${doc?.remoteCheck?.ok ? 'pill--ok' : 'pill--err'}"><span class="pill-dot"></span>${doc?.remoteCheck?.ok ? '正常' : '异常'}</span>
          </div>
          <div class="row">
            <div class="row-main"><span class="row-label">AGY 数据目录</span><span class="row-desc mono">${esc(doc?.agyDataDir || '')}</span></div>
            <span class="row-value tabular">${doc?.localConversations ?? 0} 个会话</span>
          </div>
        </div>
      </section>
    `;
  }

  function renderDialogs() {
    const cr = state.confirmRestore;
    const md = state.mdPreview;
    return `
      <dialog class="sheet" id="confirm-dialog">
        <div class="sheet-head">
          <h3 class="sheet-title">确认覆盖还原</h3>
          <button class="icon-btn" type="button" data-close-dialog="confirm-dialog" aria-label="关闭">${icon('x', 15)}</button>
        </div>
        <div class="sheet-body">
          <p style="margin-top:0">将用远端备份覆盖本地会话 <strong>${esc(cr?.title || '')}</strong>（<span class="mono">${esc((cr?.cid || '').slice(0, 13))}…</span>）。</p>
          <p style="margin-bottom:0;color:var(--label-2)">原本地数据库与附件会自动保存到 <code>pre-restore-backup/</code>，确认该会话当前未在编辑中再继续。</p>
        </div>
        <div class="sheet-foot">
          <button class="btn" type="button" data-close-dialog="confirm-dialog">取消</button>
          <button class="btn btn--danger" type="button" data-exec-overwrite>确认覆盖还原</button>
        </div>
      </dialog>

      <dialog class="sheet sheet--wide" id="md-dialog">
        <div class="sheet-head">
          <h3 class="sheet-title">Markdown 预览</h3>
          <button class="icon-btn" type="button" data-close-dialog="md-dialog" aria-label="关闭">${icon('x', 15)}</button>
        </div>
        <div class="sheet-body">
          ${md?.outPath ? `<p class="row-desc mono" style="margin-top:0">已导出：${esc(md.outPath)}</p>` : ''}
          <pre class="log-box" style="max-height:48vh">${esc(md?.markdown || '')}</pre>
        </div>
        <div class="sheet-foot">
          <button class="btn btn--primary" type="button" data-close-dialog="md-dialog">完成</button>
        </div>
      </dialog>
    `;
  }

  function render() {
    let body = '';
    if (state.loading && !state.dashboard) {
      body = `
        <div class="page-header"><h1 class="page-title">备份总览</h1></div>
        <div class="group">
          <div class="row"><div class="skeleton" style="width:45%"></div></div>
          <div class="row"><div class="skeleton" style="width:72%"></div></div>
          <div class="row"><div class="skeleton" style="width:55%"></div></div>
        </div>
      `;
    } else if (state.error && !state.dashboard) {
      body = `
        <div class="page-header"><h1 class="page-title">Chat Backup</h1></div>
        <div class="banner banner--err">
          <div class="banner-lead">${icon('alert', 16)}<span>读取状态失败：${esc(state.error)}</span></div>
          <button class="btn btn--sm" type="button" data-action="refresh-dash">重试</button>
        </div>
      `;
    } else if (state.view === 'snapshots') {
      body = renderSnapshots();
    } else if (state.view === 'schedule') {
      body = renderSchedule();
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
      ${renderDialogs()}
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
        if (next === 'snapshots' && !state.remote && !state.remoteLoading) loadRemote();
      });
    });

    root.querySelector('[data-dismiss-notice]')?.addEventListener('click', () => {
      state.notice = null;
      render();
    });

    root.querySelector('[data-action="backup-now"]')?.addEventListener('click', () => startBackupJob(false));
    root.querySelector('[data-action="dry-run"]')?.addEventListener('click', () => startBackupJob(true));
    root.querySelector('[data-action="clear-lock"]')?.addEventListener('click', () => clearActiveLock());
    root.querySelector('[data-action="refresh-dash"]')?.addEventListener('click', () => refreshDashboard(false));
    root.querySelector('[data-action="refresh-remote"]')?.addEventListener('click', () => loadRemote());
    root.querySelector('[data-action="check-update"]')?.addEventListener('click', () => checkUpdate(true));
    root.querySelectorAll('[data-open-url]').forEach((el) => {
      el.addEventListener('click', () => bridge?.openLink(el.getAttribute('data-open-url')));
    });
    root.querySelectorAll('[data-copy-update]').forEach((el) => {
      el.addEventListener('click', () => copyUpdateCommand(el.getAttribute('data-copy-update') || ''));
    });

    root.querySelectorAll('[data-restore-snap]').forEach((el) => {
      el.addEventListener('click', () => runRestoreAction({ snapshotId: el.getAttribute('data-restore-snap'), dryRun: true, overwrite: false }));
    });
    root.querySelectorAll('[data-restore-snap-real]').forEach((el) => {
      el.addEventListener('click', () => runRestoreAction({ snapshotId: el.getAttribute('data-restore-snap-real'), dryRun: false, overwrite: false }));
    });
    root.querySelectorAll('[data-restore-id]').forEach((el) => {
      el.addEventListener('click', () => runRestoreAction({ conversationId: el.getAttribute('data-restore-id'), dryRun: false, overwrite: false }));
    });
    root.querySelectorAll('[data-export-md]').forEach((el) => {
      el.addEventListener('click', () => previewMarkdown(el.getAttribute('data-export-md')));
    });
    root.querySelectorAll('[data-confirm-overwrite]').forEach((el) => {
      el.addEventListener('click', () => {
        state.confirmRestore = { cid: el.getAttribute('data-confirm-overwrite'), title: el.getAttribute('data-confirm-title') };
        render();
        const dlg = document.getElementById('confirm-dialog');
        if (dlg && !dlg.open) dlg.showModal();
      });
    });
    root.querySelector('[data-exec-overwrite]')?.addEventListener('click', () => {
      const cr = state.confirmRestore;
      if (cr) runRestoreAction({ conversationId: cr.cid, overwrite: true, dryRun: false });
    });

    root.querySelectorAll('[data-close-dialog]').forEach((el) => {
      el.addEventListener('click', () => {
        const dlg = document.getElementById(el.getAttribute('data-close-dialog'));
        dlg?.close();
      });
    });

    const searchInput = document.getElementById('backup-search');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        state.search = e.target.value;
        const pos = e.target.selectionStart;
        render();
        const next = document.getElementById('backup-search');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      });
    }

    root.querySelector('[data-schedule-toggle]')?.addEventListener('click', (e) => {
      const action = e.currentTarget.getAttribute('data-schedule-toggle');
      const intervalMin = Number(e.currentTarget.getAttribute('data-interval')) || 60;
      manageSchedule(action, intervalMin);
    });
    root.querySelectorAll('[data-set-interval]').forEach((el) => {
      el.addEventListener('click', () => manageSchedule('install', Number(el.getAttribute('data-set-interval')) || 60));
    });

    root.querySelector('[data-action="save-hook"]')?.addEventListener('click', () => {
      const autoHook = Boolean(document.getElementById('sched-hook-toggle')?.checked);
      const hookMinIntervalMin = Number(document.getElementById('sched-hook-min')?.value) || 15;
      state.form = { ...state.form, autoHook, hookMinIntervalMin };
      saveConfigForm({ autoHook, hookMinIntervalMin });
    });

    root.querySelectorAll('[data-set-profile]').forEach((el) => {
      el.addEventListener('click', () => {
        state.form = { ...state.form, profile: el.getAttribute('data-set-profile') };
        render();
      });
    });

    const syncInputs = () => {
      const r = document.getElementById('cfg-remote');
      if (r) state.form.remote = r.value;
      const dev = document.getElementById('cfg-device');
      if (dev) state.form.deviceName = dev.value;
      const c = document.getElementById('cfg-concurrency');
      if (c) state.form.concurrency = Number(c.value) || 4;
      const k = document.getElementById('cfg-keep');
      if (k) state.form.keepSnapshots = Number(k.value) || 30;
      const m = document.getElementById('cfg-max-mb');
      if (m) state.form.maxBrainFileMb = Number(m.value) || 0;
      const md = document.getElementById('cfg-md');
      if (md) state.form.exportMarkdown = md.checked;
    };

    ['cfg-remote', 'cfg-device', 'cfg-concurrency', 'cfg-keep', 'cfg-max-mb', 'cfg-md'].forEach((id) => {
      document.getElementById(id)?.addEventListener('change', syncInputs);
    });

    root.querySelector('[data-action="save-config"]')?.addEventListener('click', () => {
      syncInputs();
      saveConfigForm();
    });
  }

  render();

  createMcpBridge({
    name: 'Chat Backup',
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
