import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstat, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {normalizeScenario} from '../core/contract.mjs';
import {artifactName, runId} from './client.mjs';
import {createEgoBrowser, listAllowedFixtures} from './ego-browser.mjs';

const timestamp = () => new Date().toISOString();
const activeFile = instanceDir => join(instanceDir, 'active-job.json');

export async function readActiveJob(instanceDir) {
  const file = activeFile(instanceDir);
  const info = await lstat(file).catch(e => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!info) return null;
  if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error('Expected a private active-job state file.');
  }
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function writeActiveJob(instanceDir, state) {
  const file = activeFile(instanceDir);
  if (!state) {
    await rm(file, {force: true});
    return;
  }
  const tmp = `${file}.${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    await rename(tmp, file);
  } finally {
    await rm(tmp, {force: true});
  }
}

export function spawnLeaseKeepalive(instanceName, owner, jobId) {
  const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const child = spawn(
    process.execPath,
    [cliPath, '--instance', instanceName, 'job', '_keepalive', owner, jobId],
    {detached: true, stdio: 'ignore'},
  );
  child.unref();
}

export async function runLeaseKeepalive({instanceDir, request, owner, jobId, signal}) {
  const deadline = Date.now() + 30 * 60_000;
  while (!signal.aborted && Date.now() < deadline) {
    await delay(12_000, undefined, {signal}).catch(() => {});
    if (signal.aborted) break;
    const current = await readActiveJob(instanceDir).catch(() => null);
    if (!current || current.owner !== owner || current.jobId !== jobId) return;
    try {
      const res = await request('heartbeat', {data: {owner, id: jobId}});
      if (!res?.owned) return;
    } catch {
      // Transient network hiccup; next cycle will retry while lease lasts.
    }
  }
}

export function remoteJobApi(request, owner) {
  const write = (op, id, payload = {}) =>
    request(op, {data: {owner, id, requestId: randomUUID(), ...payload}, retry: true});
  return {
    heartbeat: id => request('heartbeat', {data: {owner, id}}),
    disconnect: () => request('disconnect', {data: {owner}}).catch(() => {}),
    readRun: async id => (await request('read', {data: {owner, id}, retry: true})).run,
    step: (id, step) => write('step', id, {step}),
    setBuild: (id, build) => write('build', id, {build}),
    finish: (id, status, result) => write('finish', id, {status, result}),
    evidence: (id, name, bytes) =>
      request(`evidence/${runId(id)}/${artifactName(name)}`, {owner, bytes, retry: true}),
    event: (id, event) => write('event', id, {event}),
    wait: async (id, info) => (await write('wait', id, {info})).handoffId,
    submitDraft: (id, definition) => write('draft', id, {definition}),
    failDraft: (id, reason) => write('draft-fail', id, {reason}),
  };
}

export async function prepareRunTaskSpace({
  job,
  config,
  remote,
  browser,
  reportTargetLogin,
}) {
  const id = runId(job.id);
  const target = job.targetConfig;
  const profileId = config.profileId;
  if (!profileId || !job.assignedProfileId || job.assignedProfileId !== profileId) {
    const reason = job.assignedProfileId
      ? 'The assigned Ego Lite profile changed on this device. Queue a new trial on the current profile.'
      : 'Select an Ego Lite profile on this runner before claiming browser trials.';
    await remote.finish(id, 'infrastructure_error', {
      script: 'infrastructure_error',
      reason,
      evidenceComplete: false,
    });
    throw new Error(reason);
  }

  let space;
  const priorEvents = job.events || [];
  const lastWait = priorEvents.findLast(e => e.type === 'handoff_requested');
  if (lastWait) {
    if (
      !priorEvents.some(e => e.type === 'handoff_resumed' && e.handoffId === lastWait.handoffId && e.seq > lastWait.seq) ||
      !Number.isSafeInteger(lastWait.spaceId) ||
      lastWait.page !== 'p1'
    ) {
      throw new Error('The prior Ego Lite login handoff could not be recovered.');
    }
    space = {spaceId: lastWait.spaceId, page: 'p1', profileId};
    await browser('resume', {runId: id, target, spaceId: space.spaceId, profileId});
    await remote.event(id, {
      type: 'browser_resumed',
      actor: 'runner',
      message: 'Regained control of the Ego Lite TaskSpace.',
      ...space,
    });
  } else {
    space = await browser('open', {runId: id, target, profileId});
    await remote.event(id, {
      type: 'browser_opened',
      actor: 'ego',
      message: `Opened ${target.name} (${target.baseUrl}) in Ego Lite TaskSpace ${space.spaceId}.`,
      ...space,
    });
  }

  const probe = await browser('probe', {runId: id, target, spaceId: space.spaceId, profileId});
  if (reportTargetLogin && job.targetId) {
    await reportTargetLogin(job.targetId, probe?.login ? 'signed_out' : 'signed_in');
  }
  if (!probe?.login && probe?.build) {
    await remote.setBuild(id, probe.build);
  }
  const fixtures = await listAllowedFixtures(config.workspace, target.fixturesDir);
  return {
    space,
    loginRequired: Boolean(probe?.login),
    pageIdentity: probe?.login ? null : {actor: probe.actor, tenant: probe.tenant},
    fixtures,
  };
}

export async function performHandoffAndWait({
  state,
  instanceDir,
  remote,
  browser,
  message,
  signal,
  pause = () => delay(800, undefined, {signal}),
}) {
  const {jobId, target, space} = state;
  await remote.heartbeat(jobId);
  await browser('handoff', {runId: jobId, target, spaceId: space.spaceId, profileId: space.profileId});
  const handoffMessage =
    message ||
    `Complete sign-in to ${target.name} (${target.baseUrl}) in Ego Lite, TaskSpace ${space.spaceId} (QA Workbench ${jobId}), then click Return control to runner.`;
  const handoffId = await remote.wait(jobId, {...space, message: handoffMessage});
  state.delegated = true;
  await writeActiveJob(instanceDir, state);

  let lastBeat = Date.now();
  while (!signal.aborted) {
    if (Date.now() - lastBeat > 12_000) {
      await remote.heartbeat(jobId).catch(() => {});
      lastBeat = Date.now();
    }
    const current = await remote.readRun(jobId);
    if (current.status !== 'waiting_for_human') {
      if (current.status !== 'running') {
        await writeActiveJob(instanceDir, null);
        throw new Error(`Run ended with status "${current.status}" while waiting for login handoff.`);
      }
      if (!current.events?.some(e => e.type === 'handoff_resumed' && e.handoffId === handoffId)) {
        throw new Error('Login handoff was not properly resumed.');
      }
      break;
    }
    await pause();
  }

  await browser('resume', {runId: jobId, target, spaceId: space.spaceId, profileId: space.profileId});
  state.delegated = false;
  await remote.event(jobId, {
    type: 'browser_resumed',
    actor: 'runner',
    message: 'Human returned Ego Lite TaskSpace control to the BYOA runner.',
    ...space,
  });

  const probe = await browser('probe', {runId: jobId, target, spaceId: space.spaceId, profileId: space.profileId});
  if (!probe?.login) {
    state.pageIdentity = {actor: probe.actor, tenant: probe.tenant};
    if (probe.build) await remote.setBuild(jobId, probe.build);
  }
  await writeActiveJob(instanceDir, state);
  return {resumed: true, spaceId: space.spaceId, loginRequired: Boolean(probe?.login)};
}

export async function verifyAndRecordCheckpoint({
  state,
  instanceDir,
  remote,
  browser,
  milestoneId,
  note = '',
}) {
  const {jobId, target, space, definition} = state;
  await remote.heartbeat(jobId);

  const position = definition.contract.milestones.findIndex(m => m.id === milestoneId);
  if (position < 0) {
    throw new Error(
      `Unknown milestone "${milestoneId}". Available milestones: ${definition.contract.milestones.map(m => m.id).join(', ')}`,
    );
  }
  const milestone = definition.contract.milestones[position];
  const plannedStep = definition.steps[position];
  const started = timestamp();

  const runningStep = {
    id: plannedStep.id,
    title: plannedStep.title,
    action: plannedStep.action,
    actionTarget: plannedStep.actionTarget,
    position,
    location: target.baseUrl,
    started,
    status: 'running',
    checks: [],
  };
  await remote.step(jobId, runningStep);

  const probe = await browser('probe', {
    runId: jobId,
    target,
    spaceId: space.spaceId,
    profileId: space.profileId,
    ...(state.pageIdentity || {}),
  });
  if (probe?.login) {
    throw new Error('Target is currently on a login page. Run "qa-runner job handoff" before capturing a checkpoint.');
  }
  if (!state.pageIdentity && probe?.actor) {
    state.pageIdentity = {actor: probe.actor, tenant: probe.tenant};
  }

  const observed = await browser('checks', {
    runId: jobId,
    target,
    spaceId: space.spaceId,
    profileId: space.profileId,
    ...(state.pageIdentity || {}),
    checks: milestone.checks,
  });

  let afterFile;
  let screenshotError;
  if (milestone.captureScreenshot !== false) {
    try {
      const shot = await browser('screenshot', {
        runId: jobId,
        target,
        spaceId: space.spaceId,
        profileId: space.profileId,
        ...(state.pageIdentity || {}),
      });
      if (
        !Buffer.isBuffer(shot?.png) ||
        !shot.png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      ) {
        throw new Error('Could not capture a valid PNG from Ego Lite.');
      }
      const name = artifactName(`${plannedStep.id}-after.png`);
      await remote.evidence(jobId, name, shot.png);
      afterFile = name;
    } catch (err) {
      screenshotError = err?.message || 'Checkpoint screenshot capture failed.';
    }
  }

  const passed = observed.checks.every(c => c.passed);
  const completedStep = {
    ...runningStep,
    location: observed.location || target.baseUrl,
    checks: observed.checks,
    status: passed ? 'passed' : 'failed',
    finished: timestamp(),
    ...(afterFile ? {after: afterFile} : {}),
    ...(screenshotError ? {screenshotErrors: {after: screenshotError}} : {}),
    ...(!passed ? {error: `Failed check: ${observed.checks.find(c => !c.passed)?.label}`} : {}),
  };
  await remote.step(jobId, completedStep);
  if (note) {
    await remote.event(jobId, {
      type: 'checkpoint_recorded',
      actor: state.agentLabel || 'agent',
      stepId: plannedStep.id,
      message: note,
    });
  }

  state.completedMilestones = {
    ...(state.completedMilestones || {}),
    [plannedStep.id]: {
      passed,
      screenshot: Boolean(afterFile) || milestone.captureScreenshot === false,
    },
  };
  await writeActiveJob(instanceDir, state);

  return {
    milestoneId: plannedStep.id,
    passed,
    location: completedStep.location,
    screenshotUploaded: Boolean(afterFile),
    screenshotError: screenshotError || null,
    checks: observed.checks,
  };
}

export async function finalizeRunSession({
  state,
  instanceDir,
  remote,
  browser,
  requestedStatus,
  reason,
}) {
  const {jobId, target, space, definition} = state;
  await remote.heartbeat(jobId);

  let closeFailed = false;
  if (space && !state.delegated) {
    try {
      await browser('close', {runId: jobId, target, spaceId: space.spaceId, profileId: space.profileId});
    } catch {
      closeFailed = true;
    }
  }

  const recorded = state.completedMilestones || {};
  const allMilestonesPassed = definition.contract.milestones.every(m => recorded[m.id]?.passed === true);
  const allPicturesPresent = definition.contract.milestones.every(
    m => m.captureScreenshot === false || recorded[m.id]?.screenshot === true,
  );

  let status = requestedStatus;
  if (!status) {
    status = allMilestonesPassed ? 'passed' : 'failed';
  }
  let finalReason =
    reason ||
    (status === 'passed'
      ? 'All milestones and acceptance checks passed.'
      : 'One or more milestones did not pass verification.');

  if (status === 'passed' && !allMilestonesPassed) {
    status = 'failed';
    finalReason = 'Cannot mark trial passed: one or more milestones were not verified via "job checkpoint".';
  }
  if (closeFailed && status === 'passed') {
    status = 'infrastructure_error';
    finalReason = 'Could not close the Ego Lite TaskSpace cleanly at the end of the trial.';
  }
  const scriptStatus = status === 'needs_review' ? (allMilestonesPassed ? 'passed' : 'failed') : status;
  if (status === 'passed' && !allPicturesPresent) {
    status = 'needs_review';
    finalReason = 'All milestone checks passed, but one or more checkpoint screenshots are missing.';
  }

  await remote.event(jobId, {
    type: 'trial_finished',
    actor: state.agentLabel || 'runner',
    message: finalReason,
    outcome: status,
  });
  await remote.finish(jobId, status, {
    script: scriptStatus,
    reason: finalReason,
    evidenceComplete: allMilestonesPassed && allPicturesPresent && !closeFailed,
    reviewMode: 'deterministic',
  });
  await writeActiveJob(instanceDir, null);
  return {jobId, status, reason: finalReason};
}

export async function submitDraftFromText({state, instanceDir, remote, rawJsonText}) {
  await remote.heartbeat(state.jobId);
  const parsed = JSON.parse(rawJsonText);
  const definition = normalizeScenario({...parsed, targetId: state.targetId});
  await remote.submitDraft(state.jobId, definition);
  await writeActiveJob(instanceDir, null);
  return {jobId: state.jobId, status: 'completed', title: definition.title};
}
