import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPlatformKind } from './core/agy-paths.mjs';
import { getSyncDataDir } from './config.mjs';

const MAC_LABEL = 'com.agy.chat-sync';
const WIN_TASK = 'AGY-Chat-Sync';
const LINUX_UNIT = 'agy-chat-sync';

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
    macLog: path.join(getSyncDataDir(), 'sync-scheduled.log'),
    linuxService: path.join(home, '.config', 'systemd', 'user', `${LINUX_UNIT}.service`),
    linuxTimer: path.join(home, '.config', 'systemd', 'user', `${LINUX_UNIT}.timer`),
    winXml: path.join(getSyncDataDir(), `${WIN_TASK}.xml`),
  };
}

export function installSchedule(cliPath, { intervalMin = 15, dryRun = false } = {}) {
  const kind = getPlatformKind();
  const paths = getSchedulePaths();
  const nodeBin = process.execPath;
  const mins = Math.max(5, Math.floor(intervalMin));

  if (kind === 'macos') {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodeBin)}</string>
    <string>${xmlEscape(cliPath)}</string>
    <string>sync</string>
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
  <integer>${mins * 60}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(paths.macLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(paths.macLog)}</string>
</dict>
</plist>
`;
    if (dryRun) return { platform: 'macos', dryRun: true, path: paths.macPlist, content: plist };
    fs.mkdirSync(path.dirname(paths.macPlist), { recursive: true });
    fs.mkdirSync(path.dirname(paths.macLog), { recursive: true });
    fs.writeFileSync(paths.macPlist, plist, 'utf8');
    spawnSync('launchctl', ['unload', paths.macPlist], { encoding: 'utf8' });
    const res = spawnSync('launchctl', ['load', '-w', paths.macPlist], { encoding: 'utf8' });
    return { platform: 'macos', installed: res.status === 0, plistPath: paths.macPlist, logPath: paths.macLog, intervalMin: mins, error: res.status === 0 ? null : (res.stderr || '').trim() };
  }

  if (kind === 'windows') {
    const cmd = `schtasks /Create /TN "${WIN_TASK}" /SC MINUTE /MO ${mins} /TR "\\"${nodeBin}\\" \\"${cliPath}\\" sync --quiet --source schedule" /F`;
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
      <Arguments>"${xmlEscape(cliPath)}" sync --quiet --source schedule</Arguments>
    </Exec>
  </Actions>
</Task>
`;
    if (dryRun) return { platform: 'windows', dryRun: true, taskName: WIN_TASK, command: cmd, xml };
    fs.mkdirSync(path.dirname(paths.winXml), { recursive: true });
    fs.writeFileSync(paths.winXml, xml, 'utf16le');
    const res = spawnSync('schtasks', ['/Create', '/TN', WIN_TASK, '/XML', paths.winXml, '/F'], { encoding: 'utf8', windowsHide: true });
    return { platform: 'windows', installed: res.status === 0, taskName: WIN_TASK, command: cmd, intervalMin: mins, error: res.status === 0 ? null : (res.stderr || '').trim() };
  }

  const service = `[Unit]\nDescription=Antigravity Chat Sync\n\n[Service]\nType=oneshot\nExecStart=${nodeBin} "${cliPath}" sync --quiet --source schedule\n`;
  const timer = `[Unit]\nDescription=Periodic Antigravity Chat Sync\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=${mins}min\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`;
  if (dryRun) return { platform: 'linux', dryRun: true, service, timer };
  fs.mkdirSync(path.dirname(paths.linuxService), { recursive: true });
  fs.writeFileSync(paths.linuxService, service, 'utf8');
  fs.writeFileSync(paths.linuxTimer, timer, 'utf8');
  const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  const enable = spawnSync('systemctl', ['--user', 'enable', '--now', `${LINUX_UNIT}.timer`], { encoding: 'utf8' });
  return { platform: 'linux', installed: reload.status === 0 && enable.status === 0, servicePath: paths.linuxService, timerPath: paths.linuxTimer, intervalMin: mins };
}

export function uninstallSchedule() {
  const kind = getPlatformKind();
  const paths = getSchedulePaths();
  if (kind === 'macos') {
    if (fs.existsSync(paths.macPlist)) {
      spawnSync('launchctl', ['unload', paths.macPlist], { encoding: 'utf8' });
      fs.unlinkSync(paths.macPlist);
    }
    return { platform: 'macos', removed: true };
  }
  if (kind === 'windows') {
    const res = spawnSync('schtasks', ['/Delete', '/TN', WIN_TASK, '/F'], { encoding: 'utf8', windowsHide: true });
    if (fs.existsSync(paths.winXml)) fs.unlinkSync(paths.winXml);
    return { platform: 'windows', removed: res.status === 0 };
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
    return {
      platform: 'macos',
      fileExists: fs.existsSync(paths.macPlist),
      loaded: spawnSync('launchctl', ['list', MAC_LABEL], { encoding: 'utf8' }).status === 0,
      plistPath: paths.macPlist,
    };
  }
  if (kind === 'windows') {
    return {
      platform: 'windows',
      registered: spawnSync('schtasks', ['/Query', '/TN', WIN_TASK], { encoding: 'utf8', windowsHide: true }).status === 0,
      taskName: WIN_TASK,
    };
  }
  const active = spawnSync('systemctl', ['--user', 'is-active', `${LINUX_UNIT}.timer`], { encoding: 'utf8' });
  return { platform: 'linux', fileExists: fs.existsSync(paths.linuxTimer), active: (active.stdout || '').trim() === 'active' };
}
