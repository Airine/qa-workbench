import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {QaError} from '../core/errors.mjs';
import {applyTargetOverride, normalizeTarget} from '../core/target.mjs';
import {exportContractSource, normalizeScenario, scenarioDigest} from '../core/contract.mjs';
import {createScreenshotEvidence} from '../core/evidence.mjs';
import {localFilesystemEvidence, sqliteEvidenceStorage} from './local-evidence.mjs';

const json = JSON.stringify;
const parse = value => (value == null ? null : JSON.parse(value));
const now = () => new Date().toISOString();
const sha256 = value => createHash('sha256').update(value).digest('hex');
const secret = prefix => prefix + randomBytes(32).toString('base64url');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const pairingCodePattern = /^qap_[A-Za-z0-9_-]{43}$/;
const deviceTokenPattern = /^qad_[A-Za-z0-9_-]{43}$/;
const grantLifetime = 10 * 60_000;
const leaseLifetime = 60_000;
const finalStates = ['passed', 'failed', 'needs_review', 'infrastructure_error', 'cancelled'];

const bounded = (s, n) =>
  typeof s === 'string' && s.length <= n && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s);

const emptyCapabilities = {
  agent: {id: null, label: null, status: 'unavailable'},
  browser: 'unavailable',
  profileId: null,
  profileName: null,
  targetLogins: {},
  workspace: null,
  capabilities: {generate: false, execute: false},
};

function normalizeDeviceReport(data) {
  const rawAgent = data.agent && typeof data.agent === 'object' ? data.agent : null;
  if (
    !rawAgent ||
    !bounded(String(rawAgent.id || ''), 40) ||
    !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(String(rawAgent.id || '')) ||
    !bounded(String(rawAgent.label || ''), 80) ||
    !String(rawAgent.label || '').trim() ||
    !['ready', 'signed_out', 'unavailable', 'external'].includes(rawAgent.status) ||
    !['ego', 'unavailable'].includes(data.browser) ||
    typeof data.capabilities?.generate !== 'boolean' ||
    typeof data.capabilities?.execute !== 'boolean'
  ) {
    throw new QaError('Invalid device capability report.');
  }
  const details = {};
  for (const field of ['profileId', 'profileName', 'workspace']) {
    if (data[field] != null && !bounded(String(data[field]), field === 'workspace' ? 1024 : 160)) {
      throw new QaError('Invalid device details.');
    }
    details[field] = data[field] == null ? null : String(data[field]);
  }
  const targetLogins = {};
  if (data.targetLogins && typeof data.targetLogins === 'object' && !Array.isArray(data.targetLogins)) {
    for (const [k, v] of Object.entries(data.targetLogins).slice(0, 64)) {
      if (bounded(k, 64) && ['signed_in', 'signed_out', 'unknown'].includes(v)) {
        targetLogins[k] = v;
      }
    }
  }
  const agentReady = rawAgent.status === 'ready' || rawAgent.status === 'external';
  return {
    agent: {
      id: String(rawAgent.id),
      label: String(rawAgent.label).trim(),
      status: rawAgent.status,
    },
    browser: data.browser,
    targetLogins,
    ...details,
    capabilities: {
      generate: agentReady && data.capabilities.generate,
      execute:
        agentReady &&
        data.browser === 'ego' &&
        Boolean(details.profileId?.trim()) &&
        data.capabilities.execute,
    },
  };
}

export const defaultStarterTarget = {
  id: 'default',
  name: 'Default Web Target',
  description: 'Configure your application base URL and login paths in Targets.',
  baseUrl: 'http://127.0.0.1:3000',
  entryPath: '/',
  auth: {
    loginPaths: ['/login', '/signin', '/auth'],
    loginSelectors: ['input[type=password]', 'input[autocomplete=one-time-code]'],
    readySelector: 'main, [role=main], h1, body',
  },
  routes: {},
  privacyMask: {mode: 'selectors', selectors: ['[data-qa-redact]']},
};

