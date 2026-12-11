import {createHmac, createSign, timingSafeEqual} from 'node:crypto';
import {QaError} from '../core/errors.mjs';

function mintGithubAppJwt(appId, privateKeyPem) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({alg: 'RS256', typ: 'JWT'})).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({iat: nowSec - 60, exp: nowSec + 540, iss: String(appId)}),
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKeyPem).toString('base64url');
  return `${signingInput}.${signature}`;
}

export function normalizeGithubContext(input) {
  if (!input || typeof input !== 'object') return null;
  const owner = String(input.owner || '').trim();
  const repo = String(input.repo || '').trim();
  const sha = String(input.sha || '').trim().toLowerCase();
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
    throw new QaError('GitHub owner and repo are required when binding a run to GitHub.');
  }
  if (!/^[a-f0-9]{40}$/.test(sha)) {
    throw new QaError('GitHub commit sha must be a 40-character hexadecimal SHA.');
  }
  const prNumber = input.prNumber == null ? null : Number(input.prNumber);
  if (prNumber !== null && (!Number.isInteger(prNumber) || prNumber < 1)) {
    throw new QaError('GitHub prNumber must be a positive integer.');
  }
  const checkName = String(input.checkName || 'QA Workbench').trim().slice(0, 100) || 'QA Workbench';
  return {owner, repo, sha, prNumber, checkName};
}

function mapStatusToCheck(status) {
  if (status === 'queued') return {status: 'queued'};
  if (status === 'running') return {status: 'in_progress'};
  if (status === 'waiting_for_human') return {status: 'in_progress', waitingForHuman: true};
  if (status === 'needs_review') return {status: 'completed', conclusion: 'action_required'};
  if (status === 'passed') return {status: 'completed', conclusion: 'success'};
  if (status === 'cancelled') return {status: 'completed', conclusion: 'cancelled'};
  return {status: 'completed', conclusion: 'failure'};
}

function badgeFor(status) {
  const map = {
    queued: '⏳ Queued',
    running: '🔄 Running',
    waiting_for_human: '🔐 Waiting for Ego Lite login handoff',
    needs_review: '👀 Needs human review',
    passed: '✅ Passed',
    failed: '❌ Failed',
    infrastructure_error: '⚠️ Runner error',
    cancelled: '🚫 Cancelled',
  };
  return map[status] || status;
}

