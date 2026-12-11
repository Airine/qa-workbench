import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateSync} from 'node:zlib';
import test from 'node:test';
import {openStore} from '../src/server/store.mjs';
import {
  finalizeRunSession,
  performHandoffAndWait,
  prepareRunTaskSpace,
  verifyAndRecordCheckpoint,
  writeActiveJob,
} from '../src/runner/job-session.mjs';

function makeValidPng() {
  const crcTable = Uint32Array.from({length: 256}, (_, i) => {
    let c = i;
    for (let b = 0; b < 8; b++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    return c;
  });
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const byte of buf) c = (c >>> 8) ^ crcTable[(c ^ byte) & 255];
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = deflateSync(Buffer.alloc(18, 0));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('Agent-native Ego Lite job session: open TaskSpace, login handoff, checkpoint verification, and finish', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-job-session-'));
  const instanceDir = join(dir, 'instance');
  await mkdtemp(join(dir, 'sub-'));
  const {mkdir} = await import('node:fs/promises');
  await mkdir(instanceDir, {recursive: true, mode: 0o700});

  const store = openStore(join(dir, 'workbench.sqlite'), {
    artifactsDir: join(dir, 'evidence'),
    initialTargets: [
      {
        id: 'vod-app',
        name: 'VOD App',
        baseUrl: 'https://vod.example.com',
        entryPath: '/studio',
      },
    ],
  });

  try {
    const {code} = store.runners.pair('Pi + Ego Runner');
    const device = store.runners.register(code);
    const owner = randomUUID();

    store.runners.dispatch(device.id, 'status', {
      agent: {id: 'pi', label: 'Pi Agent', status: 'ready'},
      browser: 'ego',
      profileId: 'prof-vod',
      profileName: 'VOD Profile',
      workspace: dir,
      capabilities: {generate: true, execute: true},
    });
    store.runners.dispatch(device.id, 'claim', {owner});

    const rev = store.create(
      {
        targetId: 'vod-app',
        title: 'VOD Dubbing Checkpoint',
        description: 'Verify VOD dubbing studio.',
        questions: [],
        contract: {
          objective: 'Open studio and verify dubbed video plays',
          allowWriteActions: true,
          milestones: [
            {
              id: 'm1-studio',
              title: 'Studio video ready',
              mode: 'goal',
              goal: 'Open dubbed video item',
              checks: [{kind: 'media_playable', label: 'Player ready', value: 'video'}],
            },
          ],
        },
      },
      'Aaron',
    );

    const queued = store.enqueue(rev.scenario_id, 1, 'Aaron', {
      runnerId: device.id,
      expectedProfileId: 'prof-vod',
    });

    const {job} = store.runners.dispatch(device.id, 'claim', {owner});
    assert.equal(job.id, queued.id);

    const remote = {
      heartbeat: id => store.runners.dispatch(device.id, 'heartbeat', {owner, id}),
      disconnect: () => store.runners.dispatch(device.id, 'disconnect', {owner}),
      readRun: async id => store.runners.dispatch(device.id, 'read', {owner, id}).run,
      step: (id, step) => store.runners.dispatch(device.id, 'step', {owner, id, requestId: randomUUID(), step}),
      setBuild: (id, build) => store.runners.dispatch(device.id, 'build', {owner, id, requestId: randomUUID(), build}),
      finish: (id, status, result) =>
        store.runners.dispatch(device.id, 'finish', {owner, id, requestId: randomUUID(), status, result}),
      evidence: (id, name, bytes) => store.runners.uploadScreenshot(device.id, owner, id, name, bytes),
      event: (id, event) => store.runners.dispatch(device.id, 'event', {owner, id, requestId: randomUUID(), event}),
      wait: async (id, info) =>
        store.runners.dispatch(device.id, 'wait', {owner, id, requestId: randomUUID(), info}).handoffId,
    };

    let loggedIn = false;
    let closedSpace = false;
    const png = makeValidPng();
    const fakeEgo = async (op) => {
      if (op === 'open') return {spaceId: 42, page: 'p1', profileId: 'prof-vod'};
      if (op === 'probe') {
        return loggedIn
          ? {login: false, actor: 'user-1', tenant: 'ws-1', build: 'build-vod-2026'}
          : {login: true};
      }
      if (op === 'handoff') return {};
      if (op === 'resume') return {};
      if (op === 'checks') {
        return {
          location: '/studio/video-1',
          checks: [{label: 'Player ready', expected: 'playable media', actual: 'readyState=4', passed: true}],
        };
      }
      if (op === 'screenshot') return {png};
      if (op === 'close') {
        closedSpace = true;
        return {};
      }
      throw new Error('Unexpected ego op: ' + op);
    };

    const config = {
      workspace: dir,
      profileId: 'prof-vod',
      agentId: 'pi',
      agentLabel: 'Pi Agent',
    };

    const prepared = await prepareRunTaskSpace({job, config, remote, browser: fakeEgo});
    assert.equal(prepared.space.spaceId, 42);
    assert.equal(prepared.loginRequired, true);

    const state = {
      kind: 'run',
      jobId: job.id,
      owner,
      agentId: 'pi',
      agentLabel: 'Pi Agent',
      targetId: job.targetId,
      target: job.targetConfig,
      definition: job.revision.definition,
      space: prepared.space,
      pageIdentity: prepared.pageIdentity,
      delegated: false,
      completedMilestones: {},
    };
    await writeActiveJob(instanceDir, state);

    // Simulate human completing login in Ego Lite and clicking Resume in Workbench
    const handoffPromise = performHandoffAndWait({
      state,
      instanceDir,
      remote,
      browser: fakeEgo,
      signal: new AbortController().signal,
      pause: async () => {
        const current = store.run(job.id);
        if (current.status === 'waiting_for_human' && current.activeHandoffId) {
          loggedIn = true;
          store.resume(job.id, current.activeHandoffId, 'Aaron');
        }
      },
    });
    const resumed = await handoffPromise;
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.loginRequired, false);

    // Agent completes interactions in Ego Lite and calls `job checkpoint m1-studio`
    const cp = await verifyAndRecordCheckpoint({
      state,
      instanceDir,
      remote,
      browser: fakeEgo,
      milestoneId: 'm1-studio',
      note: 'Dubbed video loaded and playing cleanly.',
    });
    assert.equal(cp.passed, true);
    assert.equal(cp.screenshotUploaded, true);

    // Agent calls `job finish`
    const finalRes = await finalizeRunSession({
      state,
      instanceDir,
      remote,
      browser: fakeEgo,
      requestedStatus: 'passed',
      reason: 'All VOD checks passed.',
    });
    assert.equal(finalRes.status, 'passed');
    assert.equal(closedSpace, true);

    const savedRun = store.run(job.id);
    assert.equal(savedRun.status, 'passed');
    assert.equal(savedRun.app_build, 'build-vod-2026');
    assert.equal(savedRun.evidenceAudit.available, 1);
  } finally {
    store.close();
    await rm(dir, {recursive: true, force: true});
  }
});
