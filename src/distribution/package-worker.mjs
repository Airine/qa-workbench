import {parentPort} from 'node:worker_threads';
import {runnerPackage} from './build.mjs';

const {manifest, bytes} = await runnerPackage();
parentPort.postMessage({manifest, bytes}, [bytes.buffer]);
