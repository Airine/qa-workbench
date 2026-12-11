import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {unzipSync} from 'fflate';
import {runnerPackage} from '../src/distribution/build.mjs';
import {runnerInstaller} from '../src/distribution/templates.mjs';

test('runner distribution archive is lightweight (<100KB), Playwright-free, and valid bash', async () => {
  const {manifest, bytes} = await runnerPackage();
  assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
  assert.ok(bytes.byteLength < 100 * 1024, `Expected lightweight runner zip <100KB, got ${bytes.byteLength}`);

  const entries = Object.keys(unzipSync(bytes));
  assert.ok(entries.includes('src/runner/cli.mjs'));
  assert.ok(entries.includes('src/runner/agents.mjs'));
  assert.ok(entries.includes('src/runner/skill.mjs'));
  assert.ok(entries.includes('src/runner/schemas/draft-schema.json'));
  assert.ok(!entries.some(e => e.includes('playwright')), 'Runner archive must contain zero Playwright files');

  const dir = await mkdtemp(join(tmpdir(), 'qa-installer-check-'));
  try {
    const localScript = await runnerInstaller(manifest.sha256, 'http://127.0.0.1:43286', true, process.execPath);
    const hostedScript = await runnerInstaller(manifest.sha256, 'https://qa.example.com', false);
    const f1 = join(dir, 'local-install.sh');
    const f2 = join(dir, 'hosted-install.sh');
    await writeFile(f1, localScript);
    await writeFile(f2, hostedScript);
    execFileSync('/bin/bash', ['-n', f1]);
    execFileSync('/bin/bash', ['-n', f2]);

    const skillOut = execFileSync(process.execPath, ['src/runner/cli.mjs', 'skill'], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
    });
    assert.ok(skillOut.includes('[qa-runner:skill] end of guide'));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
