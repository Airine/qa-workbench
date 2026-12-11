import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const systemd = value =>
  '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$') + '"';

export function serviceDefinition(name, path, platform = process.platform, home = homedir()) {
  const label = 'io.qa-workbench.runner.' + name;
  const argv = [process.execPath, fileURLToPath(new URL('./cli.mjs', import.meta.url)), '--instance', name, 'start'];
  if (platform === 'darwin') {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${argv.map(arg => '<string>' + xml(arg) + '</string>').join('')}</array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(join(path, 'service.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(path, 'service-error.log'))}</string>
</dict></plist>\n`;
    return {label, file: join(home, 'Library/LaunchAgents', label + '.plist'), text: plist};
  }
  const labelWithSuffix = label + '.service';
  const dataHome = dirname(dirname(dirname(path)));
  const unit = `[Unit]
Description=QA Workbench BYOA runner ${name}
After=network.target
[Service]
Type=simple
Environment=${systemd('XDG_DATA_HOME=' + dataHome)}
ExecStart=${argv.map(systemd).join(' ')}
Restart=on-failure
RestartSec=10
[Install]
WantedBy=default.target
`;
  return {label: labelWithSuffix, file: join(home, '.config/systemd/user', labelWithSuffix), text: unit};
}

export async function manageService(action, name, path) {
  if (!['install', 'uninstall'].includes(action)) throw new Error('Use service install or service uninstall.');
  const {label, file, text} = serviceDefinition(name, path);
  const mac = process.platform === 'darwin';
  const scope = mac ? 'gui/' + process.getuid() : '';
  const invoke = args => execFileSync(mac ? '/bin/launchctl' : 'systemctl', mac ? args : ['--user', ...args], {stdio: 'pipe'});
  const prev = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (prev && (!prev.isFile() || prev.uid !== process.getuid())) {
    throw new Error('Unexpected service definition at ' + file);
  }
  const current = prev ? await readFile(file, 'utf8') : '';
  if (current && !current.includes('src/runner/cli.mjs')) {
    throw new Error('The service path belongs to a different program.');
  }

  try {
    let active = false;
    if (mac) {
      try {
        invoke(['print', scope + '/' + label]);
        active = true;
      } catch {}
    }
    if (action === 'uninstall') {
      if (mac && active) invoke(['bootout', scope + '/' + label]);
      if (!mac && prev) invoke(['disable', '--now', label]);
      if (prev) await rm(file);
      if (!mac && prev) invoke(['daemon-reload']);
      console.log('Removed user service %s.', label);
      return;
    }
    if (current !== text) {
      await mkdir(dirname(file), {recursive: true});
      const tmp = `${file}.${randomUUID()}`;
      try {
        await writeFile(tmp, text, {flag: 'wx', mode: 0o600});
        await rename(tmp, file);
      } finally {
        await rm(tmp, {force: true});
      }
    }
    if (mac) {
      if (active && current !== text) {
        invoke(['bootout', scope + '/' + label]);
        active = false;
      }
      if (!active) invoke(['bootstrap', scope, file]);
    } else {
      invoke(['daemon-reload']);
      invoke(['enable', '--now', label]);
      if (prev && current !== text) invoke(['restart', label]);
    }
    console.log('Started user service %s.', label);
  } catch (error) {
    if (error.syscall === 'spawnSync systemctl' || error.status != null) {
      throw new Error('The OS service manager could not apply the change. Run "qa-runner start" in an interactive desktop session.');
    }
    throw error;
  }
}
