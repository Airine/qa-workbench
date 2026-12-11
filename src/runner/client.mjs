import {setTimeout as sleep} from 'node:timers/promises';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function runId(value) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new Error('Invalid run identifier.');
  return value;
}

export function artifactName(value) {
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,32}-(?:before|after)\.png$/.test(value)) {
    throw new Error('Invalid checkpoint screenshot file name.');
  }
  return value;
}

export function workbenchOrigin(value) {
  let origin;
  try {
    origin = new URL(value || 'http://127.0.0.1:43286');
  } catch {
    throw new Error('Provide a valid QA Workbench URL.');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
  if (
    (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback)) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== '/'
  ) {
    throw new Error('Provide an HTTPS QA Workbench origin (or loopback HTTP development origin).');
  }
  return origin.origin;
}

export function deviceClient(origin, credential) {
  const checkedOrigin = workbenchOrigin(origin);
  return async function request(operation, {data, bytes, owner, retry = false} = {}) {
    if (!/^[a-z0-9./-]+$/.test(operation) || operation.includes('..')) {
      throw new Error('Invalid runner operation.');
    }
    const headers = {Authorization: 'Bearer ' + credential};
    if (owner) headers['X-QA-Runner-Owner'] = owner;
    headers['Content-Type'] = bytes ? 'image/png' : 'application/json';
    let failure;
    for (let attempt = 0; attempt < (retry ? 4 : 1); attempt++) {
      if (attempt) await sleep(350 * 2 ** (attempt - 1));
      let response;
      try {
        response = await fetch(new URL('/_runner/' + operation, checkedOrigin), {
          method: bytes ? 'PUT' : 'POST',
          headers,
          redirect: 'error',
          body: bytes ?? JSON.stringify(data || {}),
          signal: AbortSignal.timeout(bytes ? 90_000 : 25_000),
        });
      } catch {
        failure = new Error('Runner service connection failed.');
        continue;
      }
      if (response.ok) {
        if (response.headers.get('Content-Type')?.includes('application/json')) return response.json();
        await response.arrayBuffer();
        return null;
      }
      await response.body?.cancel();
      failure = new Error(`Workbench returned HTTP ${response.status} for ${operation.split('/')[0]}.`);
      failure.status = response.status;
      if (response.status < 500 && response.status !== 429) throw failure;
    }
    throw failure;
  };
}

export async function registerDevice(origin, code) {
  const checkedOrigin = workbenchOrigin(origin);
  if (!/^qap_[a-zA-Z0-9_-]{43}$/.test(code)) {
    throw new Error('Enter the complete one-time pairing code from QA Workbench.');
  }
  const response = await fetch(new URL('/_runner/register', checkedOrigin), {
    method: 'POST',
    redirect: 'error',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({code}),
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Workbench rejected registration (HTTP ${response.status}). Check the pairing code.`);
  }
  const device = await response.json().catch(() => null);
  if (!device || !/^qad_[A-Za-z0-9_-]{43}$/.test(device.token) || !device.name || typeof device.name !== 'string') {
    throw new Error('Workbench returned an invalid device registration.');
  }
  return {id: runId(device.id), name: device.name, token: device.token, origin: checkedOrigin};
}
