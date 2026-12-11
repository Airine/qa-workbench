import {useEffect, useState} from 'react';
import {Check, Copy, KeyRound, LoaderCircle, Monitor, Plus, RefreshCw, Terminal} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Card} from '@/components/ui/card';
import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {api, displayTime, type RegisteredRunner} from '@/lib/api';
import {isLocalWorkbench, runnerConnectCommand} from '@/lib/connect-command';
import {Field, FieldSelect} from './FieldPrimitives';
import './runner-registry.css';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.');

const agentChoices = [
  {id: 'auto', label: 'Auto-detect installed local Agent CLI'},
  {id: 'claude', label: 'Claude Code (claude)'},
  {id: 'codex', label: 'Codex CLI (codex)'},
  {id: 'pi', label: 'Pi Agent (pi)'},
  {id: 'opencode', label: 'OpenCode (opencode)'},
  {id: 'gemini', label: 'Gemini CLI (gemini)'},
  {id: 'external', label: 'External Agent · Skill mode (Antigravity / Cursor / Interactive)'},
];

export function useRunnerList(enabled = true) {
  const [runners, setRunners] = useState<RegisteredRunner[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let ticket = 0;
    async function read() {
      const current = ++ticket;
      try {
        const response = await api<{runners: RegisteredRunner[]}>('/api/runners');
        if (ticket === current) {
          setRunners(response.runners);
          setError('');
        }
      } catch (reason) {
        if (ticket === current) setError(errorMessage(reason));
      }
    }
    void read();
    const refresh = () => {
      if (!document.hidden) void read();
    };
    const timer = window.setInterval(refresh, 15000);
    window.addEventListener('focus', refresh);
    return () => {
      ticket++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [revision, enabled]);
  return {runners, error, refresh: () => setRevision(value => value + 1)};
}

export function PairRunner({close}: {close: () => void}) {
  const loopback = isLocalWorkbench(location.origin);
  const [name, setName] = useState('My BYOA runner');
  const [agent, setAgent] = useState('auto');
  const [pending, setPending] = useState(false);
  const [pairing, setPairing] = useState<{value: string; expiresAt: string; profile?: string; agent: string}>();
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [instance] = useState(() => 'byoa-' + crypto.randomUUID().slice(0, 8));
  const {runners} = useRunnerList(loopback);
  const profiles = new Map<string, string>();
  for (const runner of runners || []) {
    if (runner.profileId) profiles.set(runner.profileId, runner.profileName || runner.profileId);
  }
  const [enteredProfile, setEnteredProfile] = useState<string | null>(null);
  const profile = enteredProfile ?? (profiles.size === 1 ? Array.from(profiles.keys())[0] : '');

  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => {
      setPairing(undefined);
      setCopied(false);
      setError('This connection command expired. Generate a fresh one.');
    }, Math.max(0, Date.parse(pairing.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);

  async function generate() {
    if (pending || !name.trim()) return;
    setError('');
    setPending(true);
    try {
      const {code, expiresAt} = await api<{code: string; expiresAt: string}>('/api/runners/pair', {
        name: name.trim(),
      });
      const selected = profile.trim();
      setPairing({
        value: runnerConnectCommand(location.origin, code, instance, selected, agent),
        expiresAt,
        agent,
        ...(selected && {profile: profiles.get(selected) || selected}),
      });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending(false);
    }
  }

  async function copy() {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.value);
      setCopied(true);
      setError('');
    } catch {
      setError('Select the entire command and copy it manually.');
    }
  }

  return (
    <Dialog open onOpenChange={open => !open && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect BYOA runner</DialogTitle>
          <DialogDescription>
            {pairing
              ? loopback
                ? 'Paste this command into a terminal in your workspace directory on this machine.'
                : 'Paste this command into a terminal on the machine with Ego Lite and your AI Agent.'
              : 'Pair any local Agent CLI (Claude Code, Codex, Pi, OpenCode, Gemini, or custom) or an External Agent via qa-runner skill.'}
          </DialogDescription>
        </DialogHeader>
        {pairing ? (
          <>
            <div className="runner-code runner-command">
              <code aria-label="Connection command">{pairing.value}</code>
              <Button size="sm" onClick={copy}>
                {copied ? <Check /> : <Copy />}
                {copied ? 'Copied' : 'Copy command'}
              </Button>
            </div>
            <p className="runner-hint">
              Expires <time dateTime={pairing.expiresAt}>{displayTime(pairing.expiresAt)}</time>.
            </p>
            <div className="runner-setup">
              <p>
                {pairing.profile
                  ? `Selected Ego Lite profile · ${pairing.profile}. `
                  : 'Choose your Ego Lite profile when prompted in the terminal. '}
                {pairing.agent === 'external'
                  ? 'After pairing, tell any AI Agent (Antigravity, Cursor, Claude, Pi) to run "~/.local/bin/qa-runner --instance ' +
                    instance +
                    ' skill".'
                  : 'Keep the terminal open (or run `qa-runner service install`) while executing drafts and trials.'}
              </p>
            </div>
            {error && (
              <p className="runner-error" role="alert">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="runner-dialog-form"
            onSubmit={event => {
              event.preventDefault();
              void generate();
            }}
          >
            <Field label="Runner name">
              <Input
                autoFocus
                required
                maxLength={64}
                value={name}
                onChange={event => setName(event.target.value)}
                placeholder="e.g. Studio MacBook BYOA"
                autoComplete="off"
              />
            </Field>
            <Field label="BYOA Agent">
              <FieldSelect value={agent} onChange={e => setAgent(e.target.value)}>
                {agentChoices.map(item => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </FieldSelect>
            </Field>
            <Field label="Ego Lite profile (optional)">
              <Input
                value={profile}
                list="local-ego-profiles"
                maxLength={160}
                onChange={event => setEnteredProfile(event.target.value)}
                placeholder="Choose in terminal"
                autoComplete="off"
              />
              <datalist id="local-ego-profiles">
                {Array.from(profiles, ([id, pName]) => (
                  <option key={id} value={id}>
                    {pName}
                  </option>
                ))}
              </datalist>
            </Field>
            {error && (
              <p className="runner-error" role="alert">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button type="submit" disabled={pending || !name.trim()}>
                {pending ? <LoaderCircle className="animate-spin" /> : <KeyRound />}
                Create connection command
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RevokeRunner({
  runner,
  close,
  onRevoked,
}: {
  runner: RegisteredRunner;
  close: () => void;
  onRevoked: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function revoke() {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await api('/api/runners/' + encodeURIComponent(runner.id) + '/revoke', {});
      onRevoked();
    } catch (reason) {
      setError(errorMessage(reason));
      setPending(false);
    }
  }
  return (
    <Dialog open onOpenChange={open => !open && !pending && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Revoke {runner.name}?</DialogTitle>
          <DialogDescription>
            This disconnects the machine, cancels its queued trials, and ends any active trial on it. Pair it again to restore access.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p className="runner-error" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" autoFocus disabled={pending} onClick={close}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={pending} onClick={revoke}>
            Revoke runner
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RunnerDeviceDetails({runner, targetId}: {runner: RegisteredRunner; targetId?: string}) {
  const agentStatus =
    runner.agent?.status === 'ready'
      ? 'Ready'
      : runner.agent?.status === 'external'
        ? 'Skill mode'
        : runner.agent?.status === 'signed_out'
          ? 'Sign-in required'
          : 'Unavailable';
  const agentDisplay = runner.agent?.label ? `${runner.agent.label} · ${agentStatus}` : 'Unreported';
  const targetSession = targetId && runner.targetLogins?.[targetId];
  return (
    <dl className="byoa-device-facts">
      <div>
        <dt>Agent</dt>
        <dd>{agentDisplay}</dd>
      </div>
      <div>
        <dt>Ego Lite profile</dt>
        <dd>{runner.profileName || runner.profileId || (runner.browser === 'unavailable' ? 'Unavailable' : 'Unknown')}</dd>
      </div>
      <div>
        <dt>Capabilities</dt>
        <dd>
          {[
            runner.capabilities?.generate && 'Draft',
            runner.capabilities?.execute && 'Browser Trial',
          ]
            .filter(Boolean)
            .join(' + ') || 'None'}
        </dd>
      </div>
      <div>
        <dt>Workspace</dt>
        <dd>{runner.workspace || 'Unknown'}</dd>
      </div>
      {targetSession && (
        <div>
          <dt>Target session</dt>
          <dd>{targetSession === 'signed_in' ? 'Signed in' : targetSession === 'signed_out' ? 'Will prompt login' : 'Unknown'}</dd>
        </div>
      )}
    </dl>
  );
}

export function RunnerRegistry({canRevoke}: {canRevoke: boolean}) {
  const {runners, error, refresh} = useRunnerList();
  const [pair, setPair] = useState(false);
  const [revoke, setRevoke] = useState<RegisteredRunner>();

  return (
    <div className="qr-workspace">
      <header className="qr-page-head">
        <div>
          <h1>BYOA Runners</h1>
          <p>
            Connect any local Agent CLI (Claude Code, Codex, Pi, OpenCode, Gemini, custom) or External Skill Agent with Ego Lite browser.
          </p>
        </div>
        <div className="runner-pair-actions">
          <Button onClick={() => setPair(true)}>
            <Plus />
            Connect BYOA runner
          </Button>
        </div>
      </header>
      {error && (
        <div className="fetch-error" role="alert">
          {error}
          <Button variant="outline" size="sm" onClick={refresh}>
            Retry
          </Button>
        </div>
      )}
      {runners ? (
        <Card className="qr-panel qr-history">
          {runners.length ? (
            <div className="runner-table-scroll">
              <table className="qr-table runner-table">
                <thead>
                  <tr>
                    <th scope="col">Machine & BYOA Agent</th>
                    <th scope="col">Status</th>
                    <th scope="col">Last check-in</th>
                    <th scope="col">
                      <span className="sr-only">Access</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {runners.map(runner => (
                    <tr key={runner.id}>
                      <td>
                        <span className="qr-run-name">
                          <strong>{runner.name}</strong>
                          <small title={runner.id}>
                            <code>{runner.id.slice(0, 8)}</code>
                            {runner.agent?.id === 'external' && (
                              <>
                                {' · '}
                                <Terminal size={12} style={{display: 'inline', verticalAlign: 'middle'}} /> qa-runner skill
                              </>
                            )}
                          </small>
                        </span>
                        <RunnerDeviceDetails runner={runner} />
                      </td>
                      <td>
                        <span className={'runner-status' + (runner.online ? ' is-online' : '')}>
                          {runner.online ? 'Online' : 'Offline'}
                        </span>
                      </td>
                      <td>
                        {runner.lastSeen ? (
                          <time dateTime={runner.lastSeen}>{displayTime(runner.lastSeen)}</time>
                        ) : (
                          'Awaiting first check-in'
                        )}
                      </td>
                      <td>
                        {canRevoke && (
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={'Revoke ' + runner.name}
                            onClick={() => setRevoke(runner)}
                          >
                            Revoke
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="qr-empty">
              <Monitor />
              <h2>No connected BYOA runners</h2>
              <p>Connect a device with Ego Lite and your preferred AI Agent to draft and execute scenarios.</p>
            </div>
          )}
          <footer className="runner-list-footer">
            <span>
              {runners.length} registered {runners.length === 1 ? 'runner' : 'runners'}
            </span>
            <Button variant="ghost" size="sm" onClick={refresh}>
              <RefreshCw />
              Refresh
            </Button>
          </footer>
        </Card>
      ) : (
        !error && (
          <p className="app-loading" role="status">
            <LoaderCircle className="spin" />
            Loading runners…
          </p>
        )
      )}
      {pair && (
        <PairRunner
          close={() => {
            setPair(false);
            refresh();
          }}
        />
      )}
      {revoke && (
        <RevokeRunner
          runner={revoke}
          close={() => setRevoke(undefined)}
          onRevoked={() => {
            setRevoke(undefined);
            refresh();
          }}
        />
      )}
    </div>
  );
}
