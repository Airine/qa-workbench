#!/usr/bin/env node
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {parseArgs} from 'node:util';
import {deviceClient, runId} from './client.mjs';
import {connectionSettings, prepareRunnerPath, readRunnerSettings, saveRunnerSettings} from './config.mjs';
import {createEgoBrowser} from './ego-browser.mjs';
import {instancePath, loadDevice, prepareInstance, registerInstance} from './instance.mjs';
import {
  finalizeRunSession,
  performHandoffAndWait,
  prepareRunTaskSpace,
  readActiveJob,
  remoteJobApi,
  runLeaseKeepalive,
  spawnLeaseKeepalive,
  submitDraftFromText,
  verifyAndRecordCheckpoint,
  writeActiveJob,
} from './job-session.mjs';
import {manageService} from './service.mjs';
import {renderRunnerSkill} from './skill.mjs';
import {detectCapabilities, runDeviceLoop} from './worker.mjs';

const help = `Usage: qa-runner [--instance NAME] COMMAND

  skill                      Print the BYOA operational guide for any AI Agent
  connect                    Pair this machine's Agent + Ego Lite profile with QA Workbench
                             --workbench URL [--workspace DIR] [--profile NAME_OR_ID]
                             [--agent auto|claude|codex|pi|opencode|gemini|custom|external]
                             [--agent-cmd COMMAND] [--agent-label NAME] [--service]
                             [--pairing-code-stdin]
  status [--json]            Check registration, configured Agent, and Ego Lite profile
  claim [JOB_ID]             Claim and run one queued job using the configured CLI Agent
  start                      Run background polling loop (or online heartbeat in external mode)
  service install|uninstall  Manage background launchd/systemd user service

  job claim [JOB_ID] [--json]               Claim a queued job for external/interactive Agent execution
  job current [--json]                      Inspect the currently claimed job & Ego TaskSpace
  job event --message TEXT [--type TYPE]    Append a progress event to the live Run Replay
  job build VERSION                         Record observed application build/SHA
  job handoff [--message TEXT]              Delegate Ego Lite TaskSpace for human login & wait for resume
  job checkpoint MILESTONE_ID [--note TEXT] Verify milestone checks & upload privacy-masked PNG screenshot
  job finish [--status STATUS] [--reason T] Close Ego Lite TaskSpace and finalize the trial
  job draft-submit [--file PATH]            Submit drafted Scenario JSON (reads stdin if --file omitted)
  job draft-fail --reason TEXT              Report draft generation failure

The default instance name is "default".
`;

async function promptHiddenCode() {
  const tty = Boolean(process.stdin.isTTY);
  const silent = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const input = createInterface({input: process.stdin, output: silent, terminal: tty, historySize: 0});
  input.once('SIGINT', () => input.close());
  if (tty) process.stderr.write('Workbench pairing code (hidden): ');
  try {
    for await (const line of input) return line.trim();
    throw new Error('No pairing code received.');
  } finally {
    input.close();
    if (tty) process.stderr.write('\n');
  }
}

async function readStdinText(maxBytes = 512 * 1024) {
  let out = '';
  for await (const chunk of process.stdin) {
    if (out.length + chunk.length > maxBytes) throw new Error('Standard input exceeded limit.');
    out += chunk.toString('utf8');
  }
  return out;
}

async function readPipedCode() {
  const input = await readStdinText(64);
  const match = /^(qap_[A-Za-z0-9_-]{43})(?:\r?\n)?$/.exec(input);
  if (!match) throw new Error('Pipe exactly one valid qap_ pairing code into connect.');
  return match[1];
}

