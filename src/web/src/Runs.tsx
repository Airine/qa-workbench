import {useEffect, useRef, useState} from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronRight,
  Circle,
  CircleAlert,
  Clock3,
  Expand,
  Fingerprint,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  ImageIcon,
  Layers3,
  ListChecks,
  LoaderCircle,
  MessageSquareText,
  Play,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Timer,
  UserRound,
  X,
} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Card} from '@/components/ui/card';
import {Input} from '@/components/ui/input';
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from '@/components/ui/select';
import {Textarea} from '@/components/ui/textarea';
import {
  activeRun,
  api,
  type GithubRef,
  type QaConfig,
  type RunEvent,
  type RunSummary,
  type ScenarioSummary,
  type TargetConfig,
} from '@/lib/api';
import StatusBadge from './StatusBadge';
import './runs.css';

const results: Record<string, string> = {
  passed: 'Passed',
  failed: 'Failed',
  needs_review: 'Needs review',
  queued: 'Queued',
  running: 'Running',
  waiting_for_human: 'Waiting for human',
  cancelled: 'Cancelled',
  infrastructure_error: 'Runner error',
};

type HistoryProps = {
  scenarioId?: string;
  status?: string;
  runs: RunSummary[];
  library: ScenarioSummary[];
};
type Notify = (message: string, error?: boolean) => void;
type DetailProps = {id: string; config: QaConfig; notify: Notify; onChange: () => void};
type PlannedStep = {id: string; title: string; action: string; captureScreenshot?: boolean};
type Observation = {label: string; passed: boolean; expected?: unknown; actual?: unknown; target?: string};
type CaptureSide = 'before' | 'after';
type EvidenceAudit = {
  expected: number;
  available: number;
  storedFiles: string[];
  missing: {stepId: string; side: CaptureSide; reason: string}[];
};
type RecordedStep = PlannedStep & {
  status: string;
  before?: string;
  after?: string;
  location?: string;
  actionTarget?: string;
  screenshotErrors?: Partial<Record<CaptureSide, string>>;
  started?: string;
  finished?: string;
  error?: string;
  checks: Observation[];
};
type RecordedRun = {
  id: string;
  scenario_id: string;
  targetId: string;
  overrideBaseUrl?: string | null;
  targetConfig?: TargetConfig;
  version: number;
  status: string;
  created: string;
  started?: string;
  build?: string | null;
  runnerId?: string | null;
  runnerName?: string | null;
  finished?: string;
  requested_by: string;
  app_build?: string;
  steps: RecordedStep[];
  events?: RunEvent[];
  activeHandoffId?: string | null;
  assignedProfileId?: string | null;
  evidenceAudit?: EvidenceAudit;
  github?: GithubRef | null;
  checkRunId?: number | null;
  revision: {
    definition: {
      title: string;
      description: string;
      contract?: {allowWriteActions?: boolean; objective?: string};
      steps: PlannedStep[];
    };
  };
  result?: {reason?: string; evidenceComplete?: boolean; script?: string};
  decision?: {verdict: string; actor: string; note: string; at: string};
};

const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const formatDate = (date: string) => dateFormat.format(new Date(date));
const shortBuild = (build?: string | null) =>
  build ? build.replace(/^(?:local|sha256):/, '').slice(0, 8) : '—';
const errorText = (error: unknown) => (error instanceof Error ? error.message : 'Unable to load this run.');
const evidenceUrl = (id: string, file: string) => `/api/runs/${id}/evidence/${encodeURIComponent(file)}`;

