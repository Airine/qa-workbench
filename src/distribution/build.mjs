import {createHash} from 'node:crypto';
import {mkdir, readFile, stat, writeFile} from 'node:fs/promises';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {zipSync} from 'fflate';
import {runnerInstaller} from './templates.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cliEntry = 'src/runner/cli.mjs';

export async function runnerPackage() {
  const graph = await build({
    absWorkingDir: root,
    entryPoints: [cliEntry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    metafile: true,
    packages: 'external',
  });
  const files = new Set([
    ...Object.keys(graph.metafile.inputs),
    'src/runner/schemas/draft-schema.json',
    'package.json',
  ]);
  const zip = {};
  for (const path of [...files].sort()) {
    if (path.startsWith('..') || path.startsWith('/') || relative(root, join(root, path)) !== path) {
      throw new Error('Unexpected runner module path: ' + path);
    }
    const file = join(root, path);
    zip[path] = [await readFile(file), {os: 3, attrs: ((await stat(file)).mode & 0xffff) << 16}];
  }
  const bytes = zipSync(zip, {level: 6, mtime: new Date(2000, 0, 1)});
  const digest = createHash('sha256').update(bytes).digest('hex');
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  const manifest = {version, sha256: digest, archive: `runner-${digest}.zip`, size: bytes.length};
  return {manifest, bytes};
}

export async function buildRunnerDistribution(output, origin = 'http://127.0.0.1:43286') {
  const {manifest, bytes} = await runnerPackage();
  const installer = await runnerInstaller(manifest.sha256, origin, true);
  await mkdir(output, {recursive: true});
  await writeFile(join(output, manifest.archive), bytes);
  await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest) + '\n');
  await writeFile(join(output, 'install.sh'), installer);
  return {digest: manifest.sha256, manifest};
}
