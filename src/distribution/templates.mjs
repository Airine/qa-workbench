import {readFile} from 'node:fs/promises';
import {isAbsolute} from 'node:path';

const read = name => readFile(new URL(name, import.meta.url), 'utf8');

function checkOrigin(value, local) {
  const url = new URL(value);
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    (local ? !isLoopback : url.protocol !== 'https:' && !isLoopback) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid Workbench origin for runner installer.');
  }
  return url.origin;
}

async function nodeSetup(nodePath) {
  if (nodePath === undefined) {
    return (await read('./local-node.sh')).trimEnd().replace('__WORKBENCH_NODE__', "''");
  }
  if (typeof nodePath !== 'string' || !isAbsolute(nodePath) || /[\u0000-\u001f\u007f]/.test(nodePath)) {
    throw new Error('Workbench must provide an absolute Node executable path.');
  }
  const literal = "'" + nodePath.replaceAll("'", "'\\''") + "'";
  return (await read('./local-node.sh')).trimEnd().replace('__WORKBENCH_NODE__', () => literal);
}

export async function runnerLauncher(digest, nodePath) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid runner package digest.');
  const setup = await nodeSetup(nodePath);
  return (await read('./launcher.sh'))
    .replace('__RUNNER_SHA256__', digest)
    .replace('# __NODE_SETUP__', () => setup);
}

export async function runnerInstaller(digest, rawOrigin, local = true, nodePath = undefined) {
  const origin = checkOrigin(rawOrigin, local);
  const launcher = await runnerLauncher(digest, local ? nodePath : undefined);
  const options = await read('./local-options.sh');
  const download = await read('./download-package.sh');
  const install =
    'install_package "${XDG_DATA_HOME:-$HOME/.local/share}/qa-workbench/cli" ' + digest + " '" + origin + "'";

  const prepare = local
    ? download + '\n' + install
    : [
        download,
        'if [[ -n "$instance" ]]; then',
        '  if [[ -t 0 ]]; then IFS= read -rs -p "Workbench pairing code: " pairing_code || exit 1; echo >&2',
        '  else IFS= read -r pairing_code || [[ -n "${pairing_code:-}" ]]; fi',
        '  [[ "$pairing_code" =~ ^qap_[A-Za-z0-9_-]{43}$ ]] || { echo "Enter the pairing code from QA Workbench." >&2; exit 1; }',
        '  ' + install + ' "$pairing_code"',
        'fi',
      ].join('\n');

  const next = [
    'if [[ -n "$instance" ]]; then',
    '  args=(--instance "$instance" connect --workbench "' +
      origin +
      '" --confirm-workbench "' +
      origin +
      '" --workspace "$PWD" --pairing-code-stdin)',
    '  if [[ -n "$agent" ]]; then args+=(--agent "$agent"); fi',
    '  if [[ -n "$profile" ]]; then args+=(--profile "$profile"); fi',
    '  exec "$entry" "${args[@]}"' + (local ? '' : ' <<< "$pairing_code"'),
    'fi',
  ].join('\n');

  const setup = await nodeSetup(local ? nodePath : undefined);
  return (await read('./install.sh'))
    .replace('# __OPTIONS__', () => options.trimEnd())
    .replace('# __PREPARE_RUNTIME__', () => prepare)
    .replace('# __LAUNCHER__', () => launcher.trimEnd())
    .replace('# __NEXT_STEPS__', () => next)
    .replace('# __NODE_SETUP__', () => setup);
}
