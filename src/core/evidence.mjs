import {Buffer} from 'node:buffer';
import {createHash} from 'node:crypto';
import {inflateSync} from 'node:zlib';
import {QaError} from './errors.mjs';

export const screenshotName = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,120}\.png$/;
export const screenshotLimit = 8 * 1024 * 1024;
export const screenshotRoute = /^\/_runner\/evidence\/([a-f0-9-]{36})\/([a-z0-9-]+-(?:after|before)\.png)$/;

export function requirePngType(type) {
  if (type?.split(';')[0].trim().toLowerCase() !== 'image/png') {
    throw new QaError('Send a PNG checkpoint screenshot.', 415);
  }
}

const invalid = () => {
  throw new QaError('The checkpoint image is not a valid browser PNG.', 400);
};

const crcTable = Uint32Array.from({length: 256}, (_, i) => {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

export function validateScreenshot(bytes) {
  if (!bytes || bytes.byteLength > screenshotLimit) {
    throw new QaError('Checkpoint screenshot exceeds 8 MiB.', 413);
  }
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (png.length < 57 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') invalid();
  let height, stride, color, depth;
  let palette = false;
  let ended = false;
  let imageEnded = false;
  const compressed = [];
  let chunks = 0;
  for (let offset = 8; offset < png.length;) {
    if (++chunks > 8192 || offset + 12 > png.length) invalid();
    const size = png.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > png.length || crc32(png.subarray(offset + 4, end)) !== png.readUInt32BE(end)) invalid();
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, end);
    if (offset === 8 && type !== 'IHDR') invalid();
    if (type === 'IHDR') {
      if (offset !== 8 || size !== 13) invalid();
      const width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      color = data[9];
      const channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color];
      if (
        !channels ||
        !width ||
        !height ||
        ![1, 2, 4, 8, 16].includes(depth) ||
        (color !== 0 && color !== 3 && depth < 8) ||
        (color === 3 && depth > 8) ||
        data[10] ||
        data[11] ||
        data[12]
      ) {
        invalid();
      }
      stride = 1 + Math.ceil((width * channels * depth) / 8);
      if (stride * height > 32 * 1024 * 1024) invalid();
    } else if (type === 'PLTE') {
      if (
        palette ||
        compressed.length ||
        !size ||
        size % 3 ||
        size > 768 ||
        [0, 4].includes(color) ||
        (color === 3 && size / 3 > 2 ** depth)
      ) {
        invalid();
      }
      palette = true;
    } else if (type === 'IDAT') {
      if (imageEnded || (color === 3 && !palette)) invalid();
      compressed.push(data);
    } else if (type === 'IEND') {
      if (size || !compressed.length || end + 4 !== png.length) invalid();
      ended = true;
    } else if (!/^[a-z][A-Za-z]{3}$/.test(type)) {
      invalid();
    }
    if (compressed.length && type !== 'IDAT') imageEnded = true;
    offset = end + 4;
  }
  if (!ended) invalid();
  let scanlines;
  try {
    scanlines = inflateSync(Buffer.concat(compressed), {maxOutputLength: height * stride + 65536});
  } catch {
    invalid();
  }
  if (scanlines.length !== height * stride) invalid();
  for (let row = 0; row < height; row++) {
    if (scanlines[row * stride] > 4) invalid();
  }
}

const key = (id, name) => 'runs/' + id + '/' + name;

export function createScreenshotEvidence(storage) {
  let local;
  const verified = new Map();

  function verifiedPng(id, file, localFiles, durableFiles) {
    const name = key(id, file);
    if (durableFiles.has(file)) {
      const meta = durableFiles.get(file);
      if (!meta.complete || !meta.size || meta.size > screenshotLimit) return false;
      if (verified.get(name) === meta.digest) return true;
      const bytes = storage.read(name, meta.size);
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== meta.digest) return false;
      try {
        validateScreenshot(bytes);
      } catch (e) {
        if (e instanceof QaError) return false;
        throw e;
      }
      if (verified.size >= 512) verified.delete(verified.keys().next().value);
      verified.set(name, meta.digest);
      return true;
    }
    if (!localFiles.includes(file)) return false;
    const bytes = local?.read(id, file);
    if (!bytes) return false;
    try {
      validateScreenshot(bytes);
    } catch (e) {
      if (e instanceof QaError) return false;
      throw e;
    }
    return true;
  }

  return {
    local(adapter) {
      local = adapter;
    },
    put(run, file, bytes) {
      const plan = run.revision.definition.steps.find(step =>
        ['before', 'after'].some(side => file === step.id + '-' + side + '.png'),
      );
      if (!plan) throw new QaError('Choose a valid checkpoint on this scenario revision.');
      validateScreenshot(bytes);
      storage.write(key(run.id, file), bytes);
    },
    get(id, file) {
      const stored = storage.get(key(id, file));
      if (stored) return stored;
      const bytes = local?.read(id, file);
      if (!bytes) return null;
      validateScreenshot(bytes);
      return {body: bytes, size: bytes.byteLength};
    },
    audit(run) {
      const prefix = key(run.id, '');
      const durableFiles = new Map(
        storage.inventory(prefix).map(row => [row.name.slice(prefix.length), row]),
      );
      const localFiles = local?.list(run.id) ?? [];
      const storedFiles = [
        ...new Set(
          [...durableFiles]
            .filter(([, meta]) => meta.complete)
            .map(([name]) => name)
            .concat(localFiles),
        ),
      ].sort();
      const missing = [];
      const reported = new Map();
      const references = new Map();
      const reserved = new Set();

      for (const step of run.steps) {
        const sides = {before: step.before, after: step.after};
        reported.set(step.id, sides);
        for (const side of ['before', 'after']) {
          delete step[side];
          if (typeof sides[side] === 'string') {
            references.set(sides[side], (references.get(sides[side]) || 0) + 1);
          }
        }
      }
      for (const plan of run.revision.definition.steps) {
        for (const side of ['before', 'after']) reserved.add(plan.id + '-' + side + '.png');
      }

      let expected = 0;
      let available = 0;
      for (const plan of run.revision.definition.steps) {
        const step = run.steps.find(s => s.id === plan.id);
        const required = plan.captureScreenshot !== false;
        if (required) expected++;
        const finished = ['passed', 'failed'].includes(step?.status);
        for (const side of ['before', 'after']) {
          const canonical = plan.id + '-' + side + '.png';
          const ref = reported.get(plan.id)?.[side];
          const alias =
            typeof ref === 'string' &&
            screenshotName.test(ref) &&
            !reserved.has(ref) &&
            references.get(ref) === 1;
          const candidates = alias ? [ref, canonical] : [canonical];
          const exists = candidates.some(name => durableFiles.has(name) || localFiles.includes(name));
          const file = step && candidates.find(name => verifiedPng(run.id, name, localFiles, durableFiles));
          if (file) step[side] = file;
          if (!required || side !== 'after') continue;
          if (file && finished) {
            available++;
            continue;
          }
          const reason = !finished
            ? 'The checkpoint did not finish in this run.'
            : exists
              ? 'The stored checkpoint image is incomplete or invalid.'
              : ref
                ? 'The reported checkpoint image was not found for this checkpoint in this run.'
                : step?.screenshotErrors?.after || 'No checkpoint screenshot was stored for this run.';
          missing.push({stepId: plan.id, side, reason});
        }
      }
      return {expected, available, missing, storedFiles};
    },
  };
}
