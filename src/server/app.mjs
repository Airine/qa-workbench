import {randomBytes} from 'node:crypto';
import {readFile, stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {QaError} from '../core/errors.mjs';
import {checkKinds, milestoneModes, normalizeScenario} from '../core/contract.mjs';
import {requirePngType, screenshotLimit, screenshotName, screenshotRoute} from '../core/evidence.mjs';
import {runnerDownloads} from '../distribution/local-server.mjs';
import {createAuthManager} from './auth.mjs';
import {normalizeGithubContext} from './github.mjs';

const baseSecurityHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https://avatars.githubusercontent.com data:; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

const clientRoot = new URL('../web/dist/', import.meta.url);
const fileTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
};

function respond(res, status, data, headers = {}) {
  res.writeHead(status, {...baseSecurityHeaders, 'Content-Type': 'application/json; charset=utf-8', ...headers});
  res.end(data === undefined ? '' : JSON.stringify(data));
}

async function readBytes(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw new QaError('Request is too large.', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new QaError('Request is too large.', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function jsonInput(req, limit = 128 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    throw new QaError('Send JSON.', 415);
  }
  const bytes = await readBytes(req, limit);
  try {
    const body = JSON.parse(bytes.toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new QaError('Enter a valid JSON object.');
  }
}

function requireReviewer(actor) {
  if (actor.role !== 'reviewer') throw new QaError('A reviewer must perform this action.', 403);
}

function parseVersionNumber(text) {
  if (!/^[1-9]\d{0,7}$/.test(String(text))) throw new QaError('Choose a valid scenario version.');
  return Number(text);
}

async function serveEvidence(res, store, id, name) {
  const item = store.run(id);
  const permitted = item.steps.some(step => step.before === name || step.after === name);
  if (!permitted) throw new QaError('Evidence is unavailable for this run.', 404);
  const file = store.screenshots.get(id, name);
  if (!file) throw new QaError('Checkpoint image not found.', 404);
  res.writeHead(200, {...baseSecurityHeaders, 'Content-Type': 'image/png', 'Content-Length': file.size});
  if (file.body instanceof Uint8Array) return res.end(file.body);
  return await pipeline(file.body, res);
}

export async function createQaServer({
  store,
  origin,
  local = true,
  env = process.env,
  githubSync = null,
  fetchImpl = fetch,
  skipStaticCheck = false,
  buildDistribution,
}) {
  if (!skipStaticCheck && !(await stat(new URL('index.html', clientRoot)).catch(() => null))?.isFile()) {
    throw new Error('Build the QA Workbench UI with "npm run build" before starting the server.');
  }
  const auth = createAuthManager({store, origin, env, local, fetchImpl});
  const downloadRunner = runnerDownloads(buildDistribution);

  return createServer(async (req, res) => {
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.headers.host !== origin.host) {
        throw new QaError('Unknown workbench host.', 403);
      }
      const url = new URL(req.url, origin);
      const path = url.pathname;
      const method = req.method;

      // 1. Static UI assets (served before auth so the UI can render the GitHub Sign-in page cleanly)
      if (['GET', 'HEAD'].includes(method) && (path === '/' || /^\/assets\/[\w.-]+\.(?:js|css|woff2|svg)$/.test(path))) {
        const file = path === '/' ? 'index.html' : path.slice(1);
        const bytes = await readFile(new URL(file, clientRoot)).catch(error => {
          if (error.code === 'ENOENT') throw new QaError('Workbench asset not found.', 404);
          throw error;
        });
        if (file === 'index.html') {
          const nonce = randomBytes(18).toString('base64');
          const html = Buffer.from(bytes.toString('utf8').replaceAll('__QA_STYLE_NONCE__', nonce));
          res.writeHead(200, {
            ...baseSecurityHeaders,
            'Content-Type': fileTypes['.html'],
            'Content-Length': html.byteLength,
            'Content-Security-Policy':
              baseSecurityHeaders['Content-Security-Policy'] + `; style-src-elem 'self' 'nonce-${nonce}'`,
          });
          return res.end(method === 'HEAD' ? undefined : html);
        }
        res.writeHead(200, {
          ...baseSecurityHeaders,
          'Content-Type': fileTypes[extname(file)],
          'Content-Length': bytes.byteLength,
        });
        return res.end(method === 'HEAD' ? undefined : bytes);
      }

      // 2. GitHub OAuth & 1-Click GitHub App Manifest setup endpoints
      if (method === 'GET' && path === '/auth/github/setup') {
        return auth.startGithubSetup(res);
      }
      if (method === 'GET' && path === '/auth/github/setup/callback') {
        return await auth.completeGithubSetup(req, res, url);
      }
      if (method === 'GET' && path === '/auth/github') {
        return auth.startGithubLogin(res);
      }
      if (method === 'GET' && path === '/auth/github/callback') {
        return await auth.completeGithubLogin(req, res, url);
      }
      if (method === 'POST' && path === '/auth/logout') {
        if (req.headers.origin !== origin.origin) throw new QaError('Invalid logout origin.', 403);
        return auth.logout(req, res);
      }
      if (method === 'GET' && path === '/api/auth/status') {
        const actor = auth.actorForRequest(req);
        return respond(res, 200, {
          authenticated: Boolean(actor),
          oauthEnabled: auth.oauthEnabled,
          setupAvailable: auth.setupAvailable,
          actor,
        });
      }

      // 3. Runner package downloads (/runner/install.sh, /runner/manifest.json, /runner/runner-*.zip)
      if (path.startsWith('/runner/')) {
        if (!['GET', 'HEAD'].includes(method)) throw new QaError('Use GET to download the runner.', 405);
        if (url.search) throw new QaError('Unknown runner download.', 404);
        if (!local && path.endsWith('.zip')) {
          const code = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
          const actor = auth.actorForRequest(req);
          if (!actor && !store.runners.permitsPackage(code) && !store.runners.authenticate(code)) {
            throw new QaError('Provide a valid pairing code to download the runner package.', 401);
          }
        }
        let file;
        try {
          file = await downloadRunner(path, origin.origin, local);
        } catch (error) {
          console.error('Runner distribution failed:', error.message);
          throw new QaError('The runner package could not be prepared. Retry the download.', 503);
        }
        if (!file) throw new QaError('Unknown runner download.', 404);
        res.writeHead(200, {
          ...baseSecurityHeaders,
          'Content-Type': file.type,
          'Content-Length': file.body.byteLength,
        });
        return res.end(method === 'HEAD' ? undefined : file.body);
      }

      // 4. Paired BYOA Runner Device Protocol (/_runner/*)
      if (path.startsWith('/_runner/')) {
        if (!['POST', 'PUT'].includes(method) || req.headers.origin) {
          throw new QaError('Use the paired qa-runner CLI.', 403);
        }
        const operation = path.slice('/_runner/'.length);
        if (operation === 'register' && method === 'POST') {
          const {code} = await jsonInput(req, 4096);
          return respond(res, 201, store.runners.register(code));
        }
        if (operation === 'package-access' && method === 'POST') {
          const code = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
          if (!store.runners.permitsPackage(code)) {
            throw new QaError('The runner pairing code is invalid or has expired.', 401);
          }
          return respond(res, 200, {ok: true});
        }
        const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
        const deviceId = store.runners.authenticate(token);
        if (!deviceId) throw new QaError('Runner authorization required.', 401);
        if (method === 'PUT') {
          const route = path.match(screenshotRoute);
          if (!route || url.search) throw new QaError('Choose a valid checkpoint screenshot path.', 403);
          const [, runId, file] = route;
          const owner = req.headers['x-qa-runner-owner'];
          store.runners.requireScreenshot(deviceId, owner, runId);
          requirePngType(req.headers['content-type']);
          const bytes = await readBytes(req, screenshotLimit);
          return respond(res, 200, store.runners.uploadScreenshot(deviceId, owner, runId, file, bytes));
        }
        return respond(res, 200, store.runners.dispatch(deviceId, operation, await jsonInput(req)));
      }

      // 5. GitHub Webhook endpoint (/api/webhooks/github)
      if (method === 'POST' && path === '/api/webhooks/github') {
        if (!githubSync?.webhookEnabled) throw new QaError('GitHub webhooks are not configured.', 503);
        const raw = await readBytes(req, 1024 * 1024);
        githubSync.verifyWebhookSignature(raw, req.headers['x-hub-signature-256']);
        const payload = JSON.parse(raw.toString('utf8'));
        const eventName = String(req.headers['x-github-event'] || '');
        return respond(res, 200, githubSync.handleWebhook(eventName, payload));
      }

      // 6. CI/CD API (/api/ci/runs) — supports QA_CI_TOKEN Bearer auth or authenticated Reviewer
      if (path === '/api/ci/runs' || path.startsWith('/api/ci/runs/')) {
        const ciAuthed = auth.matchesCiToken(req);
        const actor = ciAuthed ? {name: 'GitHub CI', role: 'reviewer'} : auth.actorForRequest(req);
        if (!actor) throw new QaError('CI token or authenticated session required.', 401);
        if (method === 'POST' && path === '/api/ci/runs') {
          if (!ciAuthed && req.headers.origin !== origin.origin) {
            throw new QaError('Origin mismatch.', 403);
          }
          const body = await jsonInput(req);
          const github = body.github ? normalizeGithubContext(body.github) : null;
          const suite = store.createCiSuite({
            targetId: body.targetId || 'default',
            overrideBaseUrl: body.overrideBaseUrl || null,
            scenarioIds: body.scenarioIds,
            tags: body.tags,
            publishedOnly: body.publishedOnly !== false,
            runnerId: body.runnerId || null,
            github,
            actor: actor.name,
          });
          return respond(res, 202, {
            ...suite,
            workbenchUrl: new URL('/#/runs', origin).href,
          });
        }
        const suiteMatch = path.match(/^\/api\/ci\/runs\/([a-f0-9-]{36})$/);
        if (method === 'GET' && suiteMatch) {
          store.runners.expire();
          const suite = store.ciSuite(suiteMatch[1]);
          return respond(res, 200, {
            ...suite,
            workbenchUrl: new URL('/#/runs', origin).href,
          });
        }
        throw new QaError('Unknown CI operation.', 404);
      }

      // 7. Authenticated Workbench UI API (/api/*)
      const actor = auth.actorForRequest(req);
      if (!actor) {
        return respond(res, 401, {error: 'Sign in with GitHub to access QA Workbench.', oauthEnabled: auth.oauthEnabled});
      }
      if (['POST', 'PUT', 'DELETE'].includes(method) && req.headers.origin !== origin.origin) {
        throw new QaError('This action must originate from the QA Workbench UI.', 403);
      }

      if (method === 'GET' && path === '/api/config') {
        return respond(res, 200, {
          actor,
          local,
          oauthEnabled: auth.oauthEnabled,
          githubChecksEnabled: Boolean(githubSync?.enabled),
          ciTokenConfigured: auth.ciTokenConfigured,
          milestoneModes,
          checkKinds,
        });
      }

      // Targets CRUD
      if (path === '/api/targets') {
        if (method === 'GET') return respond(res, 200, {targets: store.targets()});
        if (method === 'POST') {
          requireReviewer(actor);
          return respond(res, 200, store.saveTarget(await jsonInput(req)));
        }
      }
      const targetDelete = path.match(/^\/api\/targets\/([a-z0-9][a-z0-9-]{1,62})$/);
      if (targetDelete && method === 'DELETE') {
        requireReviewer(actor);
        store.deleteTarget(targetDelete[1]);
        return respond(res, 200, {ok: true});
      }

      // Runners & Drafts
      if (path === '/api/runners' && method === 'GET') {
        return respond(res, 200, {runners: store.runners.list()});
      }
      if (path === '/api/runners/pair' && method === 'POST') {
        const {name} = await jsonInput(req);
        return respond(res, 201, store.runners.pair(name));
      }
      const revoke = path.match(/^\/api\/runners\/([a-f0-9-]{36})\/revoke$/);
      if (revoke && method === 'POST') {
        requireReviewer(actor);
        store.runners.revoke(revoke[1]);
        return respond(res, 200, {ok: true});
      }
      if (path === '/api/drafts' && method === 'POST') {
        return respond(res, 202, store.runners.createDraft(await jsonInput(req)));
      }
      const draftMatch = path.match(/^\/api\/drafts\/([a-f0-9-]{36})$/);
      if (draftMatch && method === 'GET') {
        return respond(res, 200, store.runners.draft(draftMatch[1]));
      }

      // Scenarios & Revisions
      if (method === 'GET' && path === '/api/scenarios') {
        return respond(res, 200, store.library({targetId: url.searchParams.get('target') || undefined}));
      }
      if (method === 'POST' && path === '/api/scenarios') {
        return respond(res, 201, store.create(await jsonInput(req), actor.name));
      }
      const scenarioMatch = path.match(
        /^\/api\/scenarios\/([a-z0-9-]+)(?:\/(archive|versions)(?:\/(\d+)(?:\/(run|publish|script))?)?)?$/,
      );
      if (scenarioMatch) {
        const [, id, action, version, operation] = scenarioMatch;
        if (method === 'GET' && !action) return respond(res, 200, store.scenario(id));
        if (method === 'GET' && action === 'versions' && version && !operation) {
          return respond(res, 200, store.revision(id, parseVersionNumber(version)));
        }
        if (method === 'GET' && action === 'versions' && version && operation === 'script') {
          const {script} = store.revision(id, parseVersionNumber(version));
          res.writeHead(200, {
            ...baseSecurityHeaders,
            'Content-Type': 'text/javascript; charset=utf-8',
            'Content-Disposition': `attachment; filename="${id}-v${version}.mjs"`,
          });
          return res.end(script);
        }
        if (method === 'POST' && action === 'archive' && !version) {
          const {archived} = await jsonInput(req);
          if (typeof archived !== 'boolean') throw new QaError('Choose whether the scenario is archived.');
          store.archive(id, archived);
          return respond(res, 200, store.scenario(id));
        }
        if (method === 'POST' && action === 'versions' && !version) {
          const {base, definition} = await jsonInput(req);
          return respond(res, 201, store.save(id, parseVersionNumber(base), definition, actor.name));
        }
        if (method === 'POST' && action === 'versions' && version && operation === 'run') {
          const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'];
          const options = hasBody ? await jsonInput(req) : {};
          const github = options.github ? normalizeGithubContext(options.github) : null;
          return respond(
            res,
            202,
            store.enqueue(id, parseVersionNumber(version), actor.name, {
              runnerId: options.runnerId || null,
              expectedProfileId: options.expectedProfileId,
              overrideBaseUrl: options.overrideBaseUrl || null,
              github,
            }),
          );
        }
        if (method === 'POST' && action === 'versions' && version && operation === 'publish') {
          requireReviewer(actor);
          return respond(res, 200, store.publish(id, parseVersionNumber(version), actor.name));
        }
      }

      // Runs & Evidence Replay
      if (method === 'GET' && (path === '/api/runs' || /^\/api\/runs\/[a-f0-9-]{36}$/.test(path))) {
        store.runners.expire();
      }
      if (method === 'GET' && path === '/api/runs') {
        const runs =
          url.searchParams.get('status') === 'needs_review'
            ? store.reviewQueue()
            : store.history(url.searchParams.get('scenario'));
        return respond(res, 200, runs);
      }
      const runMatch = path.match(/^\/api\/runs\/([a-f0-9-]{36})(?:\/(decision|cancel|evidence|resume)(?:\/([A-Za-z0-9._-]+))?)?$/);
      if (runMatch) {
        const [, id, action, file] = runMatch;
        if (method === 'GET' && !action) return respond(res, 200, store.run(id));
        if (method === 'GET' && action === 'evidence' && file && screenshotName.test(file)) {
          return await serveEvidence(res, store, id, file);
        }
        if (method === 'POST' && action === 'cancel' && !file) {
          store.cancel(id, actor.name);
          return respond(res, 200, store.run(id));
        }
        if (method === 'POST' && action === 'resume' && !file) {
          const {handoffId} = await jsonInput(req);
          return respond(res, 200, store.resume(id, handoffId, actor.name));
        }
        if (method === 'POST' && action === 'decision' && !file) {
          requireReviewer(actor);
          const {verdict, note} = await jsonInput(req);
          return respond(res, 200, store.decide(id, verdict, note, actor.name));
        }
      }

      throw new QaError('This page or operation does not exist.', 404);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (!(error instanceof QaError)) console.error('QA Workbench request error:', error?.message || error);
      respond(res, error instanceof QaError ? error.status : 500, {
        error: error instanceof QaError ? error.message : 'QA Workbench could not complete that request.',
      });
    }
  });
}