export function openStore(dbPath, {artifactsDir, initialTargets = [], onRunChanged} = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;');

  const transaction = callback => {
    if (db.isTransaction) return callback();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };

  db.exec(`
    CREATE TABLE IF NOT EXISTS targets (
      id TEXT PRIMARY KEY,
      config TEXT NOT NULL,
      created TEXT NOT NULL,
      updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scenarios (
      id TEXT PRIMARY KEY,
      target_id TEXT NOT NULL REFERENCES targets(id),
      archived INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS revisions (
      scenario_id TEXT REFERENCES scenarios(id),
      version INTEGER,
      definition TEXT NOT NULL,
      digest TEXT NOT NULL,
      script TEXT NOT NULL,
      author TEXT NOT NULL,
      created TEXT NOT NULL,
      published TEXT,
      publisher TEXT,
      PRIMARY KEY (scenario_id, version)
    );
    CREATE TABLE IF NOT EXISTS runner_pairings (
      code_hash TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runner_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      last_seen INTEGER NOT NULL,
      revoked_at INTEGER,
      lease_owner TEXT,
      lease_expires INTEGER NOT NULL DEFAULT 0,
      report TEXT,
      polled INTEGER NOT NULL DEFAULT 0,
      poll_owner TEXT
    );
    CREATE TABLE IF NOT EXISTS device_requests (
      device TEXT NOT NULL,
      owner TEXT NOT NULL,
      request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      response TEXT NOT NULL,
      PRIMARY KEY (device, owner, request_id)
    );
    CREATE TABLE IF NOT EXISTS drafts (
      id TEXT PRIMARY KEY,
      runner_id TEXT NOT NULL REFERENCES runner_devices(id),
      target_id TEXT NOT NULL,
      brief TEXT NOT NULL,
      status TEXT NOT NULL,
      owner TEXT,
      created TEXT NOT NULL,
      definition TEXT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS ci_suites (
      id TEXT PRIMARY KEY,
      target_id TEXT NOT NULL,
      override_base_url TEXT,
      requested_by TEXT NOT NULL,
      created TEXT NOT NULL,
      github TEXT,
      check_run_id INTEGER,
      comment_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      scenario_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      target_id TEXT NOT NULL,
      override_base_url TEXT,
      suite_id TEXT REFERENCES ci_suites(id),
      status TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      created TEXT NOT NULL,
      started TEXT,
      finished TEXT,
      app_build TEXT,
      runner_id TEXT,
      assigned_profile_id TEXT,
      handoff_id TEXT,
      owner TEXT,
      result TEXT,
      decision TEXT,
      github TEXT,
      check_run_id INTEGER,
      FOREIGN KEY (scenario_id, version) REFERENCES revisions(scenario_id, version)
    );
    CREATE TABLE IF NOT EXISTS steps (
      run_id TEXT REFERENCES runs(id),
      step_id TEXT,
      position INTEGER NOT NULL,
      evidence TEXT NOT NULL,
      PRIMARY KEY (run_id, step_id)
    );
    CREATE TABLE IF NOT EXISTS run_events (
      run_id TEXT NOT NULL REFERENCES runs(id),
      seq INTEGER NOT NULL,
      created TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (run_id, seq)
    );
    CREATE TABLE IF NOT EXISTS users (
      github_id INTEGER PRIMARY KEY,
      login TEXT NOT NULL,
      name TEXT NOT NULL,
      avatar_url TEXT,
      role TEXT NOT NULL,
      updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      github_id INTEGER NOT NULL REFERENCES users(github_id),
      expires INTEGER NOT NULL,
      created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runs_queue ON runs(status, runner_id, created);
    CREATE INDEX IF NOT EXISTS runs_suite ON runs(suite_id);
    CREATE INDEX IF NOT EXISTS runs_revision_status ON runs(scenario_id, version, status);
  `);

  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const write = (sql, ...args) => db.prepare(sql).run(...args);

  const rawStorage = sqliteEvidenceStorage(db, transaction);
  const screenshots = createScreenshotEvidence(rawStorage);
  if (artifactsDir) screenshots.local(localFilesystemEvidence(artifactsDir));

  const notifyRun = id => {
    if (typeof onRunChanged === 'function') {
      queueMicrotask(() => {
        try {
          onRunChanged(id);
        } catch (err) {
          console.error('Run state listener error:', err?.message || err);
        }
      });
    }
  };

  // Seed targets
  transaction(() => {
    for (const item of initialTargets) {
      const normalized = normalizeTarget(item);
      const ts = now();
      write(
        `INSERT INTO targets(id, config, created, updated) VALUES (?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET config=excluded.config, updated=excluded.updated`,
        normalized.id,
        json(normalized),
        ts,
        ts,
      );
    }
    if (!one('SELECT id FROM targets LIMIT 1')) {
      const normalized = normalizeTarget(defaultStarterTarget);
      const ts = now();
      write('INSERT INTO targets(id, config, created, updated) VALUES (?,?,?,?)', normalized.id, json(normalized), ts, ts);
    }
  });

  // --- Targets ---
  function listTargets() {
    return all('SELECT id, config, created, updated FROM targets ORDER BY name_sort, id', ).length
      ? []
      : [];
  }

  function targets() {
    return all('SELECT config, created, updated FROM targets ORDER BY id').map(row => ({
      ...parse(row.config),
      created: row.created,
      updated: row.updated,
    }));
  }

  function getTarget(id) {
    const row = one('SELECT config, created, updated FROM targets WHERE id=?', id);
    if (!row) throw new QaError(`Target "${id}" not found.`, 404);
    return {...parse(row.config), created: row.created, updated: row.updated};
  }

  function saveTarget(input) {
    const normalized = normalizeTarget(input);
    const ts = now();
    write(
      `INSERT INTO targets(id, config, created, updated) VALUES (?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET config=excluded.config, updated=excluded.updated`,
      normalized.id,
      json(normalized),
      ts,
      ts,
    );
    return getTarget(normalized.id);
  }

  function deleteTarget(id) {
    getTarget(id);
    if (one('SELECT 1 FROM scenarios WHERE target_id=? LIMIT 1', id)) {
      throw new QaError('Archive or reassign scenarios using this target before deleting it.', 409);
    }
    if (all('SELECT id FROM targets').length <= 1) {
      throw new QaError('Keep at least one target in the workspace.', 409);
    }
    write('DELETE FROM targets WHERE id=?', id);
  }

  // --- Auth Users & Sessions ---
  function upsertUser({githubId, login, name, avatarUrl, role}) {
    const ts = now();
    write(
      `INSERT INTO users(github_id, login, name, avatar_url, role, updated) VALUES (?,?,?,?,?,?)
       ON CONFLICT(github_id) DO UPDATE SET login=excluded.login, name=excluded.name, avatar_url=excluded.avatar_url, role=excluded.role, updated=excluded.updated`,
      githubId,
      login,
      name || login,
      avatarUrl || null,
      role,
      ts,
    );
  }

  function createSession(user, ttlMs = 7 * 24 * 3600_000) {
    return transaction(() => {
      upsertUser(user);
      const token = secret('qas_');
      const expires = Date.now() + ttlMs;
      write('DELETE FROM sessions WHERE expires<=?', Date.now());
      write('INSERT INTO sessions(token_hash, github_id, expires, created) VALUES (?,?,?,?)', sha256(token), user.githubId, expires, now());
      return {token, expiresAt: new Date(expires).toISOString()};
    });
  }

  function authenticateSession(token) {
    if (typeof token !== 'string' || !/^qas_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = one(
      `SELECT u.github_id AS githubId, u.login, u.name, u.avatar_url AS avatarUrl, u.role
       FROM sessions s JOIN users u ON u.github_id=s.github_id
       WHERE s.token_hash=? AND s.expires>?`,
      sha256(token),
      Date.now(),
    );
    return row ? {...row} : null;
  }

  function deleteSession(token) {
    if (typeof token === 'string' && token) {
      write('DELETE FROM sessions WHERE token_hash=?', sha256(token));
    }
  }

  function getSetting(key) {
    return one('SELECT value FROM settings WHERE key=?', key)?.value ?? '';
  }

  function setSetting(key, value) {
    write(
      `INSERT INTO settings(key, value, updated) VALUES (?,?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated`,
      key,
      String(value ?? ''),
      now(),
    );
  }

  // --- Scenarios & Revisions ---
  function requireScenario(id) {
    const s = one('SELECT * FROM scenarios WHERE id=?', id);
    if (!s) throw new QaError('Scenario not found.', 404);
    return s;
  }

  function revision(id, version) {
    const r = one('SELECT * FROM revisions WHERE scenario_id=? AND version=?', id, version);
    if (!r) throw new QaError('Scenario version not found.', 404);
    const definition = parse(r.definition);
    return {...r, definition, script: r.script || exportContractSource(definition)};
  }

  function addRevision(id, version, input, actor) {
    const def = normalizeScenario(input);
    getTarget(def.targetId);
    const ts = now();
    write('UPDATE scenarios SET target_id=? WHERE id=?', def.targetId, id);
    write(
      'INSERT INTO revisions (scenario_id, version, definition, digest, script, author, created) VALUES (?,?,?,?,?,?,?)',
      id,
      version,
      json(def),
      scenarioDigest(def),
      exportContractSource(def),
      actor,
      ts,
    );
    return revision(id, version);
  }

  function createScenario(input, actor, id = randomUUID()) {
    const def = normalizeScenario(input);
    getTarget(def.targetId);
    return transaction(() => {
      write('INSERT INTO scenarios (id, target_id, created) VALUES (?,?,?)', id, def.targetId, now());
      return addRevision(id, 1, def, actor);
    });
  }

  function library({targetId} = {}) {
    const rows = all(
      `SELECT s.id, s.target_id AS targetId, s.archived, r.version, r.created AS updated, r.definition,
          (SELECT MAX(version) FROM revisions WHERE scenario_id=s.id AND published IS NOT NULL) AS published_version
       FROM scenarios s JOIN revisions r ON s.id=r.scenario_id
       WHERE r.version=(SELECT MAX(version) FROM revisions WHERE scenario_id=s.id)
         AND (? IS NULL OR s.target_id=?)
       ORDER BY s.archived, r.created DESC, s.id`,
      targetId ?? null,
      targetId ?? null,
    );
    return rows.map(({definition, ...item}) => {
      const parsed = parse(definition);
      return {
        ...item,
        title: parsed.title,
        role: parsed.role,
        description: parsed.description,
        tags: parsed.tags || [],
        step_count: parsed.steps.length,
      };
    });
  }

  function getScenario(id) {
    const s = requireScenario(id);
    return {
      ...s,
      targetId: s.target_id,
      versions: all(
        `SELECT v.version, v.author, v.created, v.published, v.publisher,
          EXISTS (SELECT 1 FROM runs r WHERE r.scenario_id=v.scenario_id AND r.version=v.version AND r.status='passed') AS has_passed_run
         FROM revisions v WHERE v.scenario_id=? ORDER BY v.version DESC`,
        id,
      ),
    };
  }

  function saveRevision(id, base, input, actor) {
    return transaction(() => {
      if (requireScenario(id).archived) throw new QaError('Restore this scenario before editing.', 409);
      const {n} = one('SELECT MAX(version) AS n FROM revisions WHERE scenario_id=?', id);
      if (n !== base) throw new QaError('A newer version exists. Reload it before saving.', 409);
      return addRevision(id, n + 1, input, actor);
    });
  }

  function archiveScenario(id, archived) {
    requireScenario(id);
    write('UPDATE scenarios SET archived=? WHERE id=?', archived ? 1 : 0, id);
  }

  function publishRevision(id, version, actor) {
    return transaction(() => {
      if (requireScenario(id).archived) throw new QaError('Restore this scenario before publishing.', 409);
      const r = revision(id, version);
      normalizeScenario(r.definition, {complete: true});
      if (!r.published) {
        const trial = one("SELECT id FROM runs WHERE scenario_id=? AND version=? AND status='passed' LIMIT 1", id, version);
        if (!trial) throw new QaError('A trial run of this version must pass before publishing.', 409);
        write('UPDATE revisions SET published=?, publisher=? WHERE scenario_id=? AND version=?', now(), actor, id, version);
      }
      return revision(id, version);
    });
  }

  // --- Events & Runs ---
  function appendEvent(id, event) {
    write(
      'INSERT INTO run_events(run_id,seq,created,payload) SELECT ?,COALESCE(MAX(seq),0)+1,?,? FROM run_events WHERE run_id=?',
      id,
      now(),
      json(event),
      id,
    );
  }

  function listEvents(id) {
    return all('SELECT seq,created,payload FROM run_events WHERE run_id=? ORDER BY seq', id).map(
      ({seq, created, payload}) => ({...parse(payload), seq, created}),
    );
  }

  function completeEvidence(run) {
    const audit = run.evidenceAudit;
    return (
      (audit.expected === 0 || audit.available === audit.expected) &&
      run.revision.definition.steps.every(plan => {
        const step = run.steps.find(item => item.id === plan.id);
        return (
          ['passed', 'failed'].includes(step?.status) &&
          Array.isArray(step.checks) &&
          step.checks.length > 0 &&
          step.checks.every(
            check =>
              typeof check?.passed === 'boolean' &&
              Object.hasOwn(check, 'actual') &&
              Object.hasOwn(check, 'expected'),
          )
        );
      })
    );
  }

  function requirePassingChecks(run) {
    const contract = run.revision.definition.contract;
    const ok = run.revision.definition.steps.every((planned, index) => {
      const step = run.steps.find(item => item.id === planned.id);
      if (
        step?.status !== 'passed' ||
        !step.checks?.length ||
        !step.checks.every(
          check => check?.passed === true && Object.hasOwn(check, 'expected') && Object.hasOwn(check, 'actual'),
        )
      ) {
        return false;
      }
      return contract.milestones[index].checks.every((expected, i) => {
        const check = step.checks[i];
        return check?.label === expected.label && check?.passed === true;
      });
    });
    if (!ok) throw new QaError('A passing decision requires all milestone checks to pass.', 409);
  }

  function getRun(id, full = true) {
    const r = one(
      `SELECT r.*, d.name AS runnerName
       FROM runs r LEFT JOIN runner_devices d ON d.id=r.runner_id
       WHERE r.id=?`,
      id,
    );
    if (!r) throw new QaError('Run not found.', 404);
    let baseTarget;
    try {
      baseTarget = getTarget(r.target_id);
    } catch {
      baseTarget = {...defaultStarterTarget, id: r.target_id, name: r.target_id};
    }
    const effectiveTarget = applyTargetOverride(baseTarget, r.override_base_url);
    const out = {
      id: r.id,
      scenario_id: r.scenario_id,
      version: r.version,
      targetId: r.target_id,
      overrideBaseUrl: r.override_base_url,
      suiteId: r.suite_id,
      status: r.status,
      requested_by: r.requested_by,
      created: r.created,
      started: r.started,
      finished: r.finished,
      app_build: r.app_build,
      build: r.app_build,
      runnerId: r.runner_id,
      runnerName: r.runnerName,
      assignedProfileId: r.assigned_profile_id,
      activeHandoffId: r.handoff_id,
      result: parse(r.result),
      decision: parse(r.decision),
      github: parse(r.github),
      checkRunId: r.check_run_id,
    };
    if (full) {
      out.targetConfig = effectiveTarget;
      out.revision = revision(r.scenario_id, r.version);
      out.steps = all('SELECT evidence FROM steps WHERE run_id=? ORDER BY position', id).map(s => parse(s.evidence));
      out.evidenceAudit = screenshots.audit(out);
      if (out.result) out.result.evidenceComplete = completeEvidence(out);
      out.events = listEvents(id);
    }
    return out;
  }

  const runSummarySql = `
    SELECT r.id, r.scenario_id, r.version, r.target_id AS targetId, r.override_base_url AS overrideBaseUrl,
      r.suite_id AS suiteId, r.status, r.created, r.started, r.finished, r.app_build, r.app_build AS build,
      r.runner_id AS runnerId, d.name AS runnerName, r.github, r.check_run_id AS checkRunId,
      json_extract(v.definition, '$.title') AS title
    FROM runs r
    JOIN revisions v ON r.scenario_id=v.scenario_id AND r.version=v.version
    LEFT JOIN runner_devices d ON d.id=r.runner_id
  `;

  function formatSummary(row) {
    return {...row, github: parse(row.github)};
  }

  function history(scenarioId) {
    const rows = scenarioId
      ? all(runSummarySql + ' WHERE r.scenario_id=? ORDER BY r.created DESC, r.id DESC LIMIT 100', scenarioId)
      : all(runSummarySql + ' ORDER BY r.created DESC, r.id DESC LIMIT 100');
    return rows.map(formatSummary);
  }

  function reviewQueue() {
    return all(runSummarySql + " WHERE r.status='needs_review' ORDER BY r.created DESC, r.id DESC").map(formatSummary);
  }

  // --- Runner Registry & BYOA Device Protocol ---
  function deviceInfo(id) {
    const d = one(
      'SELECT id, name, last_seen, report, polled FROM runner_devices WHERE id=? AND revoked_at IS NULL',
      id,
    );
    if (!d) throw new QaError('Runner device not found.', 404);
    return {
      id: d.id,
      name: d.name,
      lastSeen: new Date(d.last_seen).toISOString(),
      online: d.polled > Date.now() - 60_000,
      ...(d.report ? parse(d.report) : emptyCapabilities),
    };
  }

  function listRunners() {
    return all('SELECT id FROM runner_devices WHERE revoked_at IS NULL ORDER BY name, id').map(d => deviceInfo(d.id));
  }

  function pairRunner(name) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 64 || /[\p{Cc}\p{Cf}]/u.test(name)) {
      throw new QaError('Enter a runner name of 1 to 64 characters.');
    }
    const code = secret('qap_');
    const at = Date.now();
    const expires = at + grantLifetime;
    write('DELETE FROM runner_pairings WHERE expires<=?', at);
    write('INSERT INTO runner_pairings(code_hash,name,expires) VALUES(?,?,?)', sha256(code), name.trim(), expires);
    return {code, expiresAt: new Date(expires).toISOString()};
  }

  function permitsPackage(code) {
    if (typeof code !== 'string' || !pairingCodePattern.test(code)) return false;
    return Boolean(one('SELECT 1 FROM runner_pairings WHERE code_hash=? AND expires>?', sha256(code), Date.now()));
  }

  function registerRunner(code) {
    if (typeof code !== 'string' || !pairingCodePattern.test(code)) {
      throw new QaError('The runner pairing code is invalid or has expired.', 401);
    }
    const digest = sha256(code);
    return transaction(() => {
      const at = Date.now();
      const grant = one('DELETE FROM runner_pairings WHERE code_hash=? AND expires>? RETURNING name', digest, at);
      if (!grant) throw new QaError('The runner pairing code is invalid or has expired.', 401);
      const id = randomUUID();
      const token = secret('qad_');
      write('INSERT INTO runner_devices(id,name,token_hash,last_seen) VALUES(?,?,?,?)', id, grant.name, sha256(token), at);
      return {id, name: grant.name, token};
    });
  }

  function authenticateRunner(token) {
    if (typeof token !== 'string' || !deviceTokenPattern.test(token)) return null;
    return one('SELECT id FROM runner_devices WHERE token_hash=? AND revoked_at IS NULL', sha256(token))?.id ?? null;
  }

  function ownsLease(deviceId, owner) {
    return Boolean(
      one(
        'SELECT id FROM runner_devices WHERE id=? AND lease_owner=? AND revoked_at IS NULL AND lease_expires>?',
        deviceId,
        owner,
        Date.now(),
      ),
    );
  }

  function heartbeatLease(deviceId, owner) {
    const at = Date.now();
    const {changes} = write(
      `UPDATE runner_devices SET last_seen=?, lease_expires=?
       WHERE id=? AND lease_owner=? AND lease_expires>? AND revoked_at IS NULL`,
      at,
      at + leaseLifetime,
      deviceId,
      owner,
      at,
    );
    return Boolean(changes);
  }

  function expireDevices() {
    const at = Date.now();
    const expiredRuns = all(
      `SELECT r.id, r.status FROM runs r
       JOIN runner_devices d ON r.runner_id=d.id
       WHERE r.owner IS NOT NULL AND r.status IN ('running','waiting_for_human')
         AND (d.lease_expires<=? OR d.revoked_at IS NOT NULL)`,
      at,
    );
    for (const run of expiredRuns) {
      if (run.status === 'running') {
        write(
          "UPDATE runs SET status='infrastructure_error', finished=?, result=?, owner=NULL WHERE id=?",
          now(),
          json({reason: 'The assigned BYOA runner disconnected during execution.', evidenceComplete: false}),
          run.id,
        );
        appendEvent(run.id, {
          type: 'device_disconnected',
          actor: 'runner',
          message: 'The assigned BYOA runner disconnected during execution.',
        });
        notifyRun(run.id);
      } else {
        write('UPDATE runs SET owner=NULL WHERE id=?', run.id);
      }
    }
    write(
      `UPDATE drafts SET status='failed', error='The selected device disconnected during generation.'
       WHERE status='running' AND runner_id IN (SELECT id FROM runner_devices WHERE lease_expires<=? OR revoked_at IS NOT NULL)`,
      at,
    );
  }

  function revokeRunner(id) {
    const affected = [];
    transaction(() => {
      if (!one('SELECT id FROM runner_devices WHERE id=?', id)) throw new QaError('Runner not found.', 404);
      const at = Date.now();
      write('UPDATE runner_devices SET revoked_at=COALESCE(revoked_at,?), lease_owner=NULL, lease_expires=0, polled=0 WHERE id=?', at, id);
      expireDevices();
      const pending = all("SELECT id FROM runs WHERE runner_id=? AND status IN ('queued','waiting_for_human')", id);
      for (const item of pending) {
        write(
          "UPDATE runs SET status='cancelled', finished=?, handoff_id=NULL, owner=NULL, result=? WHERE id=?",
          now(),
          json({reason: 'The assigned runner device was revoked.'}),
          item.id,
        );
        affected.push(item.id);
      }
      write(
        "UPDATE drafts SET status='failed', error='The selected runner device was revoked.' WHERE runner_id=? AND status='queued'",
        id,
      );
    });
    for (const runId of affected) notifyRun(runId);
  }

  function requireCapability(id, capability) {
    if (!uuid.test(id)) throw new QaError('Choose a connected BYOA runner device.');
    const d = deviceInfo(id);
    if (!d.online) throw new QaError('The selected runner device is offline. Connect it before assigning work.', 409);
    if (capability === 'execute' && !d.profileId) {
      throw new QaError('Select an Ego Lite profile on this runner before assigning browser trials.', 409);
    }
    if (!d.capabilities[capability]) {
      throw new QaError('The selected runner device does not report the required capability.', 409);
    }
    return d;
  }

  // --- Drafts via Paired Codex CLI ---
  function getDraft(id) {
    const row = one(
      'SELECT id, status, runner_id AS runnerId, target_id AS targetId, brief, definition, error, created FROM drafts WHERE id=?',
      id,
    );
    if (!row) throw new QaError('Draft job not found.', 404);
    return {...row, brief: parse(row.brief), definition: row.definition && parse(row.definition)};
  }

  function createDraft({runnerId, targetId = 'default', title, description, role = 'Operator', allowWriteActions = false}) {
    requireCapability(runnerId, 'generate');
    const target = getTarget(targetId);
    const cleanTitle = (typeof title === 'string' && title.trim()) || (typeof description === 'string' ? description.trim().slice(0, 100) : '');
    const clean = normalizeScenario({title: cleanTitle || 'Draft scenario', description, role, targetId: target.id});
    if (!clean.description) throw new QaError('Describe the scenario brief before requesting an AI draft.');
    const brief = {
      title: clean.title,
      description: clean.description,
      role: clean.role,
      targetId: target.id,
      allowWriteActions: Boolean(allowWriteActions),
      target: {
        id: target.id,
        name: target.name,
        baseUrl: target.baseUrl,
        entryPath: target.entryPath,
        routes: target.routes,
      },
    };
    const id = randomUUID();
    write(
      "INSERT INTO drafts(id, runner_id, target_id, brief, status, created) VALUES (?,?,?,?,'queued',?)",
      id,
      runnerId,
      target.id,
      json(brief),
      now(),
    );
    return getDraft(id);
  }

  // --- Enqueue Runs & CI Suites ---
  function enqueue(id, version, actor, {runnerId = null, expectedProfileId, overrideBaseUrl = null, suiteId = null, github = null} = {}) {
    if (requireScenario(id).archived) throw new QaError('Restore this scenario before running.', 409);
    const rev = revision(id, version);
    const def = normalizeScenario(rev.definition, {complete: true});
    const target = applyTargetOverride(getTarget(def.targetId), overrideBaseUrl);

    const createdRun = transaction(() => {
      let assignedProfile = null;
      if (runnerId) {
        const device = requireCapability(runnerId, 'execute');
        if (expectedProfileId !== undefined && device.profileId !== expectedProfileId) {
          throw new QaError('The selected Ego Lite profile changed. Refresh the runner list.', 409);
        }
        assignedProfile = device.profileId;
      }
      const runId = randomUUID();
      write(
        `INSERT INTO runs (
          id, scenario_id, version, target_id, override_base_url, suite_id, status,
          requested_by, created, runner_id, assigned_profile_id, github
        ) VALUES (?,?,?,?,?,?,'queued',?,?,?,?,?)`,
        runId,
        id,
        version,
        def.targetId,
        overrideBaseUrl ? target.baseUrl : null,
        suiteId,
        actor,
        now(),
        runnerId || null,
        assignedProfile,
        github ? json(github) : null,
      );
      return getRun(runId);
    });
    notifyRun(createdRun.id);
    return createdRun;
  }

  function createCiSuite({targetId, overrideBaseUrl = null, scenarioIds, tags, publishedOnly = true, runnerId = null, github = null, actor = 'GitHub CI'}) {
    const target = applyTargetOverride(getTarget(targetId), overrideBaseUrl);
    const candidates = library({targetId: target.id}).filter(item => !item.archived);
    const selected = candidates.filter(item => {
      if (publishedOnly && !item.published_version) return false;
      if (Array.isArray(scenarioIds) && scenarioIds.length && !scenarioIds.includes(item.id)) return false;
      if (Array.isArray(tags) && tags.length && !tags.some(tag => item.tags.includes(tag))) return false;
      return true;
    });
    if (!selected.length) {
      throw new QaError('No matching scenarios found for this CI suite (ensure scenarios are published or set publishedOnly=false).', 404);
    }
    if (runnerId) {
      if (!uuid.test(runnerId) || !one('SELECT id FROM runner_devices WHERE id=? AND revoked_at IS NULL', runnerId)) {
        throw new QaError('Specified runnerId is not a registered active runner.', 404);
      }
    }
    const suiteId = randomUUID();
    const queuedRuns = [];
    transaction(() => {
      write(
        'INSERT INTO ci_suites(id, target_id, override_base_url, requested_by, created, github) VALUES (?,?,?,?,?,?)',
        suiteId,
        target.id,
        overrideBaseUrl ? target.baseUrl : null,
        actor,
        now(),
        github ? json(github) : null,
      );
      for (const item of selected) {
        const ver = publishedOnly ? item.published_version : item.version;
        const rev = revision(item.id, ver);
        normalizeScenario(rev.definition, {complete: true});
        const runId = randomUUID();
        write(
          `INSERT INTO runs (
            id, scenario_id, version, target_id, override_base_url, suite_id, status,
            requested_by, created, runner_id, github
          ) VALUES (?,?,?,?,?,?,'queued',?,?,?,?)`,
          runId,
          item.id,
          ver,
          target.id,
          overrideBaseUrl ? target.baseUrl : null,
          suiteId,
          actor,
          now(),
          runnerId || null,
          github ? json(github) : null,
        );
        queuedRuns.push(runId);
      }
    });
    for (const runId of queuedRuns) notifyRun(runId);
    return getCiSuite(suiteId);
  }

  function getCiSuite(suiteId) {
    const s = one('SELECT * FROM ci_suites WHERE id=?', suiteId);
    if (!s) throw new QaError('CI suite not found.', 404);
    const runs = all(runSummarySql + ' WHERE r.suite_id=? ORDER BY r.created, r.id', suiteId).map(formatSummary);
    const statuses = runs.map(r => r.status);
    let status = 'passed';
    if (statuses.some(st => ['queued', 'running'].includes(st))) status = 'running';
    else if (statuses.some(st => st === 'waiting_for_human')) status = 'waiting_for_human';
    else if (statuses.some(st => ['failed', 'infrastructure_error', 'cancelled'].includes(st))) status = 'failed';
    else if (statuses.some(st => st === 'needs_review')) status = 'needs_review';
    return {
      id: s.id,
      targetId: s.target_id,
      overrideBaseUrl: s.override_base_url,
      requestedBy: s.requested_by,
      created: s.created,
      github: parse(s.github),
      checkRunId: s.check_run_id,
      commentId: s.comment_id,
      status,
      runs,
    };
  }

  function setRunCheckId(runId, checkRunId) {
    write('UPDATE runs SET check_run_id=? WHERE id=?', checkRunId, runId);
  }

  function setSuiteGithubIds(suiteId, {checkRunId, commentId}) {
    if (checkRunId !== undefined) write('UPDATE ci_suites SET check_run_id=? WHERE id=?', checkRunId, suiteId);
    if (commentId !== undefined) write('UPDATE ci_suites SET comment_id=? WHERE id=?', commentId, suiteId);
  }

  function finishRunInternal(id, status, result) {
    const run = getRun(id);
    const evidenceComplete = completeEvidence(run);
    const script = status === 'passed' || status === 'failed' ? status : result.script;
    if (script === 'passed') requirePassingChecks(run);
    if (status === 'passed' && !evidenceComplete) {
      status = 'needs_review';
      result = {...result, reason: 'All milestone checks passed, but required checkpoint screenshots are incomplete.'};
    }
    if (!finalStates.includes(status)) throw new QaError('Unknown run completion status.');
    write(
      "UPDATE runs SET status=?, finished=?, owner=NULL, handoff_id=NULL, result=? WHERE id=? AND status='running'",
      status,
      now(),
      json({...result, script, evidenceComplete}),
      id,
    );
    notifyRun(id);
  }

  function cancelRun(id, actor = 'Reviewer') {
    transaction(() => {
      getRun(id, false);
      const updated = write(
        `UPDATE runs SET status='cancelled', finished=?, handoff_id=NULL, owner=NULL
         WHERE id=? AND status IN ('queued','running','waiting_for_human')`,
        now(),
        id,
      );
      if (!updated.changes) throw new QaError('This run has already finished.', 409);
      appendEvent(id, {type: 'cancelled', actor: 'human', message: `${actor} cancelled the trial.`});
    });
    notifyRun(id);
  }

  function resumeRun(id, handoffId, actor) {
    const resumed = transaction(() => {
      const row = one(
        "SELECT owner, handoff_id, runner_id FROM runs WHERE id=? AND status='waiting_for_human'",
        id,
      );
      if (!row || typeof handoffId !== 'string' || !handoffId || row.handoff_id !== handoffId) {
        throw new QaError('This login handoff is no longer waiting for control.', 409);
      }
      const live = row.owner && row.runner_id && ownsLease(row.runner_id, row.owner);
      write('UPDATE runs SET status=?, handoff_id=NULL, owner=? WHERE id=?', live ? 'running' : 'queued', live ? row.owner : null, id);
      appendEvent(id, {
        type: 'handoff_resumed',
        actor: 'human',
        message: `${actor} returned browser control to the runner.`,
        handoffId,
      });
      return getRun(id);
    });
    notifyRun(id);
    return resumed;
  }

  function decideRun(id, verdict, note, actor) {
    const decided = transaction(() => {
      const item = getRun(id);
      if (item.status !== 'needs_review') throw new QaError('This run is not waiting for a review decision.', 409);
      if (!['passed', 'failed'].includes(verdict) || typeof note !== 'string' || !note.trim() || note.length > 1600) {
        throw new QaError('Choose a verdict and enter a review note.');
      }
      if (verdict === 'passed') {
        requirePassingChecks(item);
        if (!completeEvidence(item)) {
          throw new QaError('Required checkpoint screenshots are incomplete. Re-run this version.', 409);
        }
        write("UPDATE runs SET result=json_set(result,'$.evidenceComplete',json('true')) WHERE id=? AND status='needs_review'", id);
      }
      const decision = {verdict, note: note.trim(), actor, at: now()};
      const {changes} = write(
        "UPDATE runs SET status=?, decision=? WHERE id=? AND status='needs_review'",
        verdict,
        json(decision),
        id,
      );
      if (!changes) throw new QaError('This run already has a decision.', 409);
      appendEvent(id, {
        type: 'review_decision',
        actor,
        message: `Reviewer marked run as ${verdict}: ${note.trim()}`,
      });
      return getRun(id);
    });
    notifyRun(id);
    return decided;
  }

  // --- BYOA Runner Dispatch ---
  function claimDeviceJob(deviceId, owner, requestedId) {
    if (requestedId != null && !uuid.test(requestedId)) throw new QaError('Invalid job ID.');
    expireDevices();
    const live = one(
      `SELECT id, 'run' AS kind FROM runs WHERE runner_id=? AND status IN ('running','waiting_for_human')
       UNION ALL SELECT id, 'draft' AS kind FROM drafts WHERE runner_id=? AND status='running' LIMIT 1`,
      deviceId,
      deviceId,
    );
    const available = deviceInfo(deviceId);
    let next = live;
    if (live) {
      if ((requestedId && requestedId !== live.id) || !ownsLease(deviceId, owner)) return null;
      heartbeatLease(deviceId, owner);
    } else {
      next = one(
        `SELECT id, kind FROM (
          SELECT id, 'run' AS kind, (runner_id IS NOT NULL) AS directed, created
          FROM runs
          WHERE status='queued' AND (runner_id=? OR runner_id IS NULL) AND ?=1
          UNION ALL
          SELECT id, 'draft' AS kind, 1 AS directed, created
          FROM drafts
          WHERE status='queued' AND runner_id=? AND ?=1
        )
        WHERE (? IS NULL OR id=?)
        ORDER BY directed DESC, created, id LIMIT 1`,
        deviceId,
        Number(available.capabilities.execute),
        deviceId,
        Number(available.capabilities.generate),
        requestedId ?? null,
        requestedId ?? null,
      );
      if (!next) return null;
      write('UPDATE runner_devices SET lease_owner=?, lease_expires=? WHERE id=?', owner, Date.now() + leaseLifetime, deviceId);
      if (next.kind === 'run') {
        write(
          `UPDATE runs SET status='running', started=COALESCE(started,?), runner_id=?,
           assigned_profile_id=COALESCE(assigned_profile_id, ?), owner=?
           WHERE id=?`,
          now(),
          deviceId,
          available.profileId,
          owner,
          next.id,
        );
        notifyRun(next.id);
      } else {
        write("UPDATE drafts SET status='running', owner=? WHERE id=?", owner, next.id);
      }
    }

    if (next.kind === 'draft') return {...getDraft(next.id), kind: 'draft'};
    const run = getRun(next.id);
    if (!run.assignedProfileId || run.assignedProfileId !== available.profileId) {
      const reason = 'The assigned device now uses a different Ego Lite profile. Start a new trial on the intended profile.';
      write(
        "UPDATE runs SET status='infrastructure_error', finished=?, handoff_id=NULL, owner=NULL, result=? WHERE id=?",
        now(),
        json({reason, evidenceComplete: false}),
        run.id,
      );
      appendEvent(run.id, {type: 'profile_mismatch', actor: 'runner', message: reason});
      notifyRun(run.id);
      return null;
    }
    return {...run, kind: 'run'};
  }

  function ownedRun(deviceId, owner, runId) {
    if (!one('SELECT 1 FROM runs WHERE id=? AND runner_id=? AND owner=?', runId, deviceId, owner)) {
      throw new QaError('The device no longer owns this job.', 409);
    }
    return getRun(runId);
  }

  function executeDeviceOperation(deviceId, owner, op, data) {
    const {id} = data;
    if (op === 'draft' || op === 'draft-fail') {
      const job = getDraft(id);
      if (job.runnerId !== deviceId || job.status !== 'running' || !one('SELECT 1 FROM drafts WHERE id=? AND owner=?', id, owner)) {
        throw new QaError('The device no longer owns this draft job.', 409);
      }
      if (op === 'draft') {
        const definition = normalizeScenario({...data.definition, targetId: job.targetId});
        write("UPDATE drafts SET status='completed', definition=? WHERE id=?", json(definition), id);
      } else {
        if (!bounded(data.reason, 1600)) throw new QaError('Invalid draft failure reason.');
        write("UPDATE drafts SET status='failed', error=? WHERE id=?", data.reason, id);
      }
      return {ok: true};
    }

    const job = ownedRun(deviceId, owner, id);
    if (op === 'read') return {run: job};
    if (job.status !== 'running') throw new QaError('The run is no longer active on this device.', 409);

    if (op === 'step') {
      const step = data.step;
      if (
        !step ||
        job.revision.definition.steps[step.position]?.id !== step.id ||
        !['running', 'failed', 'passed'].includes(step.status) ||
        !Array.isArray(step.checks)
      ) {
        throw new QaError('Invalid step evidence.');
      }
      for (const side of ['before', 'after']) {
        if (step[side] != null && step[side] !== `${step.id}-${side}.png`) {
          throw new QaError('Invalid checkpoint screenshot reference.');
        }
      }
      write(
        `INSERT INTO steps (run_id, step_id, position, evidence)
         SELECT id, ?, ?, ? FROM runs WHERE id=? AND status='running'
         ON CONFLICT (run_id, step_id) DO UPDATE SET evidence=excluded.evidence`,
        step.id,
        step.position,
        json(step),
        id,
      );
    } else if (op === 'build' && bounded(data.build, 160)) {
      write("UPDATE runs SET app_build=? WHERE id=? AND status='running'", data.build, id);
    } else if (op === 'event' && bounded(data.event?.type, 64) && bounded(data.event?.actor, 64) && bounded(data.event?.message, 3000)) {
      if (['handoff_requested', 'handoff_resumed'].includes(data.event.type)) {
        throw new QaError('Use the dedicated handoff operation.');
      }
      appendEvent(id, data.event);
    } else if (op === 'wait') {
      if (!bounded(data.info?.message, 3000) || !Number.isSafeInteger(data.info.spaceId) || data.info.page !== 'p1') {
        throw new QaError('Invalid Ego Lite browser handoff payload.');
      }
      const handoffId = randomUUID();
      write("UPDATE runs SET status='waiting_for_human', handoff_id=? WHERE id=?", handoffId, id);
      appendEvent(id, {...data.info, actor: 'runner', type: 'handoff_requested', handoffId});
      notifyRun(id);
      return {handoffId};
    } else if (op === 'finish' && ['passed', 'failed', 'needs_review', 'infrastructure_error'].includes(data.status) && data.result) {
      finishRunInternal(id, data.status, data.result);
    } else {
      throw new QaError('Unsupported runner operation.');
    }
    return {ok: true};
  }

  function dispatchDevice(deviceId, op, data) {
    return transaction(() => {
      if (op === 'status') {
        const at = Date.now();
        write('UPDATE runner_devices SET last_seen=? WHERE id=?', at, deviceId);
        if (data && Object.keys(data).length) {
          const report = normalizeDeviceReport(data);
          write('UPDATE runner_devices SET report=? WHERE id=?', json(report), deviceId);
        }
        return deviceInfo(deviceId);
      }
      const {owner, id} = data;
      if (!uuid.test(owner)) throw new QaError('Expected a valid runner owner UUID.');
      if (op === 'claim' || op === 'heartbeat') {
        const at = Date.now();
        write('UPDATE runner_devices SET last_seen=? WHERE id=?', at, deviceId);
        if (!one('SELECT 1 FROM runner_devices WHERE id=? AND lease_owner<>? AND lease_expires>?', deviceId, owner, at)) {
          write('UPDATE runner_devices SET polled=?, poll_owner=? WHERE id=?', at, owner, deviceId);
        }
        if (op === 'claim') return {job: claimDeviceJob(deviceId, owner, id)};
        return {owned: heartbeatLease(deviceId, owner)};
      }
      if (op === 'disconnect') {
        write('UPDATE runner_devices SET polled=0, poll_owner=NULL WHERE id=? AND poll_owner=?', deviceId, owner);
        write('UPDATE runner_devices SET lease_expires=0 WHERE id=? AND lease_owner=?', deviceId, owner);
        expireDevices();
        return {ok: true};
      }
      if (!uuid.test(id) || !ownsLease(deviceId, owner)) {
        throw new QaError('The device no longer owns this job.', 409);
      }
      const {requestId} = data;
      let hash;
      if (requestId !== undefined) {
        if (!uuid.test(requestId)) throw new QaError('Invalid idempotency key.');
        hash = sha256(op + json(data));
        const prior = one(
          'SELECT payload_hash, response FROM device_requests WHERE device=? AND owner=? AND request_id=?',
          deviceId,
          owner,
          requestId,
        );
        if (prior) {
          if (prior.payload_hash !== hash) throw new QaError('Request ID was already used for a different write.', 409);
          return parse(prior.response);
        }
      }
      const response = executeDeviceOperation(deviceId, owner, op, data);
      if (requestId) {
        write('INSERT INTO device_requests VALUES (?,?,?,?,?)', deviceId, owner, requestId, hash, json(response));
      }
      return response;
    });
  }

  function requireScreenshotAccess(deviceId, owner, runId) {
    if (
      !uuid.test(owner) ||
      !uuid.test(runId) ||
      !ownsLease(deviceId, owner) ||
      !one("SELECT 1 FROM runs WHERE id=? AND runner_id=? AND owner=? AND status='running'", runId, deviceId, owner)
    ) {
      throw new QaError('The device no longer owns this running job.', 409);
    }
  }

  function uploadScreenshot(deviceId, owner, runId, file, bytes) {
    return transaction(() => {
      requireScreenshotAccess(deviceId, owner, runId);
      screenshots.put(getRun(runId), file, bytes);
      return {stored: true};
    });
  }

  return {
    close: () => db.close(),
    screenshots,
    // Targets
    targets,
    target: getTarget,
    saveTarget,
    deleteTarget,
    // Auth & Settings
    createSession,
    authenticateSession,
    deleteSession,
    getSetting,
    setSetting,
    // Scenarios
    create: createScenario,
    library,
    scenario: getScenario,
    revision,
    save: saveRevision,
    archive: archiveScenario,
    publish: publishRevision,
    // Runs & CI
    enqueue,
    createCiSuite,
    ciSuite: getCiSuite,
    setRunCheckId,
    setSuiteGithubIds,
    run: getRun,
    history,
    reviewQueue,
    cancel: cancelRun,
    resume: resumeRun,
    decide: decideRun,
    // Devices & Drafts
    runners: {
      list: listRunners,
      info: deviceInfo,
      pair: pairRunner,
      permitsPackage,
      register: registerRunner,
      authenticate: authenticateRunner,
      revoke: revokeRunner,
      expire: () => transaction(expireDevices),
      createDraft,
      draft: id => {
        transaction(expireDevices);
        return getDraft(id);
      },
      dispatch: dispatchDevice,
      requireScreenshot: requireScreenshotAccess,
      uploadScreenshot,
    },
  };
}
