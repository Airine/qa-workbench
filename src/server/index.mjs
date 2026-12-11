#!/usr/bin/env node
import {mkdir, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {QaError} from '../core/errors.mjs';
import {parseTargetsConfig} from '../core/target.mjs';
import {createQaServer} from './app.mjs';
import {createGithubSync} from './github.mjs';
import {openStore} from './store.mjs';

async function main() {
  const mode = process.argv[2] || 'local';
  if (!['local', 'server'].includes(mode)) {
    throw new Error('Usage: qa-workbench [local|server]');
  }
  const local = mode === 'local';
  const home = resolve(process.env.QA_DATA_DIR || '.runtime/qa-workbench');
  const artifactsDir = join(home, 'evidence');
  await mkdir(artifactsDir, {recursive: true, mode: 0o700});

  let initialTargets = [];
  if (process.env.QA_TARGETS_FILE) {
    const yamlText = await readFile(resolve(process.env.QA_TARGETS_FILE), 'utf8');
    initialTargets = parseTargetsConfig(yamlText);
  }

  const port = Number(process.env.QA_PORT || 43286);
  const host = process.env.QA_BIND || (local ? '127.0.0.1' : '0.0.0.0');
  if (local && host !== '127.0.0.1') {
    throw new Error('Local mode only listens on 127.0.0.1. Use "server" mode for remote access.');
  }
  if (!local && !process.env.QA_ORIGIN) {
    throw new Error('Server mode requires QA_ORIGIN (e.g. https://qa.example.com).');
  }
  const origin = new URL(process.env.QA_ORIGIN || `http://127.0.0.1:${port}`);
  if (!local && origin.protocol !== 'https:') {
    throw new Error('Server mode requires an HTTPS QA_ORIGIN.');
  }

  let githubSync = null;
  const store = openStore(join(home, 'workbench.sqlite'), {
    artifactsDir,
    initialTargets,
    onRunChanged: runId => githubSync?.onRunChanged(runId),
  });
  githubSync = createGithubSync({store, origin, env: process.env});

  const server = await createQaServer({store, origin, local, env: process.env, githubSync});
  await new Promise((done, reject) => server.once('error', reject).listen(port, host, done));
  console.log(`QA Workbench is ready at ${origin.origin} (${local ? 'local' : 'server'} mode)`);

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await new Promise(done => server.close(done));
    store.close();
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main().catch(error => {
    console.error(error instanceof QaError ? error.message : error.message || 'QA Workbench failed to start.');
    process.exitCode = 1;
  });
}
