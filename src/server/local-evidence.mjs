import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {QaError} from '../core/errors.mjs';
import {screenshotLimit, screenshotName} from '../core/evidence.mjs';

const chunkBytes = 192 * 1024;

export function sqliteEvidenceStorage(db, transaction) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS evidence_files (
      name TEXT PRIMARY KEY, size INTEGER NOT NULL, digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS evidence_chunks (
      name TEXT NOT NULL REFERENCES evidence_files(name), part INTEGER NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(name, part)
    );
  `);
  const head = name => db.prepare('SELECT size, digest FROM evidence_files WHERE name=?').get(name);

  function write(name, bytes) {
    const digest = createHash('sha256').update(bytes).digest('hex');
    const existing = head(name);
    if (existing) {
      if (existing.digest !== digest) throw new QaError('A different evidence file already exists.', 409);
      return;
    }
    db.prepare('INSERT INTO evidence_files(name,size,digest) VALUES (?,?,?)').run(name, bytes.byteLength, digest);
    const insert = db.prepare('INSERT INTO evidence_chunks(name,part,bytes) VALUES (?,?,?)');
    for (let offset = 0, part = 0; offset < bytes.byteLength; offset += chunkBytes, part++) {
      insert.run(name, part, bytes.subarray(offset, offset + chunkBytes));
    }
  }

  return {
    head,
    write,
    put(name, bytes) {
      transaction(() => write(name, bytes));
    },
    inventory(prefix) {
      return db
        .prepare(
          `SELECT f.name,f.size,f.digest,COUNT(c.part) AS parts,MAX(c.part) AS last,
          COALESCE(SUM(length(c.bytes)),0) AS bytes FROM evidence_files f LEFT JOIN evidence_chunks c ON c.name=f.name
          WHERE f.name GLOB ? GROUP BY f.name ORDER BY f.name`,
        )
        .all(prefix + '*')
        .map(row => ({
          ...row,
          complete:
            row.bytes === row.size &&
            row.parts === Math.ceil(row.size / chunkBytes) &&
            row.last === row.parts - 1,
        }));
    },
    read(name, size) {
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (let part = 0; offset < size; part++) {
        const row = db.prepare('SELECT bytes FROM evidence_chunks WHERE name=? AND part=?').get(name, part);
        if (!row || !row.bytes.byteLength || offset + row.bytes.byteLength > size) return null;
        bytes.set(new Uint8Array(row.bytes), offset);
        offset += row.bytes.byteLength;
      }
      return bytes;
    },
    get(name) {
      const file = head(name);
      if (!file) return null;
      const bytes = this.read(name, file.size);
      if (!bytes) return null;
      return {size: file.size, body: bytes};
    },
  };
}

export function localFilesystemEvidence(root) {
  const directory = id => {
    const dir = join(root, id);
    const stat = lstatSync(dir, {throwIfNoEntry: false});
    return stat?.isDirectory() ? dir : null;
  };
  return {
    list(id) {
      const dir = directory(id);
      return dir
        ? readdirSync(dir, {withFileTypes: true})
            .filter(entry => entry.isFile() && /^[a-zA-Z0-9._-]+$/.test(entry.name))
            .map(entry => entry.name)
        : [];
    },
    read(id, file) {
      const dir = directory(id);
      if (!dir || !screenshotName.test(file)) return null;
      let fd;
      try {
        fd = openSync(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        return stat.isFile() && stat.size > 0 && stat.size <= screenshotLimit ? readFileSync(fd) : null;
      } catch (e) {
        if (['ENOENT', 'ELOOP'].includes(e.code)) return null;
        throw e;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}
