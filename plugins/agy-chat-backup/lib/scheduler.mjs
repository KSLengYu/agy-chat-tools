import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPlatformKind } from './core/agy-paths.mjs';
import { getBackupDataDir } from './config.mjs';

const MAC_LABEL = 'com.agy.chat-backup';
const WIN_TASK = 'AGY-Chat-Backup';
const LINUX_UNIT = 'agy-chat-backup';

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function getSchedulePaths() {
  const home = os.homedir();
  return {
    macPlist: path.join(home, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`),
    macLog: path.join(getBackupDataDir(), 'backup-scheduled.log'),
    linuxService: path.join(home, '.config', 'systemd', 'user', `${LINUX_UNIT}.service`),
    linuxTimer: path.join(home, '.config', 'systemd', 'user', `${LINUX_UNIT}.timer`),
    winXml: path.join(getBackupDataDir(), `${WIN_TASK}.xml`),
  };
}

export function buildMacPlist(cliPath, intervalSec = 3600) {
  const nodeBin = process.execPath;
  const logPath = getSchedulePaths().macLog;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodeBin)}</string>
    <string>${xmlEscape(cliPath)}</string>
    <string>backup</string>
    <string>--quiet</string>
    <string>--source</string>
    <string>schedule</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(path.join(os.homedir(), '.local', 'bin'))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StartInterval</key>
  <integer>${Math.max(300, Math.floor(intervalSec))}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

export function buildWindowsTaskInfo(cliPath, intervalMin = 60) {
  const mins = Math.max(5, Math.floor(intervalMin));
  const nodeBin = process.execPath;
  const cmd = `schtasks /Create /TN "${WIN_TASK}" /SC MINUTE /MO ${mins} /TR "\\"${nodeBin}\\" \\"${cliPath}\\" backup --quiet --source schedule" /F`;
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <TimeTrigger>
      <Repetition><Interval>PT${mins}M</Interval></Repetition>
      <StartBoundary>${new Date().toISOString().slice(0, 19)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <Hidden>true</Hidden>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(nodeBin)}</Command>
      <Arguments>"${xmlEscape(cliPath)}" backup --quiet --source schedule</Arguments>
    </Exec>
  </Actions>
</Task>
`;
  return { taskName: WIN_TASK, command: cmd, xml };
}

export function buildLinuxSystemdUnits(cliPath, intervalMin = 60) {
  const mins = Math.max(5, Math.floor(intervalMin));
  const nodeBin = process.execPath;
  const service = `[Unit]
Description=Antigravity Chat Backup

[Service]
Type=oneshot
ExecStart=${nodeBin} "${cliPath}" backup --quiet --source schedule
`;
  const timer = `[Unit]
Description=Periodic Antigravity Chat Backup

[Timer]
OnBootSec=5min
OnUnitActiveSec=${mins}min
Persistent=true

[Install]
WantedBy=timers.target
`;
  return { service, timer };
}

export function installSchedule(cliPath, { intervalMin = 60, dryRun = false } = {}) {
  const kind = getPlatformKind();
  const paths = getSchedulePaths();

  if (kind === 'macos') {
    const plist = buildMacPlist(cliPath, intervalMin * 60);
    if (dryRun) return { platform: 'macos', dryRun: true, path: paths.macPlist, content: plist };
    fs.mkdirSync(path.dirname(paths.macPlist), { recursive: true });
    fs.mkdirSync(path.dirname(paths.macLog), { recursive: true });
    fs.writeFileSync(paths.macPlist, plist, 'utf8');
    spawnSync('launchctl', ['unload', paths.macPlist], { encoding: 'utf8' });
    const res = spawnSync('launchctl', ['load', '-w', paths.macPlist], { encoding: 'utf8' });
    return {
      platform: 'macos',
      installed: res.status === 0,
      plistPath: paths.macPlist,
      logPath: paths.macLog,
      intervalMin,
      error: res.status === 0 ? null : (res.stderr || res.stdout || '').trim(),
    };
  }

  if (kind === 'windows') {
    const info = buildWindowsTaskInfo(cliPath, intervalMin);
    if (dryRun) return { platform: 'windows', dryRun: true, ...info };
    fs.mkdirSync(path.dirname(paths.winXml), { recursive: true });
    fs.writeFileSync(paths.winXml, info.xml, 'utf16le');
    const res = spawnSync('schtasks', ['/Create', '/TN', WIN_TASK, '/XML', paths.winXml, '/F'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return {
      platform: 'windows',
      installed: res.status === 0,
      taskName: WIN_TASK,
      xmlPath: paths.winXml,
      command: info.command,
      intervalMin,
      error: res.status === 0 ? null : (res.stderr || res.stdout || '').trim(),
    };
  }

  const units = buildLinuxSystemdUnits(cliPath, intervalMin);
  if (dryRun) return { platform: 'linux', dryRun: true, paths: { service: paths.linuxService, timer: paths.linuxTimer }, ...units };
  fs.mkdirSync(path.dirname(paths.linuxService), { recursive: true });
  fs.writeFileSync(paths.linuxService, units.service, 'utf8');
  fs.writeFileSync(paths.linuxTimer, units.timer, 'utf8');
  const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  const enable = spawnSync('systemctl', ['--user', 'enable', '--now', `${LINUX_UNIT}.timer`], { encoding: 'utf8' });
  return {
    platform: 'linux',
    installed: reload.status === 0 && enable.status === 0,
    servicePath: paths.linuxService,
    timerPath: paths.linuxTimer,
    intervalMin,
    error: enable.status === 0 ? null : (enable.stderr || reload.stderr || '').trim(),
  };
}

export function uninstallSchedule() {
  const kind = getPlatformKind();
  const paths = getSchedulePaths();
  if (kind === 'macos') {
    if (fs.existsSync(paths.macPlist)) {
      spawnSync('launchctl', ['unload', paths.macPlist], { encoding: 'utf8' });
      fs.unlinkSync(paths.macPlist);
    }
    return { platform: 'macos', removed: true, plistPath: paths.macPlist };
  }
  if (kind === 'windows') {
    const res = spawnSync('schtasks', ['/Delete', '/TN', WIN_TASK, '/F'], { encoding: 'utf8', windowsHide: true });
    if (fs.existsSync(paths.winXml)) fs.unlinkSync(paths.winXml);
    return { platform: 'windows', removed: res.status === 0, taskName: WIN_TASK };
  }
  spawnSync('systemctl', ['--user', 'disable', '--now', `${LINUX_UNIT}.timer`], { encoding: 'utf8' });
  if (fs.existsSync(paths.linuxService)) fs.unlinkSync(paths.linuxService);
  if (fs.existsSync(paths.linuxTimer)) fs.unlinkSync(paths.linuxTimer);
  spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  return { platform: 'linux', removed: true };
}

export function getScheduleStatus() {
  const kind = getPlatformKind();
  const paths = getSchedulePaths();
  if (kind === 'macos') {
    const exists = fs.existsSync(paths.macPlist);
    const list = spawnSync('launchctl', ['list', MAC_LABEL], { encoding: 'utf8' });
    return { platform: 'macos', fileExists: exists, loaded: list.status === 0, plistPath: paths.macPlist, logPath: paths.macLog };
  }
  if (kind === 'windows') {
    const q = spawnSync('schtasks', ['/Query', '/TN', WIN_TASK], { encoding: 'utf8', windowsHide: true });
    return { platform: 'windows', registered: q.status === 0, taskName: WIN_TASK, xmlPath: paths.winXml };
  }
  const active = spawnSync('systemctl', ['--user', 'is-active', `${LINUX_UNIT}.timer`], { encoding: 'utf8' });
  return { platform: 'linux', fileExists: fs.existsSync(paths.linuxTimer), active: (active.stdout || '').trim() === 'active' };
}
