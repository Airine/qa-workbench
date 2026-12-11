function shellQuote(value: string) {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('Use a single-line connection value.');
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function runnerConnectCommand(
  origin: string,
  code: string,
  instance: string,
  profile = '',
  agent = 'auto',
) {
  if (!/^qap_[A-Za-z0-9_-]{43}$/.test(code)) throw new Error('Workbench returned an invalid pairing code.');
  const installer = shellQuote(new URL('/runner/install.sh', origin).href);
  let options = '--connect ' + shellQuote(instance);
  if (agent && agent !== 'auto') options += ' --agent ' + shellQuote(agent);
  if (profile) options += ' --profile ' + shellQuote(profile);
  return (
    'setup=$(curl -fsS ' +
    installer +
    ") && printf '%s\\n' " +
    shellQuote(code) +
    ' | /bin/bash -c "$setup" -- ' +
    options
  );
}

export function isLocalWorkbench(origin: string) {
  return ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(origin).hostname);
}
