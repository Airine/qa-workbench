import {resolve} from 'node:path';
import {buildRunnerDistribution} from './build.mjs';

const out = resolve(process.argv[2] || 'dist/runner');
const origin = process.env.QA_ORIGIN || 'http://127.0.0.1:43286';
const {manifest} = await buildRunnerDistribution(out, origin);
console.log(`Built qa-runner package (${manifest.size} bytes, sha256:${manifest.sha256}) -> ${out}`);
