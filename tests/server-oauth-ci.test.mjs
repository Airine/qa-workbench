import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateSync} from 'node:zlib';
import test from 'node:test';
import {createQaServer} from '../src/server/app.mjs';
import {createGithubSync} from '../src/server/github.mjs';
import {openStore} from '../src/server/store.mjs';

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

test('full lifecycle: GitHub OAuth, multi-agent BYOA protocol, login handoff, CI Check Runs & review callback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-workbench-test-'));
  const ghCalls = [];
  let nextCheckId = 500;
  let nextCommentId = 900;

  const fakeGithubFetch = async (url, options = {}) => {
    const u = String(url);
    if (u === 'https://github.com/login/oauth/access_token') {
      return Response.json({access_token: 'mock_oauth_user_token'});
    }
    if (u === 'https://api.github.com/user') {
      return Response.json({id: 4242, login: 'alex', name: 'Alex', avatar_url: 'https://avatars.githubusercontent.com/u/4242'});
    }
    if (u.startsWith('https://api.github.com/user/orgs')) {
      return Response.json([{login: 'acme-org'}]);
    }
    if (u.startsWith('https://api.github.com/repos/')) {
      const body = options.body ? JSON.parse(options.body) : null;
      ghCalls.push({url: u, method: options.method || 'GET', body});
      if (u.endsWith('/check-runs') && options.method === 'POST') {
        return Response.json({id: ++nextCheckId});
      }
      if (u.includes('/issues/') && u.endsWith('/comments') && options.method === 'POST') {
        return Response.json({id: ++nextCommentId});
      }
      return Response.json({ok: true});
    }
    throw new Error('Unexpected fetch URL: ' + u);
  };

  let store;
  let server;
  try {
    const env = {
      GITHUB_CLIENT_ID: 'client_123',
      GITHUB_CLIENT_SECRET: 'secret_456',
      GITHUB_ALLOWED_ORGS: 'acme-org',
      QA_CI_TOKEN: 'ci_secret_token_abc123',
      GITHUB_TOKEN: 'mock_server_checks_token',
      GITHUB_WEBHOOK_SECRET: 'webhook_secret_xyz',
    };

    let githubSync;
    store = openStore(join(dir, 'workbench.sqlite'), {
      artifactsDir: join(dir, 'evidence'),
      onRunChanged: runId => githubSync?.onRunChanged(runId),
    });

    // Bind on ephemeral port
    let baseOrigin = new URL('http://127.0.0.1:0');
    const tempServer = await createQaServer({
      store,
      origin: new URL('http://127.0.0.1:43999'),
      local: true,
      env,
      fetchImpl: fakeGithubFetch,
      skipStaticCheck: true,
    });
    tempServer.close();

    // Start real listening server with exact port in origin
    const port = await new Promise((resolvePort, reject) => {
      const probe = createQaServer({
        store,
        origin: new URL('http://127.0.0.1:0'),
        local: true,
        env,
        fetchImpl: fakeGithubFetch,
        skipStaticCheck: true,
      }).then(s => {
        s.listen(0, '127.0.0.1', () => {
          const p = s.address().port;
          s.close(() => resolvePort(p));
        });
      }, reject);
      return probe;
    });

    baseOrigin = new URL(`http://127.0.0.1:${port}`);
    githubSync = createGithubSync({store, origin: baseOrigin, env, fetchImpl: fakeGithubFetch});
    server = await createQaServer({
      store,
      origin: baseOrigin,
      local: true,
      env,
      githubSync,
      fetchImpl: fakeGithubFetch,
      skipStaticCheck: true,
    });
    await new Promise((done, reject) => server.once('error', reject).listen(port, '127.0.0.1', done));

    // 1. Unauthenticated check when GitHub OAuth is enabled
    const status0 = await (await fetch(`${baseOrigin.origin}/api/auth/status`)).json();
    assert.equal(status0.authenticated, false);
    assert.equal(status0.oauthEnabled, true);
    const unauthApi = await fetch(`${baseOrigin.origin}/api/scenarios`);
    assert.equal(unauthApi.status, 401);

    // 2. Complete GitHub OAuth sign-in flow
    const loginStart = await fetch(`${baseOrigin.origin}/auth/github`, {redirect: 'manual'});
    assert.equal(loginStart.status, 302);
    const stateCookie = loginStart.headers.getSetCookie()[0].split(';')[0];
    const redirectLocation = new URL(loginStart.headers.get('location'));
    const stateParam = redirectLocation.searchParams.get('state');
    assert.ok(stateParam);

    const callbackRes = await fetch(
      `${baseOrigin.origin}/auth/github/callback?code=oauth_code_1&state=${encodeURIComponent(stateParam)}`,
      {redirect: 'manual', headers: {Cookie: stateCookie}},
    );
    assert.equal(callbackRes.status, 302);
    const sessionCookie = callbackRes.headers
      .getSetCookie()
      .find(c => c.startsWith('qa_session='))
      .split(';')[0];
    assert.ok(sessionCookie);

    const uiHeaders = {
      Cookie: sessionCookie,
      Origin: baseOrigin.origin,
      'Content-Type': 'application/json',
    };

    const status1 = await (await fetch(`${baseOrigin.origin}/api/auth/status`, {headers: {Cookie: sessionCookie}})).json();
    assert.equal(status1.authenticated, true);
    assert.equal(status1.actor.login, 'alex');
    assert.equal(status1.actor.role, 'reviewer');

    // 3. Create VOD Target
    const targetRes = await fetch(`${baseOrigin.origin}/api/targets`, {
      method: 'POST',
      headers: uiHeaders,
      body: JSON.stringify({
        id: 'vod-staging',
        name: 'VOD Staging',
        baseUrl: 'https://vod.example.com',
        entryPath: '/vod',
        fixturesDir: './test-media',
      }),
    });
    assert.equal(targetRes.status, 200);

    // 4. Pair TWO universal BYOA runners: one Claude Code CLI runner, one External Skill Agent runner
    const pair1 = await (
      await fetch(`${baseOrigin.origin}/api/runners/pair`, {
        method: 'POST',
        headers: uiHeaders,
        body: JSON.stringify({name: 'Claude Mac Runner'}),
      })
    ).json();
    const reg1 = await (
      await fetch(`${baseOrigin.origin}/_runner/register`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({code: pair1.code}),
      })
    ).json();
    assert.match(reg1.token, /^qad_/);

    const runnerHeaders = {
      Authorization: `Bearer ${reg1.token}`,
      'Content-Type': 'application/json',
    };
    const owner = randomUUID();

    // Report Claude Code + Ego Lite capabilities (NOT restricted to Codex!)
    const capRes = await (
      await fetch(`${baseOrigin.origin}/_runner/status`, {
        method: 'POST',
        headers: runnerHeaders,
        body: JSON.stringify({
          agent: {id: 'claude', label: 'Claude Code', status: 'ready'},
          browser: 'ego',
          profileId: 'ego-prof-1',
          profileName: 'Work Profile',
          workspace: '/workspace/vod-app',
          targetLogins: {'vod-staging': 'signed_in'},
          capabilities: {generate: true, execute: true},
        }),
      })
    ).json();
    assert.equal(capRes.agent.id, 'claude');
    assert.equal(capRes.capabilities.execute, true);

    // Also verify External Agent (Skill mode) capability acceptance!
    const pair2 = await (
      await fetch(`${baseOrigin.origin}/api/runners/pair`, {
        method: 'POST',
        headers: uiHeaders,
        body: JSON.stringify({name: 'Antigravity External Agent'}),
      })
    ).json();
    const reg2 = await (
      await fetch(`${baseOrigin.origin}/_runner/register`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({code: pair2.code}),
      })
    ).json();
    const extCap = await (
      await fetch(`${baseOrigin.origin}/_runner/status`, {
        method: 'POST',
        headers: {Authorization: `Bearer ${reg2.token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({
          agent: {id: 'external', label: 'Antigravity (Skill)', status: 'external'},
          browser: 'ego',
          profileId: 'ego-prof-1',
          profileName: 'Work Profile',
          capabilities: {generate: true, execute: true},
        }),
      })
    ).json();
    assert.equal(extCap.agent.status, 'external');
    assert.equal(extCap.capabilities.execute, true);

    // Poll once on runner 1 so it becomes online
    await fetch(`${baseOrigin.origin}/_runner/claim`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({owner}),
    });

    // 5. Create, run trial (with Ego Lite Login Handoff + Resume + PNG upload), and publish scenario!
    const scenarioDef = {
      targetId: 'vod-staging',
      title: 'VOD Upload & Playback',
      role: 'Operator',
      description: 'Upload clip and verify dubbed video plays.',
      tags: ['smoke', 'vod'],
      questions: [],
      contract: {
        objective: 'Verify VOD dubbing playback',
        allowWriteActions: true,
        milestones: [
          {
            id: 'm1-player',
            title: 'Verify dubbed player ready',
            mode: 'goal',
            goal: 'Open dubbed video item and verify playback',
            checks: [{kind: 'media_playable', label: 'Video plays without error', value: 'video'}],
          },
        ],
      },
    };
    const createdScenario = await (
      await fetch(`${baseOrigin.origin}/api/scenarios`, {
        method: 'POST',
        headers: uiHeaders,
        body: JSON.stringify(scenarioDef),
      })
    ).json();
    assert.equal(createdScenario.version, 1);

    // Enqueue trial run
    const trialRun = await (
      await fetch(`${baseOrigin.origin}/api/scenarios/${createdScenario.scenario_id}/versions/1/run`, {
        method: 'POST',
        headers: uiHeaders,
        body: JSON.stringify({runnerId: reg1.id, expectedProfileId: 'ego-prof-1'}),
      })
    ).json();

    // Runner claims trial
    const claimed1 = await (
      await fetch(`${baseOrigin.origin}/_runner/claim`, {
        method: 'POST',
        headers: runnerHeaders,
        body: JSON.stringify({owner}),
      })
    ).json();
    assert.equal(claimed1.job.id, trialRun.id);

    // Runner triggers Ego Lite Human Login Handoff
    const waitRes = await (
      await fetch(`${baseOrigin.origin}/_runner/wait`, {
        method: 'POST',
        headers: runnerHeaders,
        body: JSON.stringify({
          owner,
          id: trialRun.id,
          requestId: randomUUID(),
          info: {spaceId: 7, page: 'p1', message: 'Sign in to VOD Staging in Ego Lite'},
        }),
      })
    ).json();
    assert.ok(waitRes.handoffId);

    const waitingState = await (
      await fetch(`${baseOrigin.origin}/api/runs/${trialRun.id}`, {headers: {Cookie: sessionCookie}})
    ).json();
    assert.equal(waitingState.status, 'waiting_for_human');

    // Human signs in and clicks "Return control to runner"
    const resumedState = await (
      await fetch(`${baseOrigin.origin}/api/runs/${trialRun.id}/resume`, {
        method: 'POST',
        headers: uiHeaders,
        body: JSON.stringify({handoffId: waitRes.handoffId}),
      })
    ).json();
    assert.equal(resumedState.status, 'running');

    // Runner uploads PNG checkpoint screenshot + passing step + finishes
    const png = makeValidPng();
    const uploadRes = await fetch(`${baseOrigin.origin}/_runner/evidence/${trialRun.id}/m1-player-after.png`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${reg1.token}`,
        'X-QA-Runner-Owner': owner,
        'Content-Type': 'image/png',
      },
      body: png,
    });
    assert.equal(uploadRes.status, 200);

    await fetch(`${baseOrigin.origin}/_runner/step`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        owner,
        id: trialRun.id,
        requestId: randomUUID(),
        step: {
          id: 'm1-player',
          title: 'Verify dubbed player ready',
          action: 'goal',
          position: 0,
          status: 'passed',
          after: 'm1-player-after.png',
          checks: [{label: 'Video plays without error', expected: 'playable media', actual: 'readyState=4', passed: true}],
        },
      }),
    });

    await fetch(`${baseOrigin.origin}/_runner/finish`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        owner,
        id: trialRun.id,
        requestId: randomUUID(),
        status: 'passed',
        result: {script: 'passed', reason: 'All checks passed', evidenceComplete: true},
      }),
    });

    const finishedTrial = await (
      await fetch(`${baseOrigin.origin}/api/runs/${trialRun.id}`, {headers: {Cookie: sessionCookie}})
    ).json();
    assert.equal(finishedTrial.status, 'passed');

    // Publish version 1 now that trial passed!
    const pubRes = await fetch(`${baseOrigin.origin}/api/scenarios/${createdScenario.scenario_id}/versions/1/publish`, {
      method: 'POST',
      headers: uiHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(pubRes.status, 200);

    // 6. Trigger CI Suite via QA_CI_TOKEN (simulating GitHub Actions PR gate!)
    const sha = 'a'.repeat(40);
    const ciTrigger = await fetch(`${baseOrigin.origin}/api/ci/runs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.QA_CI_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetId: 'vod-staging',
        overrideBaseUrl: 'https://pr-99.vod-preview.example.com',
        tags: ['vod'],
        github: {owner: 'acme-org', repo: 'vod-app', sha, prNumber: 99, checkName: 'QA Workbench'},
      }),
    });
    assert.equal(ciTrigger.status, 202);
    const ciSuite = await ciTrigger.json();
    assert.equal(ciSuite.runs.length, 1);
    const ciRunId = ciSuite.runs[0].id;

    // Wait a tick for async GitHub Check Run creation
    await new Promise(r => setTimeout(r, 50));
    assert.ok(ghCalls.some(c => c.method === 'POST' && c.url.endsWith('/check-runs')));

    // Runner claims CI run, uploads PNG + passing checks, but requests human review (`needs_review`)
    const claimedCi = await (
      await fetch(`${baseOrigin.origin}/_runner/claim`, {
        method: 'POST',
        headers: runnerHeaders,
        body: JSON.stringify({owner}),
      })
    ).json();
    assert.equal(claimedCi.job.id, ciRunId);
    assert.equal(claimedCi.job.targetConfig.baseUrl, 'https://pr-99.vod-preview.example.com');

    await fetch(`${baseOrigin.origin}/_runner/evidence/${ciRunId}/m1-player-after.png`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${reg1.token}`,
        'X-QA-Runner-Owner': owner,
        'Content-Type': 'image/png',
      },
      body: png,
    });
    await fetch(`${baseOrigin.origin}/_runner/step`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        owner,
        id: ciRunId,
        requestId: randomUUID(),
        step: {
          id: 'm1-player',
          title: 'Verify dubbed player ready',
          action: 'goal',
          position: 0,
          status: 'passed',
          after: 'm1-player-after.png',
          checks: [{label: 'Video plays without error', expected: 'playable media', actual: 'readyState=4', passed: true}],
        },
      }),
    });
    await fetch(`${baseOrigin.origin}/_runner/finish`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        owner,
        id: ciRunId,
        requestId: randomUUID(),
        status: 'needs_review',
        result: {script: 'passed', reason: 'Flagged for visual subtitle check', evidenceComplete: true},
      }),
    });

    await new Promise(r => setTimeout(r, 50));
    // Verify GitHub Check Run was updated to action_required AND PR sticky comment was posted!
    assert.ok(ghCalls.some(c => c.body?.conclusion === 'action_required'));
    assert.ok(ghCalls.some(c => c.url.endsWith('/issues/99/comments') && c.method === 'POST'));

    // 7. Human Reviewer approves in Workbench UI -> automatically turns GitHub Check Run GREEN (`success`)!
    const decisionRes = await fetch(`${baseOrigin.origin}/api/runs/${ciRunId}/decision`, {
      method: 'POST',
      headers: uiHeaders,
      body: JSON.stringify({verdict: 'passed', note: 'Subtitles and audio sync verified in screenshot.'}),
    });
    assert.equal(decisionRes.status, 200);
    await new Promise(r => setTimeout(r, 50));
    assert.ok(ghCalls.some(c => c.body?.conclusion === 'success'));

    // 8. Test GitHub Webhook check_run.rerequested
    const webhookPayload = JSON.stringify({
      action: 'rerequested',
      sender: {login: 'alex'},
      check_run: {external_id: `suite:${ciSuite.id}`},
    });
    const sig = 'sha256=' + createHmac('sha256', env.GITHUB_WEBHOOK_SECRET).update(webhookPayload).digest('hex');
    const hookRes = await fetch(`${baseOrigin.origin}/api/webhooks/github`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'check_run',
        'X-Hub-Signature-256': sig,
      },
      body: webhookPayload,
    });
    assert.equal(hookRes.status, 200);
    const hookBody = await hookRes.json();
    assert.ok(hookBody.suiteId);
  } finally {
    if (server) await new Promise(done => server.close(done));
    store?.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('1-click GitHub App manifest setup rejects unauthorized owners and persists credentials for allowed owners', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-manifest-setup-'));
  let manifestOwner = 'intruder';
  const fakeFetch = async url => {
    if (String(url).includes('/app-manifests/')) {
      return Response.json({
        id: 888999,
        slug: 'qa-workbench-test',
        owner: {login: manifestOwner},
        client_id: 'Iv23liTestClientId',
        client_secret: 'secret_from_manifest',
        webhook_secret: 'whsec_from_manifest',
        pem: '-----BEGIN RSA PRIVATE KEY-----\nMOCK\n-----END RSA PRIVATE KEY-----',
      });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  let store;
  let server;
  try {
    store = openStore(join(dir, 'workbench.sqlite'));
    const env = {GITHUB_ALLOWED_USERS: 'Airine', GITHUB_ALLOWED_ORGS: 'acme-org'};
    const port = await new Promise((resolvePort, reject) => {
      createQaServer({
        store,
        origin: new URL('http://127.0.0.1:0'),
        local: false,
        env,
        fetchImpl: fakeFetch,
        skipStaticCheck: true,
      }).then(s => {
        s.listen(0, '127.0.0.1', () => {
          const p = s.address().port;
          s.close(() => resolvePort(p));
        });
      }, reject);
    });
    const origin = new URL(`http://127.0.0.1:${port}`);
    server = await createQaServer({
      store,
      origin,
      local: false,
      env,
      fetchImpl: fakeFetch,
      skipStaticCheck: true,
    });
    await new Promise((done, reject) => server.once('error', reject).listen(port, '127.0.0.1', done));

    const st0 = await (await fetch(`${origin.origin}/api/auth/status`)).json();
    assert.equal(st0.oauthEnabled, false);
    assert.equal(st0.setupAvailable, true);

    const setupPage = await fetch(`${origin.origin}/auth/github/setup`);
    assert.equal(setupPage.status, 200);
    const setupCookie = setupPage.headers.getSetCookie()[0].split(';')[0];
    const html = await setupPage.text();
    const stateMatch = html.match(/apps\/new\?state=([^"&]+)/);
    assert.ok(stateMatch);
    const state = decodeURIComponent(stateMatch[1]);

    // Unauthorized GitHub account attempting to claim setup must be rejected with 403
    const badCb = await fetch(
      `${origin.origin}/auth/github/setup/callback?code=temp_code_1&state=${encodeURIComponent(state)}`,
      {redirect: 'manual', headers: {Cookie: setupCookie}},
    );
    assert.equal(badCb.status, 403);
    assert.equal(store.getSetting('github_client_id'), '');

    // Authorized owner ('Airine') succeeds, stores credentials, and redirects straight to /auth/github
    manifestOwner = 'Airine';
    const goodCb = await fetch(
      `${origin.origin}/auth/github/setup/callback?code=temp_code_2&state=${encodeURIComponent(state)}`,
      {redirect: 'manual', headers: {Cookie: setupCookie}},
    );
    assert.equal(goodCb.status, 302);
    assert.equal(goodCb.headers.get('location'), '/auth/github');
    assert.equal(store.getSetting('github_client_id'), 'Iv23liTestClientId');

    const st1 = await (await fetch(`${origin.origin}/api/auth/status`)).json();
    assert.equal(st1.oauthEnabled, true);
    assert.equal(st1.setupAvailable, false);
  } finally {
    if (server) await new Promise(done => server.close(done));
    store?.close();
    await rm(dir, {recursive: true, force: true});
  }
});
