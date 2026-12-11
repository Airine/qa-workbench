import {lstat, mkdir, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {deviceClient, registerDevice, workbenchOrigin} from './client.mjs';

export function instancePath(
  name,
  {home = homedir(), platform = process.platform, dataHome = process.env.XDG_DATA_HOME} = {},
) {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) {
    throw new Error('Use 1–40 lowercase letters, digits, or hyphens for the runner instance name.');
  }
  if (!['darwin', 'linux'].includes(platform)) {
    throw new Error('Install qa-runner on macOS or Linux.');
  }
  const data = dataHome && isAbsolute(dataHome) ? dataHome : join(home, '.local/share');
  const base =
    platform === 'darwin'
      ? join(home, 'Library/Application Support/QAWorkbench')
      : join(data, 'qa-workbench');
  return join(base, 'instances', name);
}

async function privateDirectory(path) {
  await mkdir(path, {recursive: true, mode: 0o700});
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error('Expected an owned private runner directory at ' + path);
  }
}

async function privateFile(path, initial) {
  try {
    await writeFile(path, initial, {mode: 0o600, flag: 'wx'});
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const info = await lstat(path);
  if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error('Expected an owned private runner file at ' + path);
  }
}

export async function prepareInstance(path) {
  await privateDirectory(path);
}

async function deviceDatabase(path) {
  const file = join(path, 'device.sqlite');
  await privateFile(file, '');
  const db = new DatabaseSync(file);
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS device (single INTEGER PRIMARY KEY CHECK(single=1), id TEXT, name TEXT, token TEXT, origin TEXT)',
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const knownDevice = db => db.prepare('SELECT id, name, token, origin FROM device WHERE single=1').get();

export async function loadDevice(path) {
  const db = await deviceDatabase(path);
  try {
    return knownDevice(db);
  } finally {
    db.close();
  }
}

export async function registerInstance(path, origin, getCode) {
  const requested = workbenchOrigin(origin);
  const db = await deviceDatabase(path);
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch {
      throw new Error('Another registration is already in progress for this instance.');
    }
    let device = knownDevice(db);
    let existing = Boolean(device);
    if (device) {
      if (device.origin !== requested) {
        throw new Error('This instance belongs to another QA Workbench URL. Pass a separate --instance NAME.');
      }
      try {
        await deviceClient(device.origin, device.token)('status');
      } catch (error) {
        if (error.status !== 401) throw error;
        existing = false;
      }
    }
    if (!existing) {
      device = await registerDevice(device?.origin || requested, await getCode());
      db.prepare('INSERT OR REPLACE INTO device VALUES(1,?,?,?,?)').run(
        device.id,
        device.name,
        device.token,
        device.origin,
      );
    }
    db.exec('COMMIT');
    return {id: device.id, name: device.name, existing};
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
}
