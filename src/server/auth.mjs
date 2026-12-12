import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {QaError} from '../core/errors.mjs';

const hash = value => createHash('sha256').update(value).digest();

function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function serializeCookie(name, value, {maxAge, secure, path = '/', httpOnly = true, sameSite = 'Lax'} = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`];
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

function splitList(raw = '') {
  return raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

function escapeHtmlAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function createAuthManager({store, origin, env = process.env, local = false, fetchImpl = fetch}) {
  const allowedOrgs = new Set(splitList(env.GITHUB_ALLOWED_ORGS));
  const allowedUsers = new Set(splitList(env.GITHUB_ALLOWED_USERS));
  const reviewers = new Set(splitList(env.GITHUB_REVIEWERS));
  const ciToken = (env.QA_CI_TOKEN || '').trim();
  const secureCookie = origin.protocol === 'https:';

  function resolveCredentials() {
    const clientId = (env.GITHUB_CLIENT_ID || store.getSetting?.('github_client_id') || '').trim();
    const clientSecret = (env.GITHUB_CLIENT_SECRET || store.getSetting?.('github_client_secret') || '').trim();
    return {clientId, clientSecret, oauthEnabled: Boolean(clientId && clientSecret)};
  }

  function isSetupAvailable() {
    const {oauthEnabled} = resolveCredentials();
    if (oauthEnabled) return false;
    return local || allowedUsers.size > 0 || allowedOrgs.size > 0;
  }

  if (!local && !resolveCredentials().oauthEnabled) {
    console.warn(
      'Notice: QA Workbench started without GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET. Visit the HTTPS UI to complete 1-click GitHub App setup or configure OAuth credentials.',
    );
  }

  function matchesCiToken(req) {
    if (!ciToken) return false;
    const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    if (!bearer) return false;
    return timingSafeEqual(hash(bearer), hash(ciToken));
  }

  function actorForRequest(req) {
    const {oauthEnabled} = resolveCredentials();
    const cookies = parseCookies(req.headers.cookie || '');
    if (cookies.qa_session) {
      const user = store.authenticateSession(cookies.qa_session);
      if (user) {
        return {
          name: user.name || user.login,
          login: user.login,
          avatarUrl: user.avatarUrl,
          role: user.role,
          authMode: 'github',
        };
      }
    }
    if (!oauthEnabled && local) {
      return {
        name: 'Local reviewer',
        login: 'local',
        avatarUrl: null,
        role: 'reviewer',
        authMode: 'local',
      };
    }
    return null;
  }

  function startGithubSetup(res) {
    if (!isSetupAvailable()) {
      throw new QaError('GitHub OAuth is already configured or setup is locked.', 409);
    }
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(18).toString('base64');
    const suffix = randomBytes(3).toString('hex');
    const appName = `QA Workbench ${suffix}`;
    const manifest = {
      name: appName,
      url: origin.origin,
      hook_attributes: {
        url: new URL('/api/webhooks/github', origin).href,
        active: true,
      },
      redirect_url: new URL('/auth/github/setup/callback', origin).href,
      callback_urls: [new URL('/auth/github/callback', origin).href],
      public: false,
      default_permissions: {
        checks: 'write',
        pull_requests: 'write',
        metadata: 'read',
      },
      default_events: ['check_run'],
    };

    const actionUrl = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Redirecting to GitHub…</title>
</head>
<body style="font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 90vh; color: #242536;">
  <form id="gh-manifest" method="post" action="${escapeHtmlAttr(actionUrl)}">
    <input type="hidden" name="manifest" value="${escapeHtmlAttr(JSON.stringify(manifest))}" />
    <noscript><button type="submit">Continue to GitHub App Setup</button></noscript>
  </form>
  <p>Redirecting to GitHub to create <strong>${escapeHtmlAttr(appName)}</strong>…</p>
  <script nonce="${nonce}">document.getElementById('gh-manifest').submit();</script>
</body>
</html>`;

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; form-action https://github.com; frame-ancestors 'none'; base-uri 'none'`,
      'Set-Cookie': serializeCookie('qa_setup_state', state, {maxAge: 600, secure: secureCookie}),
    });
    res.end(html);
  }

  async function completeGithubSetup(req, res, url) {
    if (!isSetupAvailable()) {
      throw new QaError('GitHub OAuth is already configured.', 409);
    }
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const cookies = parseCookies(req.headers.cookie || '');
    const expectedState = cookies.qa_setup_state || '';
    if (!code || !state || !expectedState || !timingSafeEqual(hash(state), hash(expectedState))) {
      throw new QaError('Invalid or expired GitHub setup state. Start setup again from QA Workbench.', 400);
    }

    const convertRes = await fetchImpl(
      `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'qa-workbench',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!convertRes.ok) {
      throw new QaError(`GitHub App manifest conversion failed (HTTP ${convertRes.status}).`, 502);
    }
    const created = await convertRes.json();
    const ownerLogin = String(created?.owner?.login || '').trim().toLowerCase();
    if (!local && !allowedUsers.has(ownerLogin) && !allowedOrgs.has(ownerLogin)) {
      throw new QaError(
        `GitHub account/org "${created?.owner?.login || 'unknown'}" is not in GITHUB_ALLOWED_USERS or GITHUB_ALLOWED_ORGS.`,
        403,
      );
    }
    if (!created?.client_id || !created?.client_secret) {
      throw new QaError('GitHub did not return OAuth client credentials.', 502);
    }

    store.setSetting('github_client_id', created.client_id);
    store.setSetting('github_client_secret', created.client_secret);
    if (created.id) store.setSetting('github_app_id', String(created.id));
    if (created.pem) store.setSetting('github_app_private_key', created.pem);
    if (created.webhook_secret) store.setSetting('github_webhook_secret', created.webhook_secret);
    if (created.slug) store.setSetting('github_app_slug', created.slug);

    res.writeHead(302, {
      Location: '/auth/github',
      'Cache-Control': 'no-store',
      'Set-Cookie': serializeCookie('qa_setup_state', '', {maxAge: 0, secure: secureCookie}),
    });
    res.end();
  }

  function startGithubLogin(res) {
    const {clientId, oauthEnabled} = resolveCredentials();
    if (!oauthEnabled) throw new QaError('GitHub OAuth is not configured on this instance.', 503);
    const state = randomBytes(24).toString('base64url');
    const redirectUri = new URL('/auth/github/callback', origin).href;
    const isGithubApp = clientId.startsWith('Iv');
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', clientId);
    authorize.searchParams.set('redirect_uri', redirectUri);
    if (!isGithubApp) {
      authorize.searchParams.set('scope', allowedOrgs.size > 0 ? 'read:user read:org' : 'read:user');
    }
    authorize.searchParams.set('state', state);

    res.writeHead(302, {
      Location: authorize.href,
      'Cache-Control': 'no-store',
      'Set-Cookie': serializeCookie('qa_oauth_state', state, {maxAge: 600, secure: secureCookie}),
    });
    res.end();
  }

  async function completeGithubLogin(req, res, url) {
    const {clientId, clientSecret, oauthEnabled} = resolveCredentials();
    if (!oauthEnabled) throw new QaError('GitHub OAuth is not configured.', 503);
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const cookies = parseCookies(req.headers.cookie || '');
    const expectedState = cookies.qa_oauth_state || '';
    if (!code || !state || !expectedState || !timingSafeEqual(hash(state), hash(expectedState))) {
      throw new QaError('Invalid or expired GitHub OAuth state. Start sign-in again.', 400);
    }

    const tokenRes = await fetchImpl('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {Accept: 'application/json', 'Content-Type': 'application/json'},
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: new URL('/auth/github/callback', origin).href,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!tokenRes.ok) throw new QaError('GitHub OAuth token exchange failed.', 502);
    const tokenBody = await tokenRes.json();
    const accessToken = tokenBody?.access_token;
    if (!accessToken || typeof accessToken !== 'string') {
      throw new QaError('GitHub did not return an access token.', 401);
    }

    const ghHeaders = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'qa-workbench',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const userRes = await fetchImpl('https://api.github.com/user', {
      headers: ghHeaders,
      signal: AbortSignal.timeout(15_000),
    });
    if (!userRes.ok) throw new QaError('Unable to read GitHub user profile.', 502);
    const profile = await userRes.json();
    const login = String(profile?.login || '').trim();
    const githubId = Number(profile?.id);
    if (!login || !Number.isSafeInteger(githubId)) {
      throw new QaError('GitHub returned an incomplete user identity.', 502);
    }

    const lowerLogin = login.toLowerCase();
    let permitted = allowedUsers.size === 0 && allowedOrgs.size === 0;
    if (allowedUsers.has(lowerLogin)) permitted = true;
    if (!permitted && allowedOrgs.size > 0) {
      const orgsRes = await fetchImpl('https://api.github.com/user/orgs?per_page=100', {
        headers: ghHeaders,
        signal: AbortSignal.timeout(15_000),
      });
      if (orgsRes.ok) {
        const orgs = await orgsRes.json();
        if (Array.isArray(orgs) && orgs.some(org => allowedOrgs.has(String(org?.login || '').toLowerCase()))) {
          permitted = true;
        }
      }
    }
    if (!permitted) {
      throw new QaError(`GitHub account @${login} is not authorized to access this QA Workbench.`, 403);
    }

    const role = reviewers.size === 0 || reviewers.has(lowerLogin) ? 'reviewer' : 'editor';
    const session = store.createSession({
      githubId,
      login,
      name: String(profile.name || login).slice(0, 120),
      avatarUrl: typeof profile.avatar_url === 'string' ? profile.avatar_url.slice(0, 500) : null,
      role,
    });

    res.writeHead(302, {
      Location: '/',
      'Cache-Control': 'no-store',
      'Set-Cookie': [
        serializeCookie('qa_oauth_state', '', {maxAge: 0, secure: secureCookie}),
        serializeCookie('qa_session', session.token, {maxAge: 7 * 24 * 3600, secure: secureCookie}),
      ],
    });
    res.end();
  }

  function logout(req, res) {
    const cookies = parseCookies(req.headers.cookie || '');
    if (cookies.qa_session) store.deleteSession(cookies.qa_session);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': serializeCookie('qa_session', '', {maxAge: 0, secure: secureCookie}),
    });
    res.end(JSON.stringify({ok: true}));
  }

  return {
    get oauthEnabled() {
      return resolveCredentials().oauthEnabled;
    },
    get setupAvailable() {
      return isSetupAvailable();
    },
    ciTokenConfigured: Boolean(ciToken),
    matchesCiToken,
    actorForRequest,
    startGithubSetup,
    completeGithubSetup,
    startGithubLogin,
    completeGithubLogin,
    logout,
  };
}
