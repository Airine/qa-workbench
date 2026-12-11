import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {openSync} from 'node:fs';
import {lstat, readFile, realpath, rename, rm, stat, writeFile} from 'node:fs/promises';
import {delimiter, dirname, isAbsolute, join, resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {ReadStream} from 'node:tty';
import {promisify} from 'node:util';
import {BUILTIN_AGENTS, discoverInstalledAgents, findExecutable, probeSingleAgent} from './agents.mjs';
import {workbenchOrigin} from './client.mjs';

const command = promisify(execFile);
const safeName = value =>
  typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);
const print = msg => process.stderr.write(msg + '\n');

export function proxySettings(env) {
  const result = {};
  for (const name of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    const value = env[name];
    if (!value || value.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(value)) continue;
    if (name.toLowerCase() === 'no_proxy') {
      if (/^[a-z0-9_:*.,[\]\-/%]+$/i.test(value)) result[name] = value;
    } else {
      try {
        const url = new URL(value);
        if (
          ['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname.match(/^\/?$/)
        ) {
          result[name] = value;
        }
      } catch {}
    }
  }
  return result;
}

export async function findByoaToolDirs(agentId) {
  const dirs = [];
  const egoBin = await findExecutable('ego-browser');
  if (egoBin) dirs.push(dirname(egoBin));
  const spec = BUILTIN_AGENTS.find(a => a.id === agentId);
  if (spec) {
    const bin = await findExecutable(spec.binary);
    if (bin) dirs.push(dirname(bin));
  }
  return [...new Set(dirs)];
}

export async function egoProfiles() {
  try {
    const code =
      'const items=await profiles();console.log("QA_EGO_PROFILES "+JSON.stringify(items.map(({id,name,isDefault})=>({id,name,isDefault}))));';
    const {stdout, stderr} = await command('ego-browser', ['nodejs', '-e', code], {timeout: 10_000, maxBuffer: 64_000});
    const line = (stdout + '\n' + stderr).split('\n').find(v => v.startsWith('QA_EGO_PROFILES '));
    if (!line) return null;
    const list = JSON.parse(line.slice('QA_EGO_PROFILES '.length));
    return list.filter(p => safeName(p.id) && safeName(p.name));
  } catch {
    return null;
  }
}

async function promptTerminal(question) {
  let input = process.stdin;
  if (!input.isTTY) {
    try {
      input = new ReadStream(openSync('/dev/tty', 'r'));
    } catch {
      throw new Error(
        'A terminal is required to confirm settings interactively. For scripted setup pass --confirm-workbench, --workspace, --agent, and --profile.',
      );
    }
  }
  const rl = createInterface({input, output: process.stderr, terminal: Boolean(process.stderr.isTTY)});
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
    if (input !== process.stdin) input.destroy();
  }
}

async function selectAgentConfig(flags, previous, ask) {
  const requestedAgent = (flags.agent || previous?.agentId || 'auto').trim().toLowerCase();
  const agentCmd = (flags['agent-cmd'] ?? previous?.agentCmd ?? '').trim();
  const agentLabel = (flags['agent-label'] ?? previous?.agentLabel ?? '').trim();

  if (requestedAgent === 'external') {
    return {agentId: 'external', agentLabel: agentLabel || 'External Agent (Skill)', agentCmd: ''};
  }
  if (requestedAgent === 'custom' || agentCmd) {
    if (!agentCmd) throw new Error('Pass --agent-cmd "<command>" when using --agent custom.');
    return {agentId: 'custom', agentLabel: agentLabel || 'Custom Agent CLI', agentCmd};
  }
  if (requestedAgent !== 'auto') {
    const probed = await probeSingleAgent(requestedAgent, {agentLabel});
    if (probed.status === 'unavailable') {
      throw new Error(
        `Agent "${requestedAgent}" was not found on PATH. Choose one of: ${BUILTIN_AGENTS.map(a => a.id).join(', ')}, custom, external.`,
      );
    }
    return {agentId: probed.id, agentLabel: probed.label, agentCmd: ''};
  }

  const discovered = await discoverInstalledAgents();
  const ready = discovered.filter(a => a.status === 'ready');
  if (ready.length === 1) {
    print(`Auto-detected local agent: ${ready[0].label} (${ready[0].id}).`);
    return {agentId: ready[0].id, agentLabel: ready[0].label, agentCmd: ''};
  }
  if (discovered.length === 0) {
    print('No built-in Agent CLI detected on PATH; defaulting to External Agent (Skill) mode (`qa-runner skill`).');
    return {agentId: 'external', agentLabel: 'External Agent (Skill)', agentCmd: ''};
  }
  if (flags['confirm-workbench'] !== undefined) {
    const pick = ready[0] || discovered[0];
    print(`Auto-selected local agent: ${pick.label} (${pick.id}). Pass --agent <id> to override.`);
    return {agentId: pick.id, agentLabel: pick.label, agentCmd: ''};
  }

  const choices = [...discovered, {id: 'external', label: 'External Agent (Skill mode — Antigravity / Cursor / interactive)', status: 'external'}];
  print('Available BYOA agents:');
  choices.forEach((item, idx) => print(`  ${idx + 1}. ${item.label} [${item.id}] (${item.status})`));
  const choiceIdx = Number(await ask('Choose the BYOA agent number [1]: ') || '1') - 1;
  const chosen = choices[choiceIdx];
  if (!chosen) throw new Error('Choose a listed BYOA agent.');
  return {agentId: chosen.id, agentLabel: chosen.label, agentCmd: ''};
}

