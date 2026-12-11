import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import test from 'node:test';
import {QaError} from '../src/core/errors.mjs';
import {applyTargetOverride, normalizeTarget, parseTargetsConfig} from '../src/core/target.mjs';
import {normalizeScenario, scenarioDigest} from '../src/core/contract.mjs';
import {validateScreenshot} from '../src/core/evidence.mjs';
import {extractJsonObject, runAgentDraft} from '../src/runner/agents.mjs';
import {renderRunnerSkill} from '../src/runner/skill.mjs';

function makeValidPng() {
  const crcTable = Uint32Array.from({length: 256}, (_, i) => {
    let c = i;
    for (let b = 0; b < 8; b++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    return c;
  });
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const byte of buf) c = (c >>> 8) ^ crcTable[(c ^ byte) & 255];
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0); // width
  ihdr.writeUInt32BE(2, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  // 2 rows, each: filter byte 0 + 2 * 4 RGBA bytes = 9 bytes -> 18 bytes
  const scanlines = Buffer.alloc(18, 0);
  const idat = deflateSync(scanlines);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('target normalization, YAML parsing, and preview URL overrides', () => {
  const parsed = parseTargetsConfig(`
targets:
  - id: vod-staging
    name: "Acme VOD Studio"
    baseUrl: "https://vod.example.com/"
    entryPath: "/studio"
    fixturesDir: "./test-media"
`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'vod-staging');
  assert.equal(parsed[0].baseUrl, 'https://vod.example.com');
  assert.deepEqual(parsed[0].allowedOrigins, ['https://vod.example.com']);

  const preview = applyTargetOverride(parsed[0], 'https://pr-42.preview.example.com');
  assert.equal(preview.baseUrl, 'https://pr-42.preview.example.com');
  assert.ok(preview.allowedOrigins.includes('https://pr-42.preview.example.com'));

  assert.throws(
    () => normalizeTarget({id: 'bad', name: 'Bad', baseUrl: 'http://remote.example.com'}),
    QaError,
  );
});

test('scenario contract validation, VOD media checks, and open question gate', () => {
  const draft = normalizeScenario({
    targetId: 'vod-staging',
    title: 'VOD Spanish Dubbing Flow',
    description: 'Upload clip and verify Spanish output plays back.',
    tags: ['VOD', 'smoke'],
    questions: ['Which MP4 fixture should be used?'],
    contract: {
      objective: 'Verify Spanish dubbing pipeline end-to-end',
      allowWriteActions: true,
      milestones: [
        {
          title: 'Upload clip and start job',
          mode: 'goal',
          goal: 'Upload sample.mp4 and start Spanish dubbing',
          checks: [
            {kind: 'url_contains', label: 'Opened job detail route', value: '/vod/jobs/'},
            {kind: 'media_playable', label: 'Dubbed video plays without error', value: 'video'},
          ],
        },
      ],
    },
  });

  assert.deepEqual(draft.tags, ['vod', 'smoke']);
  assert.equal(draft.steps.length, 1);
  assert.equal(draft.steps[0].id, 'milestone-1');
  assert.match(scenarioDigest(draft), /^[a-f0-9]{64}$/);

  // Unresolved questions must block complete=true (run / publish gate)
  assert.throws(() => normalizeScenario(draft, {complete: true}), /Resolve all open questions/);

  const ready = normalizeScenario({...draft, questions: []}, {complete: true});
  assert.equal(ready.questions.length, 0);
});

test('PNG evidence validator accepts valid browser PNG and rejects tampered data', () => {
  const validPng = makeValidPng();
  validateScreenshot(validPng);

  const corrupted = Buffer.from(validPng);
  corrupted[20] ^= 0xff;
  assert.throws(() => validateScreenshot(corrupted), QaError);
  assert.throws(() => validateScreenshot(Buffer.from('not-a-png')), QaError);
});

test('universal BYOA agent custom command drafting and skill output', async () => {
  const fenced = 'Here is your JSON:\n```json\n{"hello":"world"}\n```\n';
  assert.deepEqual(extractJsonObject(fenced), {hello: 'world'});

  const skillText = renderRunnerSkill({instance: 'vod-runner'});
  assert.ok(skillText.includes('qa-runner --instance vod-runner job claim --json'));
  assert.ok(skillText.includes('job checkpoint <milestone-id>'));
  assert.ok(skillText.includes('ego-browser skill'));

  // Test custom BYOA CLI command (--agent custom --agent-cmd ...)
  const mockOutput = JSON.stringify({
    title: 'VOD Playback Smoke',
    description: 'Open VOD library and check player.',
    role: 'Viewer',
    questions: [],
    contract: {
      objective: 'Confirm VOD player loads',
      allowWriteActions: false,
      maxActionsPerMilestone: 4,
      milestones: [
        {
          title: 'Open VOD library',
          mode: 'navigate',
          goal: '',
          path: '/vod',
          checks: [{kind: 'media_playable', label: 'Player ready', value: 'video'}],
        },
      ],
    },
  });
  const nodeCmd = `${JSON.stringify(process.execPath)} -e 'process.stdin.resume(); process.stdin.on("end", () => console.log(${JSON.stringify(mockOutput)}))'`;
  const generated = await runAgentDraft({
    agentConfig: {agentId: 'custom', agentLabel: 'My Custom Agent', agentCmd: nodeCmd},
    brief: {targetId: 'vod-staging', description: 'Open VOD library and check player.'},
  });
  assert.equal(generated.targetId, 'vod-staging');
  assert.equal(generated.contract.milestones[0].checks[0].kind, 'media_playable');
});