function elapsed(start?: string | null, finish?: string | null) {
  if (!start || !finish) return '—';
  const ms = Math.max(0, new Date(finish).getTime() - new Date(start).getTime());
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  return seconds < 60 ? `${seconds.toFixed(1)} s` : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

export function RunHistory({scenarioId, status, runs, library}: HistoryProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  useEffect(() => {
    setQuery('');
    setFilter('all');
  }, [scenarioId, status]);

  const review = status === 'needs_review';
  const scenario = library.find(item => item.id === scenarioId);
  const filtered = query.trim() !== '' || filter !== 'all';
  const search = query.trim().toLowerCase();
  const visible = runs.filter(
    run =>
      (filter === 'all' || run.status === filter) &&
      [
        run.title,
        run.id,
        run.app_build,
        run.targetId,
        run.runnerName,
        run.github?.repo,
        run.github?.sha,
      ].some(value => value?.toLowerCase().includes(search)),
  );

  return (
    <div className="qr-workspace">
      <header className="qr-page-head">
        <div>
          <h1>{review ? 'Review queue' : 'Run history'}</h1>
          <p>
            {review
              ? 'Inspect checkpoint evidence and approve or reject pending runs (decisions sync automatically to GitHub Checks).'
              : scenario
                ? `Execution history for ${scenario.title}.`
                : 'Inspect BYOA executions, Ego Lite checkpoint screenshots, and acceptance results.'}
          </p>
        </div>
        {scenario && (
          <Button variant="outline" asChild>
            <a href={`#/scenarios/${scenario.id}`}>
              <Layers3 />
              Open scenario
            </a>
          </Button>
        )}
      </header>
      <Card className="qr-panel qr-history">
        <div className="qr-list-tools">
          <label className="qr-search">
            <Search aria-hidden="true" />
            <Input
              aria-label="Search runs"
              placeholder="Search by scenario, target, runner, PR/commit, or run ID…"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </label>
          {!review && (
            <Select value={filter} onValueChange={setFilter}>
              <SelectTrigger aria-label="Filter runs by result">
                <SlidersHorizontal />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All results</SelectItem>
                {Object.entries(results).map(([value, name]) => (
                  <SelectItem key={value} value={value}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        {visible.length > 0 ? (
          <>
            <table className="qr-table">
              <thead>
                <tr>
                  <th scope="col">Scenario</th>
                  <th scope="col">Result</th>
                  <th className="qr-col-build" scope="col">
                    Build / GitHub
                  </th>
                  <th className="qr-col-time" scope="col">
                    Requested
                  </th>
                  <th scope="col">
                    <span className="sr-only">Replay</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map(run => (
                  <tr key={run.id}>
                    <td>
                      <a className="qr-run-link" href={`#/run/${run.id}`}>
                        <span className="qr-entry-icon">
                          <Play size={15} />
                        </span>
                        <span className="qr-run-name">
                          <strong>{run.title}</strong>
                          <small>
                            v{run.version}
                            <i />
                            {run.targetId}
                            {run.runnerName && (
                              <>
                                <i />
                                {run.runnerName}
                              </>
                            )}
                            <i />
                            <code>{run.id.slice(0, 8)}</code>
                          </small>
                        </span>
                      </a>
                    </td>
                    <td>
                      <StatusBadge status={run.status} />
                    </td>
                    <td className="qr-col-build">
                      {run.github ? (
                        <span className="qr-build" title={`${run.github.owner}/${run.github.repo}@${run.github.sha}`}>
                          <GitPullRequest size={14} />
                          {run.github.prNumber ? `#${run.github.prNumber}` : run.github.sha.slice(0, 7)}
                        </span>
                      ) : (
                        <span className="qr-build" title={run.app_build || undefined}>
                          {run.app_build?.startsWith('sha256:') ? (
                            <Fingerprint size={14} />
                          ) : (
                            <GitCommitHorizontal size={14} />
                          )}
                          {shortBuild(run.app_build)}
                        </span>
                      )}
                    </td>
                    <td className="qr-col-time">
                      <time dateTime={run.created}>{formatDate(run.created)}</time>
                    </td>
                    <td className="qr-row-arrow">
                      <a
                        aria-label={`Open replay for ${run.title}, run ${run.id.slice(0, 8)}`}
                        href={`#/run/${run.id}`}
                      >
                        <ChevronRight size={16} />
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <footer className="qr-list-count">
              {visible.length} {visible.length === 1 ? 'run' : 'runs'}
            </footer>
          </>
        ) : (
          <div className="qr-empty">
            <span className="qr-empty-icon">{review && !filtered ? <CheckCheck /> : <History />}</span>
            <h2>{filtered ? 'No matching runs' : review ? 'Review queue is clear' : 'No runs yet'}</h2>
            <p>
              {filtered
                ? 'Adjust your search or filters to see more runs.'
                : review
                  ? 'Runs requiring human approval will appear here.'
                  : 'Start a trial from a scenario to record the first run.'}
            </p>
            {filtered ? (
              <Button
                variant="outline"
                onClick={() => {
                  setFilter('all');
                  setQuery('');
                }}
              >
                Clear filters
              </Button>
            ) : (
              <Button variant="outline" asChild>
                <a href={review ? '#/runs' : `#/scenarios${scenarioId ? '/' + scenarioId : ''}`}>
                  {review ? 'View run history' : scenarioId ? 'Open scenario' : 'Browse scenarios'}
                  <ArrowRight />
                </a>
              </Button>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}

function EvidenceImage({url, side, title}: {url: string; side: string; title: string}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div className="qr-no-image">
        <ImageIcon />
        <strong>Screenshot unavailable</strong>
        <Button size="sm" variant="outline" onClick={() => setFailed(false)}>
          Retry image
        </Button>
      </div>
    );
  }
  return (
    <a
      className="qr-screenshot"
      href={url}
      target="_blank"
      rel="noreferrer"
      aria-label={`Open ${side} screenshot of ${title} in a new tab`}
    >
      <img src={url} alt={`${side} · ${title}`} onError={() => setFailed(true)} />
      <span className="qr-enlarge">
        <Expand size={15} />
        Full size
      </span>
    </a>
  );
}

function screenshotCounts(run: RecordedRun) {
  const requiredSteps = run.revision.definition.steps.filter(s => s.captureScreenshot !== false);
  return (
    run.evidenceAudit || {
      expected: requiredSteps.length,
      available: requiredSteps.filter(planned => run.steps.some(step => step.id === planned.id && step.after)).length,
    }
  );
}

function StepScreenshots({run, planned, step}: {run: RecordedRun; planned: PlannedStep; step?: RecordedStep}) {
  if (planned.captureScreenshot === false) {
    return <p className="qr-capture-note">Screenshot capture disabled for this milestone.</p>;
  }
  const missingReason = run.evidenceAudit?.missing.find(
    item => item.stepId === planned.id && item.side === 'after',
  )?.reason;
  const pending = activeRun(run.status) && (!step || step.status === 'running');
  return (
    <section className="qr-dev-captures" aria-label="Checkpoint screenshots">
      <div className="qr-subhead">
        <ImageIcon size={16} />
        <h3>Checkpoint screenshots</h3>
      </div>
      {(['after', 'before'] as const).map(
        side =>
          step?.[side] && (
            <figure key={side}>
              <figcaption>
                {side === 'after' ? 'After' : 'Before'} · {planned.title}
              </figcaption>
              <EvidenceImage
                key={step[side]}
                url={evidenceUrl(run.id, step[side]!)}
                side={side}
                title={planned.title}
              />
            </figure>
          ),
      )}
      {(!step?.after || missingReason) && (
        <p className="qr-capture-note">
          {pending && !step?.after
            ? 'Waiting for this checkpoint’s screenshot.'
            : missingReason ||
              step?.screenshotErrors?.after ||
              (step
                ? 'This run has no saved screenshot for this checkpoint.'
                : 'This milestone did not execute.')}
        </p>
      )}
    </section>
  );
}

function ScreenshotNotice({run}: {run: RecordedRun}) {
  const {available, expected} = screenshotCounts(run);
  const missing = !activeRun(run.status) && expected > available;
  if (!missing) return null;
  return (
    <section className="qr-capture-notice" aria-label="Missing screenshot evidence">
      <ImageIcon size={18} />
      <div>
        <h3>
          {available
            ? `Screenshot evidence · ${available} of ${expected} checkpoints`
            : 'Checkpoint screenshots missing'}
        </h3>
        <p>
          Select a milestone below to inspect its recorded assertions or see why a checkpoint screenshot was omitted.
        </p>
        <div className="qr-capture-actions">
          <a href={`#/scenarios/${run.scenario_id}/${run.version}`}>
            Run this scenario again
            <ArrowRight size={13} />
          </a>
          <a href={`#/runs/${run.scenario_id}`}>
            Scenario run history
            <ArrowRight size={13} />
          </a>
        </div>
      </div>
    </section>
  );
}

function Replay({
  run,
  selected,
  select,
}: {
  run: RecordedRun;
  selected: string;
  select: (id: string) => void;
}) {
  const definition = run.revision.definition;
  const index = definition.steps.findIndex(step => step.id === selected);
  const planned = definition.steps[index];
  const byId = new Map(run.steps.map(step => [step.id, step]));
  const step = byId.get(selected);
  const completed = run.steps.filter(item => item.status !== 'running').length;
  const pending = activeRun(run.status);

  return (
    <div className="qr-replay-grid">
      <aside className="qr-step-rail" aria-label="Milestone timeline">
        <div className="qr-rail-head">
          <ListChecks size={16} />
          <h2>Milestones</h2>
          <span>
            {completed}/{definition.steps.length}
          </span>
        </div>
        <div className="qr-step-picker">
          <Select value={selected} onValueChange={select}>
            <SelectTrigger aria-label="Select milestone">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {definition.steps.map((item, i) => (
                <SelectItem key={item.id} value={item.id}>
                  {i + 1}. {item.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <ol className="qr-step-list">
          {definition.steps.map((item, i) => {
            const st = byId.get(item.id)?.status || (pending ? 'pending' : 'skipped');
            const Mark = st === 'passed' ? Check : st === 'failed' ? X : st === 'running' ? LoaderCircle : Circle;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className="qr-step"
                  aria-current={selected === item.id ? 'step' : undefined}
                  onClick={() => select(item.id)}
                >
                  <span className="qr-step-mark" data-step-state={st}>
                    <Mark size={12} />
                  </span>
                  <span>
                    <small>
                      Milestone {String(i + 1).padStart(2, '0')}
                      <span className="sr-only"> · {st}</span>
                    </small>
                    <strong>{item.title}</strong>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </aside>
      <section className="qr-evidence" aria-label="Milestone evidence" tabIndex={-1} id="qa-step-evidence">
        <div className="qr-replay-heading">
          <div>
            <span className="qr-kicker">
              Milestone {index + 1} of {definition.steps.length}
            </span>
            <h2>{planned?.title || 'Awaiting first milestone'}</h2>
          </div>
          <div className="qr-pagination">
            <Button
              size="icon-sm"
              variant="outline"
              aria-label="Previous milestone"
              disabled={index < 1}
              onClick={() => select(definition.steps[index - 1].id)}
            >
              <ArrowLeft />
            </Button>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label="Next milestone"
              disabled={index < 0 || index >= definition.steps.length - 1}
              onClick={() => select(definition.steps[index + 1].id)}
            >
              <ArrowRight />
            </Button>
          </div>
        </div>

        {step?.actionTarget && (
          <details className="qr-action-details">
            <summary>Milestone details</summary>
            <dl>
              <div>
                <dt>Mode</dt>
                <dd>{step.action}</dd>
              </div>
              <div>
                <dt>Goal / Path</dt>
                <dd>
                  <code>{step.actionTarget}</code>
                </dd>
              </div>
              {step.location && (
                <div>
                  <dt>Observed URL</dt>
                  <dd>
                    <code>{step.location}</code>
                  </dd>
                </div>
              )}
              {step.finished && (
                <div>
                  <dt>Duration</dt>
                  <dd>{elapsed(step.started, step.finished)}</dd>
                </div>
              )}
            </dl>
          </details>
        )}

        {step?.error && (
          <div className="qr-inline-error" role="alert">
            <CircleAlert size={16} />
            {step.error}
          </div>
        )}

        {step && (
          <div className="qr-observations">
            <div className="qr-subhead">
              <h3>Assertions</h3>
              <span>{step.checks.length}</span>
            </div>
            {step.checks.length ? (
              step.checks.map((check, i) => (
                <div className="qr-observation" key={i}>
                  <div className="qr-check-head">
                    <span
                      className="qr-step-mark"
                      data-step-state={check.passed ? 'passed' : 'failed'}
                      aria-label={check.passed ? 'Passed' : 'Failed'}
                    >
                      {check.passed ? <Check size={13} /> : <X size={13} />}
                    </span>
                    <strong>{check.label}</strong>
                  </div>
                  <dl className="qr-comparison">
                    {([
                      ['Expected', check.expected],
                      ['Observed', check.actual],
                    ] as const).map(([name, value]) => (
                      <div key={name}>
                        <dt>{name}</dt>
                        <dd>
                          <code>{typeof value === 'string' ? value : JSON.stringify(value) ?? '—'}</code>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))
            ) : (
              <p className="qr-muted">
                {step.status === 'running'
                  ? 'Waiting for checkpoint verification…'
                  : 'No assertions recorded for this milestone.'}
              </p>
            )}
          </div>
        )}

        {planned && <StepScreenshots run={run} planned={planned} step={step} />}
      </section>
    </div>
  );
}

function Acceptance({
  run,
  config,
  decide,
  busy,
}: {
  run: RecordedRun;
  config: QaConfig;
  decide: (verdict: string, note: string) => void;
  busy: boolean;
}) {
  const [note, setNote] = useState('');
  const result = run.result;
  if (!result) return null;
  const humanReview = run.status === 'needs_review' && config.actor.role === 'reviewer';
  const captures = screenshotCounts(run);
  const complete = Boolean(result.evidenceComplete && captures.available === captures.expected);

  return (
    <section className="qr-review qr-panel" id="qa-acceptance" tabIndex={-1} aria-label="Acceptance review">
      <div className="qr-review-heading">
        <span className="qr-review-icon">
          <ShieldCheck size={19} />
        </span>
        <h2>Acceptance review</h2>
      </div>
      {run.revision.definition.description && (
        <div className="qr-intent">
          <h3>Scenario intent</h3>
          <p>{run.revision.definition.description}</p>
        </div>
      )}
      <dl className="qr-verdicts">
        <div>
          <dt>Contract checks</dt>
          <dd>{result.script ? <StatusBadge status={result.script} /> : 'No result'}</dd>
        </div>
        <div>
          <dt>Checkpoint screenshots</dt>
          <dd>
            {captures.available} of {captures.expected}
          </dd>
        </div>
        <div>
          <dt>Evidence</dt>
          <dd>{complete ? 'Complete' : 'Incomplete'}</dd>
        </div>
      </dl>
      {run.decision && (
        <div className="qr-decision">
          <div>
            <MessageSquareText size={16} />
            <strong>{run.decision.actor}</strong>
            <StatusBadge status={run.decision.verdict} />
          </div>
          <p>{run.decision.note}</p>
          <small>{formatDate(run.decision.at)}</small>
        </div>
      )}
      {humanReview && (
        <form className="qr-review-form" onSubmit={e => e.preventDefault()}>
          <label htmlFor="qa-review-note">Review note</label>
          <Textarea
            id="qa-review-note"
            value={note}
            maxLength={1600}
            onChange={e => setNote(e.target.value)}
            placeholder="Which evidence supports your decision? (Synced to GitHub Check Run if bound)"
          />
          {!complete && <p className="qr-muted">A passing decision requires complete checkpoint screenshots.</p>}
          <div>
            <Button
              type="button"
              disabled={!note.trim() || !complete || busy}
              onClick={() => decide('passed', note)}
            >
              <Check />
              Confirm pass
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!note.trim() || busy}
              onClick={() => decide('failed', note)}
            >
              <X />
              Reject run
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

export function RunDetail(props: DetailProps) {
  return <LoadedRun key={props.id} {...props} />;
}

function LoadedRun({id, config, onChange, notify}: DetailProps) {
  const [run, setRun] = useState<RecordedRun | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const lastStatus = useRef('');
  const change = useRef(onChange);
  change.current = onChange;
  const generation = useRef(0);
  const mounted = useRef(false);

  useEffect(() => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    mounted.current = true;
    async function load() {
      clearTimeout(timer);
      const request = ++generation.current;
      try {
        const next: RecordedRun = await api(`/api/runs/${id}`);
        if (done || request !== generation.current) return;
        setRun(next);
        setLoadError('');
        if (lastStatus.current && lastStatus.current !== next.status) change.current();
        lastStatus.current = next.status;
        if (activeRun(next.status)) timer = setTimeout(load, 1300);
      } catch (error) {
        if (done || request !== generation.current) return;
        setLoadError(errorText(error));
        if (activeRun(lastStatus.current)) timer = setTimeout(load, 3500);
      }
    }
    void load();
    window.addEventListener('focus', load);
    return () => {
      done = true;
      mounted.current = false;
      clearTimeout(timer);
      window.removeEventListener('focus', load);
    };
  }, [id, retry]);

  async function act(path: string, payload: object) {
    if (busy) return;
    setBusy(true);
    try {
      const next: RecordedRun = await api(`/api/runs/${id}/${path}`, payload);
      if (!mounted.current) return;
      generation.current++;
      lastStatus.current = next.status;
      setRun(next);
      setLoadError('');
      onChange();
      if (activeRun(next.status)) setRetry(n => n + 1);
      notify(
        path === 'cancel'
          ? 'Run cancelled.'
          : path === 'resume'
            ? 'Control returned to the BYOA runner.'
            : 'Review decision saved.',
      );
    } catch (error) {
      if (mounted.current) {
        notify(errorText(error), true);
        setRetry(n => n + 1);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  if (!run) {
    return (
      <Card className="qr-panel qr-empty" role={loadError ? 'alert' : 'status'}>
        {loadError ? (
          <>
            <CircleAlert />
            <h1>Unable to open run</h1>
            <p>{loadError}</p>
            <Button variant="outline" onClick={() => setRetry(n => n + 1)}>
              Try again
            </Button>
          </>
        ) : (
          <>
            <LoaderCircle className="animate-spin" />
            <p>Loading run…</p>
          </>
        )}
      </Card>
    );
  }

  const {definition} = run.revision;
  const handoff = run.activeHandoffId
    ? run.events?.find(event => event.handoffId === run.activeHandoffId)
    : undefined;
  const observedBuild = run.build || run.app_build;
  const current =
    selected ||
    run.steps.find(step => step.status === 'failed')?.id ||
    run.steps.at(-1)?.id ||
    definition.steps[0]?.id ||
    '';

  return (
    <div className="qr-workspace">
      <header className="qr-page-head">
        <div>
          <h1>{definition.title}</h1>
          <div className="qr-metadata">
            <span>
              <Layers3 />
              Scenario v{run.version}
            </span>
            <i />
            <span>
              <Clock3 />
              {formatDate(run.started || run.created)}
            </span>
            <i />
            <span>
              <UserRound />
              {run.requested_by}
            </span>
            {run.github && (
              <>
                <i />
                <a
                  href={
                    run.github.prNumber
                      ? `https://github.com/${run.github.owner}/${run.github.repo}/pull/${run.github.prNumber}`
                      : `https://github.com/${run.github.owner}/${run.github.repo}/commit/${run.github.sha}`
                  }
                  target="_blank"
                  rel="noreferrer"
                >
                  <GitPullRequest size={14} />
                  {run.github.owner}/{run.github.repo}{' '}
                  {run.github.prNumber ? `#${run.github.prNumber}` : `@${run.github.sha.slice(0, 7)}`}
                </a>
              </>
            )}
          </div>
        </div>
        <Button variant="outline" asChild>
          <a href={`#/scenarios/${run.scenario_id}/${run.version}`}>
            <Layers3 />
            Open scenario
          </a>
        </Button>
      </header>

      {loadError && (
        <div className="qr-inline-error" role="alert">
          <CircleAlert />
          {loadError}
          <Button size="sm" variant="outline" onClick={() => setRetry(n => n + 1)}>
            Refresh
          </Button>
        </div>
      )}

      <article className="qr-panel qr-run-panel">
        <div className="section-heading qr-run-bar">
          <div className="qr-bar-title">
            <span className="qr-entry-icon">
              <Play size={15} />
            </span>
            <h2>Run replay</h2>
            <StatusBadge status={run.status} />
          </div>
          <div className="qr-bar-actions">
            {activeRun(run.status) && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void act('cancel', {})}>
                Cancel run
              </Button>
            )}
            {run.status === 'needs_review' && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => document.querySelector<HTMLElement>('#qa-acceptance')?.focus()}
              >
                <ShieldCheck />
                View review
              </Button>
            )}
          </div>
        </div>

        {run.result?.reason && <p className="qr-run-reason">{run.result.reason}</p>}

        {run.status === 'waiting_for_human' && (
          <section className="qr-handoff" aria-labelledby="qa-handoff-title">
            <div>
              <h3 id="qa-handoff-title">Your turn in Ego Lite</h3>
              <p>
                {handoff?.message ||
                  'Complete sign-in in this run’s Ego Lite TaskSpace, then return control to your BYOA runner.'}
              </p>
            </div>
            <Button
              disabled={busy || !run.activeHandoffId}
              onClick={() => void act('resume', {handoffId: run.activeHandoffId})}
            >
              Return control to runner
              <ArrowRight />
            </Button>
          </section>
        )}

        <dl className="qr-target-details">
          <div>
            <dt>Target</dt>
            <dd>
              {run.targetConfig?.name || run.targetId} ·{' '}
              <code>{run.overrideBaseUrl || run.targetConfig?.baseUrl || ''}</code>
            </dd>
          </div>
          <div>
            <dt>BYOA runner</dt>
            <dd title={run.runnerId || undefined}>{run.runnerName || run.runnerId || 'Awaiting runner claim'}</dd>
          </div>
          {run.assignedProfileId && (
            <div>
              <dt>Ego Lite profile</dt>
              <dd>{run.assignedProfileId}</dd>
            </div>
          )}
          <div>
            <dt>Policy</dt>
            <dd>{definition.contract?.allowWriteActions ? 'Write & media uploads allowed' : 'Read-only'}</dd>
          </div>
          <div>
            <dt>Observed build</dt>
            <dd>{observedBuild || 'Unreported'}</dd>
          </div>
        </dl>

        <ScreenshotNotice run={run} />
        <Replay run={run} selected={current} select={select} />

        <section className="qr-dev-events" aria-label="Run activity">
          <h2>Run activity</h2>
          {run.events?.length ? (
            <ol>
              {run.events.map(event => (
                <li key={event.seq}>
                  <div>
                    <strong>{event.actor}</strong>
                    <time dateTime={event.created}>{formatDate(event.created)}</time>
                  </div>
                  <p>{event.message}</p>
                </li>
              ))}
            </ol>
          ) : (
            <p className="qr-muted">Waiting for runner claim and first Ego Lite event.</p>
          )}
        </section>

        <footer className="qr-run-footer">
          <span>
            Run <code>{run.id.slice(0, 8)}</code>
          </span>
          <span>
            <Timer size={14} />
            {elapsed(run.started, run.finished)}
          </span>
        </footer>
      </article>

      <Acceptance
        run={run}
        config={config}
        busy={busy}
        decide={(verdict, note) => void act('decision', {verdict, note})}
      />
    </div>
  );
}