export async function connectionSettings(flags, previous, {list = egoProfiles, ask = promptTerminal} = {}) {
  const origin = workbenchOrigin(flags.workbench || previous?.origin || 'http://127.0.0.1:43286');
  const workspace = await realpath(resolve(flags.workspace || previous?.workspace || process.cwd()));
  if (!(await stat(workspace)).isDirectory() || /[\u0000-\u001f\u007f]/.test(workspace)) {
    throw new Error('Choose an existing workspace directory.');
  }
  print(`Connect this BYOA runner to QA Workbench ${origin} for workspace ${workspace}.`);
  if (flags['confirm-workbench'] !== undefined) {
    if (!flags.workspace || workbenchOrigin(flags['confirm-workbench']) !== origin || !flags['confirm-workbench']) {
      throw new Error('--confirm-workbench must match --workbench and include --workspace DIR.');
    }
  } else if ((await ask('Connect this workspace? [y/N] ')).toLowerCase() !== 'y') {
    throw new Error('Connection cancelled.');
  }

  const agentCfg = await selectAgentConfig(flags, previous, ask);

  const profiles = await list();
  let selected;
  const requested = flags.profile || previous?.profileId;
  if (!profiles?.length) {
    if (requested) throw new Error('Cannot verify the selected Ego Lite profile. Make sure Ego Lite is open and retry.');
    print('Ego Lite unavailable right now. This runner can still generate scenario drafts.');
  } else if (requested) {
    const exactId = profiles.find(p => p.id === requested);
    const matches = exactId ? [exactId] : profiles.filter(p => p.name.toLowerCase() === requested.toLowerCase());
    if (matches.length !== 1) {
      throw new Error('The requested Ego Lite profile is missing or ambiguous. Pass the exact profile ID.');
    }
    selected = matches[0];
  } else if (flags['confirm-workbench'] !== undefined && profiles.length === 1) {
    selected = profiles[0];
  } else {
    profiles.forEach((profile, i) => print(`  ${i + 1}. ${profile.name} (${profile.id})`));
    const index = Number(await ask('Choose the Ego Lite profile number: ')) - 1;
    if (!Number.isInteger(index) || !(selected = profiles[index])) {
      throw new Error('Choose one of the listed Ego Lite profiles.');
    }
  }

  return {
    origin,
    workspace,
    ...agentCfg,
    profileId: selected?.id || '',
    profileName: selected?.name || '',
    toolDirs: await findByoaToolDirs(agentCfg.agentId),
    proxy: proxySettings(process.env),
  };
}

export async function saveRunnerSettings(path, config) {
  const file = join(path, 'runner.json');
  const temp = `${file}.${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify(config, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    await rename(temp, file);
  } finally {
    await rm(temp, {force: true});
  }
}

export async function readRunnerSettings(path, optional = false) {
  const file = join(path, 'runner.json');
  const info = await lstat(file).catch(e => {
    if (optional && e.code === 'ENOENT') return null;
    throw e;
  });
  if (!info) return null;
  if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error('Expected a private runner configuration file (0600).');
  }
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (
    !isAbsolute(data.workspace) ||
    !Array.isArray(data.toolDirs) ||
    data.toolDirs.some(dir => !isAbsolute(dir) || dir.includes(delimiter))
  ) {
    throw new Error('Invalid runner configuration. Reconnect the device.');
  }
  return {
    agentId: 'claude',
    agentLabel: 'Claude Code',
    agentCmd: '',
    ...data,
    origin: workbenchOrigin(data.origin),
  };
}

export function prepareRunnerPath(config) {
  for (const [key, value] of Object.entries(proxySettings(config.proxy || {}))) {
    process.env[key] ??= value;
  }
  const loopbackHosts = ['127.0.0.1', 'localhost', '::1'];
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const existing = (process.env[key] || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    process.env[key] = [...new Set([...existing, ...loopbackHosts])].join(',');
  }
  process.env.PATH = [
    ...new Set([dirname(process.execPath), ...config.toolDirs, ...(process.env.PATH || '').split(delimiter)]),
  ].join(delimiter);
}
