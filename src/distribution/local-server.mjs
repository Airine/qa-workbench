import {Worker} from 'node:worker_threads';
import {runnerInstaller} from './templates.mjs';

function packageInBackground() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./package-worker.mjs', import.meta.url), {execArgv: []});
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code !== 0) reject(new Error('Runner package worker exited with status ' + code));
    });
  });
}

export function runnerDownloads(build = packageInBackground, nodePath = process.execPath) {
  let current;
  return async function readDownload(path, origin, local = true) {
    if (
      path !== '/runner/install.sh' &&
      path !== '/runner/manifest.json' &&
      !/^\/runner\/runner-[a-f0-9]{64}\.zip$/.test(path)
    ) {
      return null;
    }
    if (!current) {
      current = build().catch(error => {
        current = undefined;
        throw error;
      });
    }
    const {manifest, bytes} = await current;
    if (path === '/runner/install.sh') {
      const body = await runnerInstaller(manifest.sha256, origin, local, local ? nodePath : undefined);
      return {type: 'text/plain; charset=utf-8', body: Buffer.from(body)};
    }
    if (path === '/runner/manifest.json') {
      return {type: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify(manifest) + '\n')};
    }
    if (path === '/runner/' + manifest.archive) {
      return {type: 'application/zip', body: bytes};
    }
    return null;
  };
}
