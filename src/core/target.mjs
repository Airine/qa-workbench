import {parse as parseYaml} from 'yaml';
import {QaError} from './errors.mjs';

const slugPattern = /^[a-z0-9][a-z0-9-]{1,62}$/;

function cleanString(value, field, max, required = true) {
  if (typeof value !== 'string') {
    if (!required && value == null) return '';
    throw new QaError(`${field} must be a string.`);
  }
  const trimmed = value.trim();
  if ((required && !trimmed) || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new QaError(`${field} must be ${required ? 'non-empty and ' : ''}at most ${max} characters.`);
  }
  return trimmed;
}

export function normalizeOriginUrl(raw, {allowHttpLoopback = true, field = 'Base URL'} = {}) {
  let url;
  try {
    url = new URL(cleanString(raw, field, 500));
  } catch {
    throw new QaError(`${field} must be a valid URL.`);
  }
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash) {
    throw new QaError(`${field} must not include credentials, query parameters, or fragments.`);
  }
  if (url.protocol !== 'https:' && !(allowHttpLoopback && url.protocol === 'http:' && isLoopback)) {
    throw new QaError(`${field} must use HTTPS (or loopback HTTP for local development).`);
  }
  return url;
}

export function normalizeTarget(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new QaError('Provide a target configuration object.');
  }
  const id = cleanString(input.id, 'Target ID', 63);
  if (!slugPattern.test(id)) {
    throw new QaError('Target ID must be 2–63 lowercase letters, digits, or hyphens.');
  }
  const name = cleanString(input.name, 'Target name', 120);
  const base = normalizeOriginUrl(input.baseUrl, {field: 'Target baseUrl'});
  const baseUrl = base.origin + (base.pathname === '/' ? '' : base.pathname.replace(/\/+$/, ''));

  const extraOrigins = Array.isArray(input.allowedOrigins) ? input.allowedOrigins : [];
  if (extraOrigins.length > 8) throw new QaError('Specify at most 8 allowed origins.');
  const allowedSet = new Set([base.origin]);
  for (const item of extraOrigins) {
    const parsed = normalizeOriginUrl(item, {field: 'Allowed origin'});
    allowedSet.add(parsed.origin);
  }

  const entryPath = cleanString(input.entryPath ?? '/', 'Entry path', 300);
  if (!entryPath.startsWith('/')) {
    throw new QaError('Entry path must start with "/".');
  }

  const rawAuth = input.auth && typeof input.auth === 'object' ? input.auth : {};
  const rawLoginPaths = Array.isArray(rawAuth.loginPaths) ? rawAuth.loginPaths : ['/login', '/signin', '/auth'];
  if (rawLoginPaths.length > 16) throw new QaError('Specify at most 16 login paths.');
  const loginPaths = rawLoginPaths.map(p => cleanString(p, 'Login path', 200));

  const rawLoginSelectors = Array.isArray(rawAuth.loginSelectors)
    ? rawAuth.loginSelectors
    : ['input[type=password]', 'input[autocomplete=one-time-code]'];
  if (rawLoginSelectors.length > 12) throw new QaError('Specify at most 12 login selectors.');
  const loginSelectors = rawLoginSelectors.map(s => cleanString(s, 'Login selector', 240));

  const readySelector = cleanString(
    rawAuth.readySelector ?? 'main, [role=main], h1, body',
    'Ready selector',
    250,
  );

  let identityProbe = null;
  if (rawAuth.identityProbe && typeof rawAuth.identityProbe === 'object') {
    const probePath = cleanString(rawAuth.identityProbe.path, 'Identity probe path', 250);
    if (!probePath.startsWith('/')) throw new QaError('Identity probe path must start with "/".');
    identityProbe = {
      path: probePath,
      actorField: cleanString(rawAuth.identityProbe.actorField ?? 'id', 'Identity actorField', 120),
      tenantField: cleanString(rawAuth.identityProbe.tenantField ?? '', 'Identity tenantField', 120, false),
    };
  }

  const routes = {};
  if (input.routes && typeof input.routes === 'object' && !Array.isArray(input.routes)) {
    const entries = Object.entries(input.routes);
    if (entries.length > 32) throw new QaError('Specify at most 32 named routes.');
    for (const [key, route] of entries) {
      if (!/^[a-z0-9_-]{1,40}$/i.test(key) || !route || typeof route !== 'object') {
        throw new QaError(`Invalid named route "${key}".`);
      }
      const routePath = cleanString(route.path, `Route ${key} path`, 300);
      if (!routePath.startsWith('/') && !routePath.startsWith('#')) {
        throw new QaError(`Route ${key} path must start with "/" or "#".`);
      }
      routes[key] = {
        path: routePath,
        label: cleanString(route.label || key, `Route ${key} label`, 120),
      };
    }
  }

  const rawMask = input.privacyMask && typeof input.privacyMask === 'object' ? input.privacyMask : {};
  const maskMode = rawMask.mode ?? 'selectors';
  if (!['none', 'selectors'].includes(maskMode)) {
    throw new QaError('Privacy mask mode must be "none" or "selectors".');
  }
  const rawMaskSelectors = Array.isArray(rawMask.selectors) ? rawMask.selectors : ['[data-qa-redact]'];
  if (rawMaskSelectors.length > 24) throw new QaError('Specify at most 24 privacy mask selectors.');
  const maskSelectors = rawMaskSelectors.map(s => cleanString(s, 'Privacy mask selector', 240));

  const fixturesDir = cleanString(input.fixturesDir ?? '', 'Fixtures directory', 300, false);
  const description = cleanString(input.description ?? '', 'Target description', 1000, false);

  return {
    id,
    name,
    description,
    baseUrl,
    allowedOrigins: [...allowedSet],
    entryPath,
    auth: {
      loginPaths,
      loginSelectors,
      readySelector,
      identityProbe,
    },
    routes,
    privacyMask: {
      mode: maskMode,
      selectors: maskSelectors,
    },
    fixturesDir,
  };
}

export function applyTargetOverride(target, overrideBaseUrl) {
  if (!overrideBaseUrl) return target;
  const parsed = normalizeOriginUrl(overrideBaseUrl, {field: 'Override baseUrl'});
  const nextBase = parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''));
  return {
    ...target,
    baseUrl: nextBase,
    allowedOrigins: [...new Set([parsed.origin, ...target.allowedOrigins])],
  };
}

export function parseTargetsConfig(yamlText) {
  let doc;
  try {
    doc = parseYaml(yamlText);
  } catch {
    throw new QaError('Invalid YAML in targets configuration.');
  }
  const list = Array.isArray(doc) ? doc : doc?.targets;
  if (!Array.isArray(list)) throw new QaError('Targets YAML must contain a "targets" array.');
  return list.map(normalizeTarget);
}
