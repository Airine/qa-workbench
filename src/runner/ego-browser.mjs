import {execFile} from 'node:child_process';
import {mkdtemp, readFile, readdir, realpath, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, isAbsolute, join, relative, resolve} from 'node:path';

const errors = {
  scope: 'The browser navigated outside the target allowed origins.',
  space: 'The original Ego Lite TaskSpace or managed tab is missing or changed ownership.',
  profile: 'The selected Ego Lite profile is unavailable or differs from the assigned profile.',
  identity: 'The target identity probe failed or changed account during the trial.',
  upload: 'The requested upload file is unavailable in the allowed fixtures directory.',
  cli: 'Ego Lite could not complete the browser operation. Check that Ego Lite is running.',
};

export function resolveObservedControl(controls, request) {
  if (!/^[a-f0-9]{64}$/.test(request.key || '') || !/^@\d{1,9}$/.test(request.ref || '')) return null;
  const matches = controls.filter(control => control.key === request.key && control.label === request.label);
  return matches.length === 1 ? matches[0] : null;
}

export function prepareViewportMask({allowedOrigins, href, token, maskSelectors = [], loginSelectors = []}) {
  if (!allowedOrigins.includes(location.origin) || location.href !== href) return null;
  const visible = el => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
  for (const sel of loginSelectors) {
    try {
      if ([...document.querySelectorAll(sel)].some(visible)) return null;
    } catch {}
  }
  const style = document.createElement('style');
  style.id = token;
  style.textContent =
    `[data-qa-mask="${token}"]{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;background:#c4cad1!important;border-radius:3px}` +
    `[data-qa-hide="${token}"]{visibility:hidden!important}`;
  document.head.append(style);

  const removeMask = () => {
    for (const attr of ['data-qa-mask', 'data-qa-hide']) {
      for (const el of document.querySelectorAll(`[${attr}="${token}"]`)) el.removeAttribute(attr);
    }
    style.remove();
  };

  try {
    for (const sel of maskSelectors) {
      let nodes = [];
      try {
        nodes = [...document.querySelectorAll(sel)];
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (!visible(el)) continue;
        if (['IMG', 'CANVAS', 'VIDEO', 'IFRAME'].includes(el.tagName)) el.setAttribute('data-qa-hide', token);
        else el.setAttribute('data-qa-mask', token);
      }
    }
    const state = {dirty: false, removeMask};
    state.observer = new MutationObserver(() => {
      state.dirty = true;
    });
    state.observer.observe(document.body, {subtree: true, childList: true, characterData: true, attributes: true});
    style.qaEvidence = state;
    const ratio = Math.max(1, devicePixelRatio || 1);
    const scale = Math.min(1, 1920 / (innerWidth * ratio), 1200 / (innerHeight * ratio));
    return {
      clip: {x: scrollX, y: scrollY, width: innerWidth, height: innerHeight, scale},
      viewport: [scrollX, scrollY, innerWidth, innerHeight],
    };
  } catch (e) {
    removeMask();
    throw e;
  }
}

export function releaseViewportMask({allowedOrigins, href, token, viewport}) {
  const style = document.getElementById(token);
  const state = style?.qaEvidence;
  if (!state) return false;
  try {
    return Boolean(
      !state.dirty &&
        !state.observer.takeRecords().length &&
        style.sheet &&
        [scrollX, scrollY, innerWidth, innerHeight].every((n, i) => n === viewport[i]) &&
        location.href === href &&
        allowedOrigins.includes(location.origin),
    );
  } finally {
    state.observer.disconnect();
    state.removeMask();
  }
}

export async function captureMaskedPng(page, scope) {
  const crop = await page.evaluate(prepareViewportMask, scope);
  if (!crop) return null;
  let shot;
  let valid = false;
  try {
    shot = await page.cdp('Page.captureScreenshot', {
      format: 'png',
      clip: crop.clip,
      fromSurface: true,
      captureBeyondViewport: false,
    });
  } finally {
    valid = await page.evaluate(releaseViewportMask, {...scope, viewport: crop.viewport});
  }
  if (!valid || !shot?.data) return null;
  const bytes = Buffer.from(shot.data, 'base64');
  if (bytes.length > 8 * 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return null;
  }
  return bytes;
}

