import {appendFileSync, readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';

function input(name, fallback = '') {
  const key = 'INPUT_' + name.replace(/ /g, '_').replace(/-/g, '_').toUpperCase();
  const raw = process.env[key];
  return raw !== undefined && raw !== '' ? raw.trim() : fallback;
}

function setOutput(name, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (out) appendFileSync(out, `${name}=${String(value).replace(/\r?\n/g, ' ')}\n`);
}

function writeSummary(markdown) {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, markdown + '\n');
}

function detectGithubContext(checkName) {
  const repoFull = process.env.GITHUB_REPOSITORY || '';
  const [owner, repo] = repoFull.split('/');
  let sha = process.env.GITHUB_SHA || '';
  let prNumber = null;
  if (process.env.GITHUB_EVENT_PATH) {
    try {
      const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      if (ev.pull_request?.head?.sha) sha = ev.pull_request.head.sha;
      if (ev.pull_request?.number) prNumber = Number(ev.pull_request.number);
      if (ev.deployment?.sha) sha = ev.deployment.sha;
    } catch {}
  }
  if (!owner || !repo || !/^[a-f0-9]{40}$/i.test(sha)) return null;
  return {owner, repo, sha: sha.toLowerCase(), prNumber, checkName};
}

async function main() {
  const workbenchUrl = input('workbench-url').replace(/\/+$/, '');
  const apiToken = input('api-token');
  const targetId = input('target');
  const overrideBaseUrl = input('override-url') || null;
  const tags = input('tags')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  const scenarioIds = input('scenarios')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const publishedOnly = input('published-only', 'true').toLowerCase() !== 'false';
  const runnerId = input('runner-id') || null;
  const checkName = input('check-name', 'QA Workbench');
  const wait = input('wait', 'false').toLowerCase() === 'true';
  const timeoutMinutes = Math.max(1, Number(input('timeout-minutes', '30')) || 30);
  const failOnNeedsReview = input('fail-on-needs-review', 'true').toLowerCase() !== 'false';

  if (!workbenchUrl || !apiToken || !targetId) {
    throw new Error('workbench-url, api-token, and target inputs are required.');
  }

  const github = detectGithubContext(checkName);
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const triggerRes = await fetch(`${workbenchUrl}/api/ci/runs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      targetId,
      overrideBaseUrl,
      ...(tags.length ? {tags} : {}),
      ...(scenarioIds.length ? {scenarioIds} : {}),
      publishedOnly,
      runnerId,
      github,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  const body = await triggerRes.json().catch(() => ({}));
  if (!triggerRes.ok) {
    throw new Error(body.error || `QA Workbench returned HTTP ${triggerRes.status}`);
  }

  let suite = body;
  console.log(`Triggered QA Workbench suite ${suite.id} (${suite.runs.length} scenario(s)) -> ${workbenchUrl}/#/runs`);
  setOutput('suite-id', suite.id);
  setOutput('workbench-url', `${workbenchUrl}/#/runs`);

  if (wait) {
    const deadline = Date.now() + timeoutMinutes * 60_000;
    while (['running', 'waiting_for_human'].includes(suite.status)) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${timeoutMinutes} minutes waiting for QA Workbench suite ${suite.id}.`);
      }
      await sleep(5000);
      const pollRes = await fetch(`${workbenchUrl}/api/ci/runs/${encodeURIComponent(suite.id)}`, {
        headers,
        signal: AbortSignal.timeout(20_000),
      });
      if (pollRes.ok) {
        suite = await pollRes.json();
        console.log(`Suite ${suite.id} status: ${suite.status}`);
      }
    }
  }

  setOutput('status', suite.status);

  const lines = [
    `### QA Workbench · \`${suite.targetId}\` (${suite.status})`,
    '',
    '| Scenario | Version | Status | Replay |',
    '|---|---|---|---|',
    ...suite.runs.map(r => `| ${r.title} | v${r.version} | \`${r.status}\` | [Open replay](${workbenchUrl}/#/run/${r.id}) |`),
  ];
  writeSummary(lines.join('\n'));

  if (wait) {
    if (suite.status === 'failed') {
      process.exitCode = 1;
    } else if (suite.status === 'needs_review' && failOnNeedsReview) {
      console.error(`Suite ${suite.id} requires human review at ${workbenchUrl}/#/review`);
      process.exitCode = 1;
    }
  }
}

main().catch(err => {
  console.error(err.message || err);
  process.exitCode = 1;
});
