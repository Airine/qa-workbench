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

export function createAuthManager({store, origin, env = process.env, local = false, fetchImpl = fetch}) {
  const clientId = (env.GITHUB_CLIENT_ID || '').trim();
  const clientSecret = (env.GITHUB_CLIENT_SECRET || '').trim();
  const oauthEnabled = Boolean(clientId && clientSecret);
  if (!local && !oauthEnabled) {
    console.warn(
      'Warning: QA Workbench started in server mode without GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET. All UI sign-ins remain locked until GitHub OAuth is configured.',
    );
  }
  const allowedOrgs = new Set(splitList(env.GITHUB_ALLOWED_ORGS));
  const allowedUsers = new Set(splitList(env.GITHUB_ALLOWED_USERS));
  const reviewers = new Set(splitList(env.GITHUB_REVIEWERS));
  const ciToken = (env.QA_CI_TOKEN || '').trim();
  const secureCookie = origin.protocol === 'https:';

  function matchesCiToken(req) {
    if (!ciToken) return false;
    const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    if (!bearer) return false;
    return timingSafeEqual(hash(bearer), hash(ciToken));
  }

  function actorForRequest(req) {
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

  function startGithubLogin(res) {
    if (!oauthEnabled) throw new QaError('GitHub OAuth is not configured on this instance.', 503);
    const state = randomBytes(24).toString('base64url');
    const redirectUri = new URL('/auth/github/callback', origin).href;
    const scope = allowedOrgs.size > 0 ? 'read:user read:org' : 'read:user';
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', clientId);
    authorize.searchParams.set('redirect_uri', redirectUri);
    authorize.searchParams.set('scope', scope);
    authorize.searchParams.set('state', state);

    res.writeHead(302, {
      Location: authorize.href,
      'Cache-Control': 'no-store',
      'Set-Cookie': serializeCookie('qa_oauth_state', state, {maxAge: 600, secure: secureCookie}),
    });
    res.end();
  }

  async function completeGithubLogin(req, res, url) {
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
      if (!orgsRes.ok) throw new QaError('Unable to verify GitHub organization membership.', 502);
      const orgs = await orgsRes.json();
      if (Array.isArray(orgs) && orgs.some(org => allowedOrgs.has(String(org?.login || '').toLowerCase()))) {
        permitted = true;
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
    oauthEnabled,
    ciTokenConfigured: Boolean(ciToken),
    matchesCiToken,
    actorForRequest,
    startGithubLogin,
    completeGithubLogin,
    logout,
  };
}