// Executed inside Ego Lite's Node runtime.
async function operateInEgo(op, args) {
  const stop = code => {
    throw new Error(code);
  };
  const target = args.target;
  const allowedOrigins = Array.isArray(target?.allowedOrigins) && target.allowedOrigins.length
    ? target.allowedOrigins
    : [new URL(target.baseUrl).origin];
  const spaceTitle = 'QA Workbench ' + args.runId;

  const entryUrl = () => new URL(target.entryPath || '/', target.baseUrl).href;

  let task;
  if (op === 'open') {
    const profileId = args.profileId;
    if (profileId && !(await profiles()).some(p => p.id === profileId)) stop('profile');
    if ((await listTaskSpaces()).some(s => s.name === spaceTitle)) stop('space');
    task = await taskSpace(spaceTitle, profileId ? {profileId} : {});
  } else {
    const entry = (await listTaskSpaces()).find(s => s.id === args.spaceId);
    if (!entry || entry.name !== spaceTitle) stop('space');
    if (args.profileId && entry.profileId !== args.profileId) stop('profile');
    if (op === 'resume') {
      if (entry.ownership !== 'agentDelegatedToUser') stop('space');
      task = await takeOverTaskSpace(entry.id);
    } else {
      if (entry.ownership !== 'agent') stop('space');
      task = await taskSpace(entry.id);
    }
  }

  const page = (await task.pages()).find(p => p.label === 'p1');
  if (!page) stop('space');

  if (op === 'open') {
    if (!['about:blank', 'chrome://new-tab-page/', 'chrome://newtab/'].includes(await page.url())) stop('space');
    const entry = (await listTaskSpaces()).find(s => s.id === task.spaceId);
    if (!entry || (args.profileId && entry.profileId !== args.profileId)) stop('profile');
    await page.goto(entryUrl(), {waitUntil: 'domcontentloaded', timeout: 35_000});
    return {spaceId: task.spaceId, page: 'p1', profileId: entry.profileId};
  }

  if (op === 'close') {
    await task.finish({keep: []});
    return {};
  }

  if (op === 'handoff') {
    await task.handOff();
    return {};
  }

  const currentRawUrl = await page.url();
  let u;
  try {
    u = new URL(currentRawUrl);
  } catch {
    stop('scope');
  }

  const isAllowedOrigin = allowedOrigins.includes(u.origin) && !u.username && !u.password;
  const loginPaths = target.auth?.loginPaths || ['/login', '/signin', '/auth'];
  const matchesLoginPath = loginPaths.some(pattern => {
    if (pattern.endsWith('*')) return u.pathname.startsWith(pattern.slice(0, -1));
    return u.pathname === pattern || u.pathname.startsWith(pattern + '/');
  });

  if (op === 'resume') {
    if (!isAllowedOrigin || matchesLoginPath) {
      await page.goto(entryUrl(), {waitUntil: 'domcontentloaded', timeout: 35_000});
    }
    return {};
  }

  // External origin redirects (such as Google / GitHub / Okta OAuth) or login routes trigger login handoff
  if (!isAllowedOrigin || matchesLoginPath) {
    return {login: true, location: isAllowedOrigin ? u.pathname : u.origin};
  }

  const authCheck = await page.evaluate(
    async ({allowed, loginSelectors, readySelector, identityProbe}) => {
      if (!allowed.includes(location.origin)) return {login: true};
      const visible = el => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
      for (const sel of loginSelectors || []) {
        try {
          if ([...document.querySelectorAll(sel)].some(visible)) return {login: true};
        } catch {}
      }
      if (identityProbe?.path) {
        try {
          const r = await fetch(identityProbe.path, {
            credentials: 'same-origin',
            mode: 'same-origin',
            redirect: 'manual',
            cache: 'no-store',
            headers: {Accept: 'application/json'},
            signal: AbortSignal.timeout(10_000),
          });
          if ([0, 401, 403].includes(r.status)) return {login: true};
          if (!r.ok) return {error: 'identity'};
          const body = await r.json();
          const readField = (obj, path) =>
            path ? path.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj) : null;
          const actor = readField(body, identityProbe.actorField);
          const tenant = identityProbe.tenantField ? readField(body, identityProbe.tenantField) : 'default';
          if (!actor) return {login: true};
          return {login: false, actor: String(actor), tenant: String(tenant || 'default')};
        } catch {
          return {error: 'identity'};
        }
      }
      if (readySelector) {
        try {
          await new Promise(resolve => {
            if (document.querySelector(readySelector)) return resolve();
            const timer = setTimeout(resolve, 4000);
            const obs = new MutationObserver(() => {
              if (document.querySelector(readySelector)) {
                clearTimeout(timer);
                obs.disconnect();
                resolve();
              }
            });
            obs.observe(document.documentElement, {childList: true, subtree: true});
          });
        } catch {}
      }
      return {login: false, actor: 'authenticated', tenant: 'default'};
    },
    {
      allowed: allowedOrigins,
      loginSelectors: target.auth?.loginSelectors || ['input[type=password]', 'input[autocomplete=one-time-code]'],
      readySelector: target.auth?.readySelector || 'main, [role=main], h1, body',
      identityProbe: target.auth?.identityProbe || null,
    },
  );

  if (authCheck?.error) stop(authCheck.error);
  if (authCheck?.login) return {login: true};
  if (args.actor && authCheck.actor && args.actor !== authCheck.actor) stop('identity');
  if (args.tenant && authCheck.tenant && args.tenant !== authCheck.tenant) stop('identity');

  if (op === 'probe') {
    const build = await page.evaluate(() => {
      const meta = document.querySelector('meta[name="app-build"], meta[name="build-sha"], meta[name="version"], meta[name="supply-build"]')?.content;
      return meta && /^[\w.:-]{3,120}$/.test(meta) ? meta : null;
    });
    return {login: false, actor: authCheck.actor, tenant: authCheck.tenant, build};
  }

  if (op === 'navigate') {
    const dest = args.path.startsWith('#')
      ? new URL(u.pathname + u.search + args.path, u.origin)
      : new URL(args.path, target.baseUrl);
    if (!allowedOrigins.includes(dest.origin)) stop('scope');
    await page.goto(dest.href, {waitUntil: 'domcontentloaded', timeout: 35_000});
    return {location: dest.pathname + dest.search + dest.hash};
  }

  if (op === 'reload') {
    await page.reload({waitUntil: 'domcontentloaded', timeout: 35_000});
    const afterUrl = new URL(await page.url());
    if (!allowedOrigins.includes(afterUrl.origin)) return {login: true};
    return {location: afterUrl.pathname + afterUrl.search + afterUrl.hash};
  }

  if (op === 'screenshot') {
    const {randomUUID} = await import('node:crypto');
    const maskSelectors =
      target.privacyMask?.mode === 'none'
        ? ['input[type=password]']
        : [...(target.privacyMask?.selectors || []), 'input[type=password]'];
    const bytes = await captureMaskedPng(page, {
      allowedOrigins,
      href: u.href,
      token: 'qa-' + randomUUID(),
      maskSelectors,
      loginSelectors: target.auth?.loginSelectors || ['input[type=password]', 'input[autocomplete=one-time-code]'],
    });
    if (!bytes) return {};
    const {writeFile} = await import('node:fs/promises');
    await writeFile(args.screenshotFile, bytes, {flag: 'wx', mode: 0o600});
    return {captured: true};
  }

  if (op === 'checks') {
    const results = await page.evaluate(async checks => {
      const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
      const visible = el => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
      const bodyText = norm(document.body?.innerText || '');
      const currentPath = location.pathname + location.search + location.hash;
      const out = [];
      for (const c of checks || []) {
        if (c.kind === 'url_contains') {
          const passed = currentPath.includes(c.value) || location.href.includes(c.value);
          out.push({label: c.label, expected: c.value, actual: currentPath, passed});
        } else if (c.kind === 'visible_text') {
          const needle = norm(c.value);
          const passed = bodyText.includes(needle);
          out.push({label: c.label, expected: needle, actual: passed ? needle : '[not visible]', passed});
        } else if (c.kind === 'text_absent') {
          const needle = norm(c.value);
          const present = bodyText.includes(needle);
          out.push({label: c.label, expected: 'absent', actual: present ? needle : 'absent', passed: !present});
        } else if (c.kind === 'element_visible') {
          let count = 0;
          try {
            count = [...document.querySelectorAll(c.value)].filter(visible).length;
          } catch {}
          out.push({label: c.label, expected: `visible (${c.value})`, actual: count > 0 ? `visible (${count})` : '[not visible]', passed: count > 0});
        } else if (c.kind === 'media_playable') {
          const sel = c.value || 'video, audio';
          let media = [];
          try {
            media = [...document.querySelectorAll(sel)];
          } catch {}
          const playable = media.find(el => !el.error && (el.readyState >= 1 || Boolean(el.currentSrc || el.src)));
          out.push({
            label: c.label,
            expected: 'playable media',
            actual: playable ? `readyState=${playable.readyState}` : media.length ? 'media error or empty src' : '[no media element]',
            passed: Boolean(playable),
          });
        } else if (c.kind === 'api_status') {
          try {
            const r = await fetch(new URL(c.value, location.origin).href, {
              credentials: 'same-origin',
              cache: 'no-store',
              signal: AbortSignal.timeout(10_000),
            });
            out.push({label: c.label, expected: 'HTTP 2xx', actual: `HTTP ${r.status}`, passed: r.ok});
          } catch {
            out.push({label: c.label, expected: 'HTTP 2xx', actual: 'network error', passed: false});
          }
        }
      }
      return {location: currentPath, checks: out};
    }, args.checks || []);
    return results;
  }

  // Observe interactive controls on the page & bind deterministic fingerprints
  const domState = await page.evaluate(() => {
    const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      if (!el || el.disabled || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1 && getComputedStyle(el).visibility === 'visible';
    };
    const cssPath = el => {
      if (el.id && /^[A-Za-z][\w:-]*$/.test(el.id) && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
        return '#' + CSS.escape(el.id);
      }
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 6) {
        let seg = cur.tagName.toLowerCase();
        const parent = cur.parentElement;
        if (parent) {
          const siblings = [...parent.children].filter(ch => ch.tagName === cur.tagName);
          if (siblings.length > 1) seg += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
        parts.unshift(seg);
        cur = parent;
      }
      return 'body > ' + parts.join(' > ');
    };
    const labelFor = el => {
      const aria = el.getAttribute('aria-label');
      if (aria && norm(aria)) return norm(aria);
      if (el.id) {
        const assoc = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (assoc && norm(assoc.innerText)) return norm(assoc.innerText);
      }
      const wrapLabel = el.closest('label');
      if (wrapLabel && norm(wrapLabel.innerText)) return norm(wrapLabel.innerText);
      const text = norm(el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
      return text;
    };

    const headings = [...document.querySelectorAll('h1, h2, h3')]
      .filter(visible)
      .map(h => norm(h.innerText).slice(0, 120))
      .filter(Boolean)
      .slice(0, 10);

    const candidates = [
      ...document.querySelectorAll(
        'a[href], button, [role="button"], [role="tab"], [role="menuitem"], input:not([type="hidden"]):not([type="password"]), textarea, select',
      ),
    ];

    const items = [];
    for (const el of candidates) {
      if (items.length >= 60) break;
      const isFile = el.tagName === 'INPUT' && el.type === 'file';
      if (!isFile && !visible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      let kind = 'button';
      if (tag === 'a') kind = 'link';
      else if (isFile) kind = 'file';
      else if (tag === 'select') kind = 'select';
      else if (tag === 'textarea' || (tag === 'input' && !['button', 'submit', 'checkbox', 'radio'].includes(type))) {
        kind = 'input';
      }
      const label = (labelFor(el) || (isFile ? 'File upload input' : '')).slice(0, 160);
      if (!label) continue;
      const selector = cssPath(el);
      const options =
        kind === 'select'
          ? [...el.options].slice(0, 20).map(o => norm(o.value || o.textContent).slice(0, 80)).filter(Boolean)
          : undefined;
      items.push({
        kind,
        label,
        selector,
        href: tag === 'a' ? el.getAttribute('href') || '' : '',
        placeholder: el.getAttribute('placeholder') || '',
        options,
      });
    }

    return {
      title: norm(document.title).slice(0, 160),
      path: location.pathname + location.search + location.hash,
      href: location.href,
      headings,
      items,
    };
  });

  const {createHash} = await import('node:crypto');
  const controls = domState.items.map((item, idx) => {
    const key = createHash('sha256')
      .update(JSON.stringify([domState.href, item.kind, item.label, item.selector, item.href]))
      .digest('hex');
    return {
      ref: '@' + (idx + 1),
      key,
      kind: item.kind,
      label: item.label,
      selector: item.selector,
      placeholder: item.placeholder,
      options: item.options,
    };
  });

  if (op === 'inspect') {
    return {
      title: domState.title,
      path: domState.path,
      headings: domState.headings,
      controls: controls.map(({ref, key, kind, label, placeholder, options}) => ({
        ref,
        key,
        kind,
        label,
        placeholder,
        options,
      })),
    };
  }

  if (op === 'act') {
    const selected = resolveObservedControl(controls, args);
    if (!selected) return {stale: true};
    const stillSameHref = await page.evaluate(expected => location.href === expected, domState.href);
    if (!stillSameHref) return {stale: true};

    const loc = 'loc=css:' + selected.selector;
    if (args.action === 'click') {
      await page.click(loc, {label: selected.label});
    } else if (args.action === 'fill') {
      await page.fill(loc, String(args.value ?? ''));
    } else if (args.action === 'select') {
      await page. evaluate(
        ({sel, val}) => {
          const el = document.querySelector(sel);
          if (!el || el.tagName !== 'SELECT') throw new Error('Target is not a <select> element.');
          const opt = [...el.options].find(o => o.value === val || o.textContent.trim() === val);
          if (!opt) throw new Error('Option not found.');
          el.value = opt.value;
          el.dispatchEvent(new Event('input', {bubbles: true}));
          el.dispatchEvent(new Event('change', {bubbles: true}));
        },
        {sel: selected.selector, val: String(args.value ?? '')},
      );
    } else if (args.action === 'upload') {
      if (!args.uploadFilePath) stop('upload');
      if (typeof page.setInputFiles === 'function') {
        await page.setInputFiles(loc, args.uploadFilePath);
      } else {
        const { DOM } = await page.cdp('DOM.getDocument', {depth: 0});
        const docNode = DOM || (await page.cdp('DOM.getDocument'));
        const rootId = docNode.root.nodeId;
        const {nodeId} = await page.cdp('DOM.querySelector', {nodeId: rootId, selector: selected.selector});
        if (!nodeId) stop('upload');
        await page.cdp('DOM.setFileInputFiles', {nodeId, files: [args.uploadFilePath]});
      }
    } else {
      stop('cli');
    }

    await new Promise(r => setTimeout(r, 400));
    const nextUrl = new URL(await page.url());
    return {
      executed: true,
      ref: selected.ref,
      location: allowedOrigins.includes(nextUrl.origin)
        ? nextUrl.pathname + nextUrl.search + nextUrl.hash
        : nextUrl.origin,
    };
  }

  stop('cli');
}

export async function listAllowedFixtures(workspace, fixturesDir) {
  if (!workspace || !fixturesDir) return {dir: null, files: []};
  const candidate = isAbsolute(fixturesDir) ? fixturesDir : resolve(workspace, fixturesDir);
  try {
    const real = await realpath(candidate);
    const info = await stat(real);
    if (!info.isDirectory()) return {dir: null, files: []};
    const entries = await readdir(real, {withFileTypes: true});
    const files = entries
      .filter(e => e.isFile() && !e.name.startsWith('.') && e.name.length <= 140)
      .map(e => e.name)
      .sort()
      .slice(0, 50);
    return {dir: real, files};
  } catch {
    return {dir: null, files: []};
  }
}

export async function resolveFixtureUploadPath(fixturesRoot, requestedName) {
  if (!fixturesRoot || typeof requestedName !== 'string') {
    throw new Error(errors.upload);
  }
  const cleanName = basename(requestedName.trim());
  if (!cleanName || cleanName !== requestedName.trim() || cleanName.startsWith('.')) {
    throw new Error(errors.upload);
  }
  const full = await realpath(join(fixturesRoot, cleanName)).catch(() => null);
  if (!full || relative(fixturesRoot, full) !== cleanName) {
    throw new Error(errors.upload);
  }
  const info = await stat(full).catch(() => null);
  if (!info?.isFile()) throw new Error(errors.upload);
  return full;
}

export function createEgoBrowser(signal) {
  return async (op, args) => {
    signal?.throwIfAborted();
    if (!args?.target?.baseUrl) throw new Error('Target configuration with baseUrl is required.');
    const folder = op === 'screenshot' ? await mkdtemp(join(tmpdir(), 'qa-ego-shot-')) : null;
    if (folder) args = {...args, screenshotFile: join(folder, 'checkpoint.png')};
    try {
      const receipt = await invokeEgoCli(op, args, signal);
      return folder && receipt.captured ? {png: await readFile(args.screenshotFile)} : receipt;
    } finally {
      if (folder) await rm(folder, {recursive: true, force: true});
    }
  };
}

async function invokeEgoCli(op, args, signal) {
  const helpers = [
    resolveObservedControl,
    prepareViewportMask,
    releaseViewportMask,
    captureMaskedPng,
    operateInEgo,
  ]
    .map(fn => fn.toString())
    .join('\n');

  const script =
    helpers +
    '\ntry { const data = await operateInEgo(' +
    JSON.stringify(op) +
    ',' +
    JSON.stringify(args) +
    '); console.log("QA_RUNNER_RESULT " + JSON.stringify({data})); }' +
    ' catch (err) { console.log("QA_RUNNER_RESULT " + JSON.stringify({error: ' +
    '["scope","space","profile","identity","upload"].includes(err.message) ? err.message : "cli", ' +
    'code: /^EGO_[A-Z_]{1,55}$/.test(err.code) ? err.code : null})); }';

  const output = await new Promise((resolvePromise, reject) => {
    const timeout = 90_000;
    const child = execFile(
      'ego-browser',
      ['nodejs'],
      {timeout, maxBuffer: 512_000, signal, killSignal: 'SIGKILL'},
      (err, stdout, stderr) =>
        err
          ? reject(new Error(`Ego Lite command failed during ${op} (${err.code || 'interrupted'}).`))
          : resolvePromise(stdout + '\n' + stderr),
    );
    child.stdin.on('error', e => {
      if (e.code !== 'EPIPE') reject(new Error(errors.cli));
    });
    child.stdin.end(script);
  });

  const line = output.split('\n').find(value => value.startsWith('QA_RUNNER_RESULT '));
  if (!line) throw new Error(`Ego Lite did not return an operation receipt during ${op}.`);
  const result = JSON.parse(line.slice('QA_RUNNER_RESULT '.length));
  if (result.error) {
    throw new Error(
      (errors[result.error] || errors.cli) + ` Operation: ${op}${result.code ? ` (${result.code}).` : '.'}`,
    );
  }
  return result.data;
}