export function createGithubSync({store, origin, env = process.env, fetchImpl = fetch}) {
  const staticToken = (env.GITHUB_TOKEN || '').trim();
  const appId = (env.GITHUB_APP_ID || '').trim();
  const privateKey = (env.GITHUB_APP_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  const installationId = (env.GITHUB_APP_INSTALLATION_ID || '').trim();
  const webhookSecret = (env.GITHUB_WEBHOOK_SECRET || '').trim();
  const enabled = Boolean(staticToken || (appId && privateKey && installationId));

  let cachedInstallToken = null;
  let cachedExpires = 0;

  async function resolveToken() {
    if (staticToken) return staticToken;
    if (!enabled) return null;
    if (cachedInstallToken && Date.now() < cachedExpires - 60_000) return cachedInstallToken;
    const jwt = mintGithubAppJwt(appId, privateKey);
    const res = await fetchImpl(
      `https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'User-Agent': 'qa-workbench',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) throw new Error(`GitHub App token exchange returned HTTP ${res.status}`);
    const body = await res.json();
    cachedInstallToken = body.token;
    cachedExpires = body.expires_at ? Date.parse(body.expires_at) : Date.now() + 45 * 60_000;
    return cachedInstallToken;
  }

  async function ghRequest(path, method, payload) {
    const token = await resolveToken();
    if (!token) return null;
    const res = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'qa-workbench',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`GitHub API ${method} ${path} failed (${res.status}): ${errText.slice(0, 240)}`);
    }
    return res.json();
  }

  function renderSuiteSummary(suite) {
    const lines = [
      `Target: \`${suite.targetId}\`${suite.overrideBaseUrl ? ` · Preview: ${suite.overrideBaseUrl}` : ''}`,
      '',
      '| Scenario | Version | Status | Replay |',
      '|---|---|---|---|',
    ];
    for (const r of suite.runs) {
      const replayUrl = new URL(`/#/run/${r.id}`, origin).href;
      lines.push(`| ${r.title} | v${r.version} | ${badgeFor(r.status)} | [Open replay](${replayUrl}) |`);
    }
    if (suite.status === 'waiting_for_human') {
      lines.push('', `> **Login handoff required**: Complete sign-in in Ego Lite and click **Return control to runner** in [QA Workbench](${new URL('/#/runs', origin).href}).`);
    } else if (suite.status === 'needs_review') {
      lines.push('', `> **Human review required**: Approve or reject pending runs in the [Review Queue](${new URL('/#/review', origin).href}) to finalize this check.`);
    }
    return lines.join('\n');
  }

  async function syncSuite(suiteId) {
    const suite = store.ciSuite(suiteId);
    const gh = suite.github;
    if (!enabled || !gh) return;
    const mapped = mapStatusToCheck(suite.status);
    const detailsUrl =
      suite.runs.length === 1
        ? new URL(`/#/run/${suite.runs[0].id}`, origin).href
        : suite.status === 'needs_review'
          ? new URL('/#/review', origin).href
          : new URL('/#/runs', origin).href;

    const summary = renderSuiteSummary(suite);
    const title =
      suite.status === 'passed'
        ? `All ${suite.runs.length} QA scenario(s) passed`
        : suite.status === 'needs_review'
          ? 'Awaiting human review in QA Workbench'
          : suite.status === 'waiting_for_human'
            ? 'Waiting for Ego Lite login handoff'
            : suite.status === 'failed'
              ? 'One or more QA scenarios failed'
              : `Running ${suite.runs.length} QA scenario(s)`;

    const checkPayload = {
      name: gh.checkName || 'QA Workbench',
      head_sha: gh.sha,
      details_url: detailsUrl,
      external_id: `suite:${suite.id}`,
      status: mapped.status,
      ...(mapped.conclusion ? {conclusion: mapped.conclusion, completed_at: new Date().toISOString()} : {}),
      output: {title, summary},
    };

    if (suite.checkRunId) {
      await ghRequest(`/repos/${gh.owner}/${gh.repo}/check-runs/${suite.checkRunId}`, 'PATCH', checkPayload);
    } else {
      const created = await ghRequest(`/repos/${gh.owner}/${gh.repo}/check-runs`, 'POST', checkPayload);
      if (created?.id) store.setSuiteGithubIds(suite.id, {checkRunId: created.id});
    }

    if (gh.prNumber && ['needs_review', 'waiting_for_human', 'passed', 'failed'].includes(suite.status)) {
      const marker = `<!-- qa-workbench-suite:${suite.id} -->`;
      const body = `${marker}\n### QA Workbench · ${badgeFor(suite.status)}\n\n${summary}`;
      if (suite.commentId) {
        await ghRequest(`/repos/${gh.owner}/${gh.repo}/issues/comments/${suite.commentId}`, 'PATCH', {body});
      } else {
        const comment = await ghRequest(`/repos/${gh.owner}/${gh.repo}/issues/${gh.prNumber}/comments`, 'POST', {body});
        if (comment?.id) store.setSuiteGithubIds(suite.id, {commentId: comment.id});
      }
    }
  }

  async function syncSingleRun(run) {
    const gh = run.github;
    if (!enabled || !gh) return;
    const mapped = mapStatusToCheck(run.status);
    const replayUrl = new URL(`/#/run/${run.id}`, origin).href;
    const summaryLines = [
      `Scenario: **${run.revision.definition.title}** (v${run.version})`,
      `Status: ${badgeFor(run.status)}`,
      `Replay: [Open in QA Workbench](${replayUrl})`,
    ];
    if (run.result?.reason) summaryLines.push('', `Reason: ${run.result.reason}`);
    if (run.decision) {
      summaryLines.push('', `Reviewer **${run.decision.actor}** decided **${run.decision.verdict}**: ${run.decision.note}`);
    }
    const payload = {
      name: gh.checkName || `QA · ${run.revision.definition.title}`,
      head_sha: gh.sha,
      details_url: replayUrl,
      external_id: `run:${run.id}`,
      status: mapped.status,
      ...(mapped.conclusion ? {conclusion: mapped.conclusion, completed_at: new Date().toISOString()} : {}),
      output: {
        title: `${badgeFor(run.status)} · ${run.revision.definition.title}`,
        summary: summaryLines.join('\n'),
      },
    };
    if (run.checkRunId) {
      await ghRequest(`/repos/${gh.owner}/${gh.repo}/check-runs/${run.checkRunId}`, 'PATCH', payload);
    } else {
      const created = await ghRequest(`/repos/${gh.owner}/${gh.repo}/check-runs`, 'POST', payload);
      if (created?.id) store.setRunCheckId(run.id, created.id);
    }
  }

  async function onRunChanged(runId) {
    if (!enabled) return;
    try {
      const run = store.run(runId);
      if (run.suiteId) await syncSuite(run.suiteId);
      else if (run.github) await syncSingleRun(run);
    } catch (err) {
      console.error('GitHub check sync failed:', err?.message || err);
    }
  }

  function verifyWebhookSignature(rawBytes, signatureHeader) {
    if (!webhookSecret) throw new QaError('GitHub webhook secret is not configured.', 503);
    const provided = String(signatureHeader || '');
    const expected = 'sha256=' + createHmac('sha256', webhookSecret).update(rawBytes).digest('hex');
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new QaError('Invalid GitHub webhook signature.', 401);
    }
  }

  function handleWebhook(eventName, payload) {
    if (eventName === 'ping') return {ok: true, pong: true};
    if (eventName === 'check_run' && payload?.action === 'rerequested') {
      const externalId = String(payload.check_run?.external_id || '');
      if (externalId.startsWith('suite:')) {
        const prior = store.ciSuite(externalId.slice('suite:'.length));
        const rerun = store.createCiSuite({
          targetId: prior.targetId,
          overrideBaseUrl: prior.overrideBaseUrl,
          scenarioIds: prior.runs.map(r => r.scenario_id),
          publishedOnly: false,
          github: prior.github,
          actor: `GitHub rerun (${payload.sender?.login || 'webhook'})`,
        });
        return {ok: true, suiteId: rerun.id};
      }
      if (externalId.startsWith('run:')) {
        const prior = store.run(externalId.slice('run:'.length), false);
        const rerun = store.enqueue(prior.scenario_id, prior.version, `GitHub rerun (${payload.sender?.login || 'webhook'})`, {
          overrideBaseUrl: prior.overrideBaseUrl,
          github: prior.github,
        });
        return {ok: true, runId: rerun.id};
      }
    }
    return {ok: true, ignored: true};
  }

  return {
    enabled,
    webhookEnabled: Boolean(webhookSecret),
    onRunChanged,
    verifyWebhookSignature,
    handleWebhook,
  };
}
