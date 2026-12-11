import {useEffect, useMemo, useState} from 'react';
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  Circle,
  CircleDashed,
  FileSearch,
  GitBranch,
  GitFork,
  Globe,
  History,
  ListChecks,
  MonitorPlay,
  Play,
  Plus,
  ScanLine,
  Search,
  SlidersHorizontal,
  Workflow,
  X,
} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  activeRun,
  api,
  displayTime,
  scenarioStatus,
  statusLabel,
  type RunSummary,
  type ScenarioSummary,
  type TargetConfig,
} from '@/lib/api';
import StatusBadge from './StatusBadge';

const tones = ['blue', 'violet', 'teal', 'orange'] as const;
function toneFor(id: string) {
  let sum = 0;
  for (let i = 0; i < id.length; i++) sum += id.charCodeAt(i);
  return tones[sum % tones.length];
}

interface TraceStep {
  id: string;
  title: string;
  status: string;
}
interface TraceDetail {
  id: string;
  runnerName?: string | null;
  steps: TraceStep[];
  revision: {definition: {steps: {id: string; title: string}[]}};
}

function LatestRun({run, example}: {run?: RunSummary; example?: ScenarioSummary}) {
  const [detail, setDetail] = useState<TraceDetail>();
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    setError(false);
    if (!run) return;
    const load = () =>
      api<TraceDetail>('/api/runs/' + run.id)
        .then(next => {
          if (active) {
            setDetail(next);
            setError(false);
          }
        })
        .catch(() => {
          if (active) setError(true);
        });
    void load();
    const timer = activeRun(run.status) ? window.setInterval(load, 2400) : undefined;
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [run?.id, run?.status]);

  const trace = run && detail?.id === run.id ? detail : undefined;
  const planned = trace?.revision.definition.steps || [];
  const complete = trace?.steps.filter(step => step.status !== 'running').length || 0;
  const lines = trace?.steps.length
    ? trace.steps.slice(-3)
    : planned.slice(0, 3).map(step => ({...step, status: 'pending'}));
  const active = run && activeRun(run.status);

  return (
    <section className="latest-banner" aria-label={run ? 'Latest run' : 'First run'}>
      <div className="banner-copy">
        <div className="banner-overline">
          <span className="banner-symbol">
            <Activity size={15} />
          </span>
          {run ? 'Latest run' : 'BYOA execution'}
        </div>
        <h2>{run?.title || 'Run your first BYOA scenario'}</h2>
        {run ? (
          <div className="banner-meta">
            <StatusBadge status={run.status} />
            <i />
            <span>{run.targetId}</span>
            <i />
            <span>Version {run.version}</span>
            <i />
            <time dateTime={run.created}>{displayTime(run.created)}</time>
          </div>
        ) : (
          <p>Connect your local Agent + Ego Lite runner, draft a business contract, and verify real authenticated workflows.</p>
        )}
        <Button asChild className="replay-button" size="sm">
          <a href={run ? '#/run/' + run.id : '#/scenarios/' + (example?.id || 'new')}>
            <Play size={13} />
            {run ? (active ? 'View live run' : 'Open replay') : example ? 'Open scenario' : 'Create a scenario'}
            <ArrowRight size={14} />
          </a>
        </Button>
      </div>
      <div className="trace-art" aria-hidden="true">
        <div className="trace-back-layer" />
        <div className="trace-front-layer">
          <div className="trace-head">
            <span>
              <ScanLine size={14} /> Checkpoint trace
            </span>
            <span className="trace-lights">
              <i />
              <i />
              <i />
            </span>
          </div>
          {run ? (
            <div className="trace-list">
              {lines.length ? (
                lines.map(step => {
                  const index = planned.findIndex(item => item.id === step.id);
                  return (
                    <div className="trace-item" key={step.id}>
                      <span className="trace-index">{String(index + 1).padStart(2, '0')}</span>
                      <span>{step.title}</span>
                      {step.status === 'passed' ? (
                        <Check size={13} />
                      ) : step.status === 'failed' ? (
                        <X size={13} />
                      ) : (
                        <CircleDashed size={12} />
                      )}
                    </div>
                  );
                })
              ) : (
                <div className="trace-wait">
                  <CircleDashed size={15} />
                  {error ? 'Trace unavailable' : active ? 'Waiting for checkpoints' : 'No checkpoints recorded'}
                </div>
              )}
            </div>
          ) : (
            <div className="trace-list">
              {[
                {Icon: Workflow, text: 'Milestone contract'},
                {Icon: MonitorPlay, text: 'BYOA Agent + Ego Lite'},
                {Icon: ListChecks, text: 'Verified PNG evidence'},
              ].map(({Icon, text}) => (
                <div className="trace-item preview-line" key={text}>
                  <Icon size={13} />
                  <span>{text}</span>
                  <Circle size={6} />
                </div>
              ))}
            </div>
          )}
          <div className="trace-foot">
            <span>
              <i />
              BYOA + Ego Lite
            </span>
            <span>{run && trace ? `${complete}/${planned.length} milestones` : run?.runnerName || 'Ready'}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

function ScenarioCard({scenario, targetName}: {scenario: ScenarioSummary; targetName: string}) {
  const tone = toneFor(scenario.id);
  return (
    <a className="scenario-card" href={'#/scenarios/' + scenario.id}>
      <div className="card-top">
        <span className={'scenario-icon ' + tone}>
          <Workflow size={21} />
        </span>
        <StatusBadge status={scenarioStatus(scenario)} />
      </div>
      <h3>{scenario.title}</h3>
      <p>{scenario.description || 'No scenario brief yet.'}</p>
      <div className="card-foot">
        <span>
          <Globe size={13} />
          {targetName}
        </span>
        <i />
        <span>
          <GitFork />
          {scenario.step_count} {scenario.step_count === 1 ? 'milestone' : 'milestones'}
        </span>
        <i />
        <span>
          <GitBranch />v{scenario.version}
        </span>
        <ArrowRight className="card-arrow" />
      </div>
    </a>
  );
}

function RecentRuns({runs}: {runs: RunSummary[]}) {
  return (
    <section className="recent-section">
      <div className="section-top">
        <h2>Recent runs</h2>
        <a className="text-action" href="#/runs">
          View history <ArrowRight size={14} />
        </a>
      </div>
      {runs.length ? (
        <div className="recent-table" role="table" aria-label="Recent runs">
          <div className="recent-row recent-head" role="row">
            <span role="columnheader">Scenario</span>
            <span role="columnheader">Result</span>
            <span role="columnheader">Started</span>
            <span role="columnheader" className="sr-only">
              Replay
            </span>
          </div>
          {runs.slice(0, 5).map(run => (
            <div role="row" key={run.id} className="recent-row">
              <span className="recent-name" role="cell">
                <span className="run-glyph">
                  <Play fill="currentColor" size={10} />
                </span>
                <a href={'#/run/' + run.id}>{run.title}</a>
                <small>
                  v{run.version} · {run.targetId}
                </small>
              </span>
              <span role="cell">
                <StatusBadge status={run.status} />
              </span>
              <time role="cell" dateTime={run.started || run.created}>
                {displayTime(run.started || run.created)}
              </time>
              <span role="cell">
                <a className="row-link" href={'#/run/' + run.id} aria-label={'Open run ' + run.id}>
                  <ArrowUpRight size={15} />
                </a>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="home-empty compact">
          <History />
          <div>
            <strong>No runs yet</strong>
            <p>Your first trial will appear here.</p>
          </div>
        </div>
      )}
    </section>
  );
}

export default function ScenarioLibrary({
  library,
  runs,
  targets,
}: {
  library: ScenarioSummary[];
  runs: RunSummary[];
  targets: TargetConfig[];
}) {
  const [filter, setFilter] = useState('active');
  const [target, setTarget] = useState('all');
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const example = library.find(item => !item.archived);
  const targetMap = useMemo(() => new Map(targets.map(t => [t.id, t.name])), [targets]);

  const visible = useMemo(
    () =>
      library
        .filter(
          item =>
            (target === 'all' || item.targetId === target) &&
            (filter === 'active' ? !item.archived : scenarioStatus(item) === filter) &&
            [item.title, item.role, item.description, ...(item.tags || [])].some(field =>
              field.toLowerCase().includes(term),
            ),
        )
        .sort((a, b) => a.title.localeCompare(b.title)),
    [library, term, filter, target],
  );

  return (
    <div className="library-page">
      <div className="library-heading">
        <div>
          <h1>Scenario library</h1>
          <p>Author, version, and replay BYOA acceptance contracts across your web targets.</p>
        </div>
        <Button
          className="create-button"
          onClick={() => {
            location.hash = '#/scenarios/new';
          }}
        >
          <Plus />
          New scenario
        </Button>
      </div>
      <LatestRun run={runs[0]} example={example} />
      <section aria-label="Scenario collection">
        <div className="section-top collection-top">
          <h2>
            Scenarios <span className="count-chip">{visible.length}</span>
          </h2>
          <div className="collection-controls">
            <label className="collection-search">
              <Search size={15} />
              <Input
                aria-label="Search scenarios"
                placeholder="Search by title, brief, or tag…"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            </label>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="filter-button"
                  size="sm"
                  aria-label={'Filter scenarios: ' + statusLabel(filter)}
                >
                  <SlidersHorizontal />
                  {target !== 'all' ? targetMap.get(target) || target : filter === 'active' ? 'Filter' : statusLabel(filter)}
                  <ChevronDown size={12} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {targets.length > 0 && (
                  <>
                    <DropdownMenuLabel>Target</DropdownMenuLabel>
                    <DropdownMenuRadioGroup value={target} onValueChange={setTarget}>
                      <DropdownMenuRadioItem value="all">All targets</DropdownMenuRadioItem>
                      {targets.map(t => (
                        <DropdownMenuRadioItem key={t.id} value={t.id}>
                          {t.name}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuLabel>Status</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={filter} onValueChange={setFilter}>
                  {['active', 'draft', 'published', 'archived'].map(value => (
                    <DropdownMenuRadioItem key={value} value={value}>
                      {value === 'active' ? 'All active scenarios' : statusLabel(value)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {visible.length ? (
          <div className="scenario-grid">
            {visible.map(item => (
              <ScenarioCard
                key={item.id}
                scenario={item}
                targetName={targetMap.get(item.targetId) || item.targetId}
              />
            ))}
          </div>
        ) : (
          <div className="home-empty">
            <FileSearch />
            <strong>{search ? 'No matching scenarios' : `No ${filter} scenarios`}</strong>
            {(search || filter !== 'active' || target !== 'all') && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearch('');
                  setFilter('active');
                  setTarget('all');
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
        )}
      </section>
      <RecentRuns runs={runs} />
    </div>
  );
}