async function handleJobSubcommand({sub, extra, values, instanceName, instanceDir, device, config, request, signal}) {
  if (sub === '_keepalive') {
    const [owner, jobId] = extra;
    if (owner && jobId) await runLeaseKeepalive({instanceDir, request, owner, jobId, signal});
    return;
  }

  if (sub === 'claim') {
    const requestedId = extra[0];
    if (requestedId !== undefined) runId(requestedId);
    const existing = await readActiveJob(instanceDir);
    if (existing) {
      throw new Error(
        `Instance "${instanceName}" already holds active ${existing.kind} ${existing.jobId}. Run "qa-runner job current" or finish it first.`,
      );
    }
    const capability = await detectCapabilities(config);
    await request('status', {data: capability});
    const owner = randomUUID();
    const {job} = await request('claim', {data: {owner, ...(requestedId && {id: requestedId})}, retry: true});
    if (!job) {
      const out = {claimed: false, message: 'No eligible queued job available.'};
      console.log(values.json ? JSON.stringify(out, null, 2) : out.message);
      return;
    }

    const remote = remoteJobApi(request, owner);
    if (job.kind === 'draft') {
      const state = {
        kind: 'draft',
        jobId: job.id,
        owner,
        targetId: job.targetId,
        brief: job.brief,
      };
      await writeActiveJob(instanceDir, state);
      spawnLeaseKeepalive(instanceName, owner, job.id);
      const out = {claimed: true, kind: 'draft', jobId: job.id, targetId: job.targetId, brief: job.brief};
      console.log(values.json ? JSON.stringify(out, null, 2) : `Claimed draft ${job.id} for target ${job.targetId}.`);
      return;
    }

    const browser = createEgoBrowser(signal);
    const prepared = await prepareRunTaskSpace({job, config, remote, browser});
    const state = {
      kind: 'run',
      jobId: job.id,
      owner,
      agentId: config.agentId,
      agentLabel: config.agentLabel,
      targetId: job.targetId,
      target: job.targetConfig,
      definition: job.revision.definition,
      space: prepared.space,
      pageIdentity: prepared.pageIdentity,
      delegated: false,
      completedMilestones: {},
    };
    await writeActiveJob(instanceDir, state);
    spawnLeaseKeepalive(instanceName, owner, job.id);

    const out = {
      claimed: true,
      kind: 'run',
      jobId: job.id,
      spaceId: prepared.space.spaceId,
      page: 'p1',
      loginRequired: prepared.loginRequired,
      target: job.targetConfig,
      allowedFixturesDir: prepared.fixtures.dir,
      allowedFixtures: prepared.fixtures.files,
      scenario: job.revision.definition,
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  const state = await readActiveJob(instanceDir);
  if (!state) {
    throw new Error(`No active claimed job on instance "${instanceName}". Run "qa-runner job claim" first.`);
  }
  const remote = remoteJobApi(request, state.owner);
  const browser = createEgoBrowser(signal);

  if (sub === 'current') {
    console.log(JSON.stringify(state, null, 2));
    return;
  }

  if (sub === 'draft-submit') {
    if (state.kind !== 'draft') throw new Error('Active job is a browser trial, not a draft.');
    const raw = values.file ? await readFile(values.file, 'utf8') : await readStdinText();
    const res = await submitDraftFromText({state, instanceDir, remote, rawJsonText: raw});
    await remote.disconnect();
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'draft-fail') {
    if (state.kind !== 'draft') throw new Error('Active job is a browser trial, not a draft.');
    if (!values.reason) throw new Error('Pass --reason TEXT to draft-fail.');
    await remote.failDraft(state.jobId, values.reason);
    await writeActiveJob(instanceDir, null);
    await remote.disconnect();
    console.log(JSON.stringify({jobId: state.jobId, status: 'failed'}, null, 2));
    return;
  }

  if (state.kind !== 'run') {
    throw new Error('Active job is a draft. Use "job draft-submit" or "job draft-fail".');
  }

  if (sub === 'event') {
    if (!values.message) throw new Error('Pass --message TEXT to job event.');
    await remote.heartbeat(state.jobId);
    await remote.event(state.jobId, {
      type: values.type || 'agent_progress',
      actor: state.agentLabel || 'agent',
      message: values.message,
    });
    console.log(JSON.stringify({ok: true}));
    return;
  }

  if (sub === 'build') {
    const ver = extra[0];
    if (!ver) throw new Error('Pass the observed build string to "job build <version>".');
    await remote.heartbeat(state.jobId);
    await remote.setBuild(state.jobId, ver);
    console.log(JSON.stringify({ok: true, build: ver}));
    return;
  }

  if (sub === 'handoff') {
    const res = await performHandoffAndWait({
      state,
      instanceDir,
      remote,
      browser,
      message: values.message,
      signal,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'checkpoint') {
    const milestoneId = extra[0];
    if (!milestoneId) throw new Error('Usage: qa-runner job checkpoint <milestone-id> [--note TEXT]');
    const res = await verifyAndRecordCheckpoint({
      state,
      instanceDir,
      remote,
      browser,
      milestoneId,
      note: values.note || '',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'finish') {
    if (values.status && !['passed', 'failed', 'needs_review', 'infrastructure_error'].includes(values.status)) {
      throw new Error('Status must be passed, failed, needs_review, or infrastructure_error.');
    }
    const res = await finalizeRunSession({
      state,
      instanceDir,
      remote,
      browser,
      requestedStatus: values.status,
      reason: values.reason,
    });
    await remote.disconnect();
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`Unknown job subcommand "${sub}". Run qa-runner --help.`);
}

async function main() {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        instance: {type: 'string'},
        workbench: {type: 'string'},
        'pairing-code-stdin': {type: 'boolean'},
        'confirm-workbench': {type: 'string'},
        workspace: {type: 'string'},
        profile: {type: 'string'},
        agent: {type: 'string'},
        'agent-cmd': {type: 'string'},
        'agent-label': {type: 'string'},
        service: {type: 'boolean'},
        json: {type: 'boolean'},
        message: {type: 'string'},
        type: {type: 'string'},
        note: {type: 'string'},
        status: {type: 'string'},
        reason: {type: 'string'},
        file: {type: 'string'},
        help: {type: 'boolean', short: 'h'},
      },
    });
  } catch {
    throw new Error('Invalid arguments. Run qa-runner --help.');
  }

  const [command, subArg, ...extra] = args.positionals;
  if (args.values.help || !command || command === 'help') {
    process.stdout.write(help);
    return;
  }
  const instanceName = args.values.instance || 'default';

  if (command === 'skill') {
    process.stdout.write(renderRunnerSkill({instance: instanceName}));
    return;
  }

  if (!['connect', 'status', 'claim', 'start', 'service', 'job'].includes(command)) {
    throw new Error('Unknown command. Run qa-runner --help.');
  }

  const dir = instancePath(instanceName);
  await prepareInstance(dir);

  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());

  if (command === 'connect') {
    if (args.values['pairing-code-stdin'] && process.stdin.isTTY) {
      throw new Error('--pairing-code-stdin expects piped input.');
    }
    const prior = await loadDevice(dir);
    let suppliedCode;
    if (args.values['pairing-code-stdin']) suppliedCode = await readPipedCode();
    const config = await connectionSettings(args.values, await readRunnerSettings(dir, true));
    if (prior && prior.origin !== config.origin) {
      throw new Error('This instance is paired with another Workbench URL. Use --instance NAME.');
    }
    const pair = await registerInstance(
      dir,
      config.origin,
      suppliedCode ? async () => suppliedCode : promptHiddenCode,
    );
    suppliedCode = undefined;
    await saveRunnerSettings(dir, config);
    console.log(
      '%s "%s" (%s) using agent %s (%s).',
      pair.existing ? 'Reconnected' : 'Paired',
      pair.name,
      pair.id,
      config.agentLabel,
      config.agentId,
    );
    if (args.values.service) {
      await manageService('install', instanceName, dir);
      return;
    }
    const device = await loadDevice(dir);
    prepareRunnerPath(config);
    await runDeviceLoop({
      device,
      instanceName,
      instanceDir: dir,
      request: deviceClient(device.origin, device.token),
      config,
      signal: controller.signal,
    });
    return;
  }

  const device = await loadDevice(dir);
  if (command === 'service') {
    if (!['install', 'uninstall'].includes(subArg)) throw new Error('Use service install or service uninstall.');
    if (!device && subArg === 'install') {
      throw new Error('Connect this runner instance before installing the user service.');
    }
    await manageService(subArg, instanceName, dir);
    return;
  }

  if (!device) {
    if (command === 'status') {
      const out = {instance: instanceName, paired: false};
      console.log(args.values.json ? JSON.stringify(out, null, 2) : `Instance "${instanceName}" is not paired yet.`);
      return;
    }
    throw new Error('This runner instance is not paired. Run "qa-runner connect" first.');
  }

  const config = await readRunnerSettings(dir);
  if (config.origin !== device.origin) {
    throw new Error('Saved runner configuration does not match the paired Workbench URL.');
  }
  prepareRunnerPath(config);
  const request = deviceClient(device.origin, device.token);

  if (command === 'job') {
    if (!subArg) throw new Error('Specify a job subcommand (claim, current, handoff, checkpoint, finish, draft-submit).');
    await handleJobSubcommand({
      sub: subArg,
      extra,
      values: args.values,
      instanceName,
      instanceDir: dir,
      device,
      config,
      request,
      signal: controller.signal,
    });
    return;
  }

  if (command === 'status') {
    const localCaps = await detectCapabilities(config);
    const info = await request('status', {data: localCaps});
    if (info.id !== device.id) throw new Error('Workbench returned a different device identity.');
    if (args.values.json) {
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    console.log(
      'BYOA runner "%s" (%s) at %s: %s. Workspace: %s. Agent: %s (%s). Ego Lite: %s.',
      device.name,
      device.id,
      device.origin,
      info.online ? 'online' : 'offline',
      config.workspace,
      info.agent?.label || config.agentLabel,
      info.agent?.status || 'unknown',
      info.profileName || config.profileName || 'unavailable',
    );
    return;
  }

  if (command === 'claim' && subArg !== undefined) runId(subArg);
  const outcome = await runDeviceLoop({
    device,
    instanceName,
    instanceDir: dir,
    request,
    config,
    signal: controller.signal,
    once: command === 'claim',
    id: subArg,
  });
  if (command === 'claim') {
    console.log(outcome ? `Completed ${outcome.kind} ${outcome.id}.` : 'No queued BYOA job available.');
  }
}

main().catch(error => {
  console.error(error.name === 'AbortError' ? 'Stopped qa-runner.' : error.message);
  process.exitCode = 1;
});
