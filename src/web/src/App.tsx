import {useCallback, useEffect, useRef, useState} from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  CornerDownLeft,
  FolderOpen,
  Globe,
  History,
  Layers3,
  ListChecks,
  LoaderCircle,
  LogOut,
  Menu,
  Monitor,
  Play,
  Search,
  X,
} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Card} from '@/components/ui/card';
import {Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {
  api,
  displayTime,
  type AuthStatus,
  type QaConfig,
  type RunSummary,
  type ScenarioSummary,
  type TargetConfig,
} from '@/lib/api';
import RouteErrorBoundary from './RouteErrorBoundary';
import {RunnerRegistry} from './RunnerRegistry';
import {RunDetail, RunHistory} from './Runs';
import ScenarioEditor from './ScenarioEditor';
import ScenarioLibrary from './ScenarioLibrary';
import TargetsPage from './Targets';

interface Workspace {
  config: QaConfig;
  targets: TargetConfig[];
  library: ScenarioSummary[];
  runs: RunSummary[];
  review: RunSummary[];
}

const navPages = [
  {key: 'scenarios', title: 'Scenario library', Icon: Layers3},
  {key: 'runs', title: 'Run history', Icon: History},
  {key: 'review', title: 'Review queue', Icon: ListChecks},
  {key: 'targets', title: 'Targets', Icon: Globe},
  {key: 'runners', title: 'BYOA Runners', Icon: Monitor},
];

function getRoute() {
  const [section = '', id, version] = location.hash.replace(/^#\/?/, '').split('/');
  return {section: section || 'scenarios', id, version};
}

function Brand({onNavigate}: {onNavigate?: () => void}) {
  return (
    <a className="app-brand" onClick={onNavigate} href="#/scenarios" aria-label="QA Workbench home">
      <span className="brand-tile">
        <Layers3 size={23} strokeWidth={2.15} />
      </span>
      <span>
        QA <b>Workbench</b>
      </span>
    </a>
  );
}

function AppNav({active, count, close}: {active: string; count: number; close?: () => void}) {
  return (
    <nav aria-label="Workspace navigation" className="side-nav">
      <h2>Workspace</h2>
      {navPages.map(({key, title, Icon}) => (
        <a
          key={key}
          href={'#/' + key}
          onClick={close}
          aria-current={active === key ? 'page' : undefined}
        >
          <Icon size={17} />
          <span>{title}</span>
          {key === 'review' && count > 0 && <small>{count}</small>}
        </a>
      ))}
    </nav>
  );
}

function Profile({config, onLogout}: {config: QaConfig; onLogout: () => void}) {
  const initials = config.actor.name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map(part => part[0])
    .join('')
    .toUpperCase();

  return (
    <div className="profile">
      {config.actor.avatarUrl ? (
        <img
          src={config.actor.avatarUrl}
          alt={config.actor.login}
          className="avatar"
          style={{objectFit: 'cover'}}
        />
      ) : (
        <span className="avatar">{initials}</span>
      )}
      <span style={{flex: 1, minWidth: 0}}>
        <strong>{config.actor.name}</strong>
        <small>
          {config.actor.authMode === 'github' ? `@${config.actor.login} · ` : ''}
          {config.actor.role === 'reviewer' ? 'Reviewer' : 'Editor'}
        </small>
      </span>
      {config.actor.authMode === 'github' && (
        <Button
          variant="ghost"
          size="icon-xs"
          title="Sign out"
          aria-label="Sign out"
          onClick={onLogout}
        >
          <LogOut size={14} />
        </Button>
      )}
    </div>
  );
}

function WorkspaceDetails({config, targetsCount}: {config: QaConfig; targetsCount: number}) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button className="env-trigger">
          <i />
          {config.local ? 'Local BYOA' : 'Team Workbench'}
        </button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>Workbench status</DialogTitle>
        <DialogDescription>Configuration for this QA Workbench server.</DialogDescription>
        <dl className="env-details">
          <div>
            <dt>Execution engine</dt>
            <dd>BYOA Agent + Ego Lite</dd>
          </div>
          <div>
            <dt>Configured targets</dt>
            <dd>{targetsCount}</dd>
          </div>
          <div>
            <dt>Authentication</dt>
            <dd>{config.oauthEnabled ? 'GitHub OAuth' : 'Local loopback dev'}</dd>
          </div>
          <div>
            <dt>GitHub Checks sync</dt>
            <dd>{config.githubChecksEnabled ? 'Enabled' : 'Not configured'}</dd>
          </div>
          <div>
            <dt>CI API token</dt>
            <dd>{config.ciTokenConfigured ? 'Configured' : 'Not configured'}</dd>
          </div>
          <div>
            <dt>Signed in as</dt>
            <dd>
              {config.actor.name} ({config.actor.role})
            </dd>
          </div>
        </dl>
      </DialogContent>
    </Dialog>
  );
}

function WorkspaceSearch({data}: {data: Workspace}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);

  function show(next: boolean) {
    setOpen(next);
    if (next) setQuery('');
  }

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(value => !value);
        setQuery('');
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  const term = query.trim().toLowerCase();
  const results = [
    ...data.library.map(item => ({
      href: '#/scenarios/' + item.id,
      title: item.title,
      meta: `${item.targetId} · v${item.version}`,
      type: 'Scenarios',
      Icon: Layers3,
    })),
    ...data.runs.map(run => ({
      href: '#/run/' + run.id,
      title: run.title,
      meta: displayTime(run.created),
      type: 'Recent runs',
      Icon: Play,
    })),
    ...data.targets.map(t => ({
      href: '#/targets',
      title: t.name,
      meta: t.baseUrl,
      type: 'Targets',
      Icon: Globe,
    })),
    ...navPages.map(page => ({
      href: '#/' + page.key,
      title: page.title,
      meta: '',
      type: 'Navigation',
      Icon: page.Icon,
    })),
  ].filter(item => `${item.title} ${item.type} ${item.meta}`.toLowerCase().includes(term));

  function moveSelection(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    const links = Array.from(list.current?.querySelectorAll<HTMLAnchorElement>('a') || []);
    const index = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next =
        e.key === 'ArrowDown'
          ? (index + 1) % links.length
          : index < 1
            ? links.length - 1
            : index - 1;
      links[next]?.focus();
    } else if (e.key === 'Enter' && e.target === input.current && links.length) {
      e.preventDefault();
      links[0].click();
    }
  }

  return (
    <Dialog open={open} onOpenChange={show}>
      <DialogTrigger asChild>
        <button className="workspace-search" ref={trigger} aria-label="Search workspace">
          <Search size={16} />
          <span>Search workspace</span>
          <kbd>{mac ? '⌘' : 'Ctrl'} K</kbd>
        </button>
      </DialogTrigger>
      <DialogContent
        className="workspace-search-dialog"
        onKeyDown={moveSelection}
        onOpenAutoFocus={e => {
          e.preventDefault();
          input.current?.focus();
        }}
        onCloseAutoFocus={e => {
          e.preventDefault();
          trigger.current?.focus();
        }}
      >
        <DialogTitle className="sr-only">Search workspace</DialogTitle>
        <DialogDescription className="sr-only">
          Find a scenario, run, target, or page.
        </DialogDescription>
        <div className="search-modal-input">
          <Search size={20} />
          <Input
            ref={input}
            value={query}
            aria-label="Search workspace"
            onChange={e => setQuery(e.target.value)}
            placeholder="Search scenarios, runs, targets, or pages…"
          />
        </div>
        <div className="search-results" ref={list}>
          {['Scenarios', 'Recent runs', 'Targets', 'Navigation'].map(group => {
            const items = results.filter(item => item.type === group).slice(0, 10);
            return (
              items.length > 0 && (
                <section key={group}>
                  <h3>{group}</h3>
                  {items.map(({href, title, meta, Icon}, idx) => (
                    <a href={href} key={`${href}-${idx}`} onClick={() => setOpen(false)}>
                      <Icon size={15} />
                      <span>{title}</span>
                      <small>{meta}</small>
                      <CornerDownLeft size={13} />
                    </a>
                  ))}
                </section>
              )
            );
          })}
          {results.length === 0 && <p className="search-missing">No matches for “{query}”.</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SignInScreen({oauthEnabled, setupAvailable}: {oauthEnabled: boolean; setupAvailable?: boolean}) {
  const ghIcon = (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.09 3.29 9.4 7.86 10.92.58.11.79-.25.79-.56v-2.01c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.18-3.09-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11.02 11.02 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.58.23 2.75.11 3.04.74.81 1.18 1.83 1.18 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'grid',
        placeItems: 'center',
        padding: 24,
        background: '#f8f9fc',
      }}
    >
      <Card style={{maxWidth: 430, width: '100%', padding: 32, display: 'grid', gap: 18}}>
        <div style={{display: 'flex', alignItems: 'center', gap: 10}}>
          <span className="brand-tile">
            <Layers3 size={22} />
          </span>
          <strong style={{fontSize: 21, letterSpacing: -0.6}}>QA Workbench</strong>
        </div>
        <div>
          <h1 style={{margin: '0 0 6px', fontSize: 18}}>
            {oauthEnabled ? 'Sign in to continue' : setupAvailable ? 'Complete GitHub setup' : 'Sign in to continue'}
          </h1>
          <p style={{margin: 0, color: 'var(--muted-foreground)', fontSize: 13.5}}>
            {oauthEnabled
              ? 'Human-in-the-loop BYOA QA console for Ego Lite browser trials, evidence replay, and GitHub CI gates.'
              : setupAvailable
                ? 'Create a private GitHub App in one click to enable GitHub sign-in and automated PR Check Runs on this server.'
                : 'Human-in-the-loop BYOA QA console for Ego Lite browser trials, evidence replay, and GitHub CI gates.'}
          </p>
        </div>
        {oauthEnabled ? (
          <Button asChild size="lg">
            <a href="/auth/github">
              {ghIcon}
              Sign in with GitHub
            </a>
          </Button>
        ) : setupAvailable ? (
          <Button asChild size="lg">
            <a href="/auth/github/setup">
              {ghIcon}
              Set up GitHub OAuth (1-Click)
            </a>
          </Button>
        ) : (
          <p role="alert" style={{margin: 0, color: '#b42318', fontSize: 13}}>
            GitHub OAuth is not configured on this server. Set <code>GITHUB_CLIENT_ID</code> and{' '}
            <code>GITHUB_CLIENT_SECRET</code>.
          </p>
        )}
      </Card>
    </div>
  );
}

export default function App() {
  const [route, setRoute] = useState(getRoute);
  const [auth, setAuth] = useState<AuthStatus>();
  const [data, setData] = useState<Workspace>();
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState<{message: string; error: boolean; at: number}>();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [scoped, setScoped] = useState<{id: string; runs: RunSummary[]}>();
  const [scopedError, setScopedError] = useState('');
  const [scopeReload, setScopeReload] = useState(0);
  const [recentIds, setRecentIds] = useState<string[]>(() => {
    try {
      const ids: unknown = JSON.parse(localStorage.getItem('qa-workbench:recent-scenarios') || '[]');
      return Array.isArray(ids) ? ids.filter(id => typeof id === 'string').slice(0, 4) : [];
    } catch {
      return [];
    }
  });

  const serial = useRef(0);
  const notify = useCallback(
    (message: string, error = false) => setNotice({message, error, at: Date.now()}),
    [],
  );

  const refresh = useCallback(async () => {
    const ticket = ++serial.current;
    try {
      const authState = await api<AuthStatus>('/api/auth/status');
      if (serial.current !== ticket) return;
      setAuth(authState);
      if (!authState.authenticated) {
        setData(undefined);
        setProblem('');
        return;
      }
      const [config, targetsRes, library, runs, review] = await Promise.all([
        api<QaConfig>('/api/config'),
        api<{targets: TargetConfig[]}>('/api/targets'),
        api<ScenarioSummary[]>('/api/scenarios'),
        api<RunSummary[]>('/api/runs'),
        api<RunSummary[]>('/api/runs?status=needs_review'),
      ]);
      if (serial.current === ticket) {
        setData({config, targets: targetsRes.targets, library, runs, review});
        setProblem('');
      }
    } catch (e) {
      if (serial.current === ticket) {
        setProblem(e instanceof Error ? e.message : 'Unable to load QA Workbench.');
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
    const focus = () => {
      if (!document.hidden) void refresh();
    };
    const timer = setInterval(focus, 15000);
    window.addEventListener('focus', focus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', focus);
      serial.current++;
    };
  }, [refresh]);

  useEffect(() => {
    const change = () => {
      setRoute(getRoute());
      setMobileOpen(false);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), notice.error ? 10000 : 4600);
    return () => clearTimeout(timer);
  }, [notice]);

  const isScenario = route.section === 'scenarios';
  const scenario = isScenario && data?.library.find(item => item.id === route.id);

  useEffect(() => {
    if (!scenario) return;
    setRecentIds(prev => {
      if (prev[0] === scenario.id) return prev;
      const next = [scenario.id, ...prev.filter(id => id !== scenario.id)].slice(0, 4);
      try {
        localStorage.setItem('qa-workbench:recent-scenarios', JSON.stringify(next));
      } catch {}
      return next;
    });
  }, [scenario && scenario.id]);

  const runScope = route.section === 'runs' ? route.id : undefined;
  useEffect(() => {
    if (!runScope || !auth?.authenticated) return;
    let active = true;
    setScopedError('');
    api<RunSummary[]>('/api/runs?scenario=' + encodeURIComponent(runScope))
      .then(runs => {
        if (active) setScoped({id: runScope, runs});
      })
      .catch(e => {
        if (active) setScopedError(e.message);
      });
    return () => {
      active = false;
    };
  }, [data?.runs, runScope, scopeReload, auth?.authenticated]);

  const section = route.section === 'run' ? 'runs' : route.section;
  const page = navPages.find(item => item.key === section);
  const detailTitle =
    isScenario && route.id
      ? route.id === 'new'
        ? 'New scenario'
        : scenario
          ? scenario.title
          : 'Scenario'
      : route.section === 'run'
        ? 'Run replay'
        : runScope
          ? 'Scenario runs'
          : '';

  useEffect(() => {
    document.title = (detailTitle || page?.title || 'Workspace') + ' · QA Workbench';
  }, [detailTitle, page]);

  async function handleLogout() {
    try {
      await api('/auth/logout', {});
      await refresh();
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Sign-out failed.', true);
    }
  }

  if (auth && !auth.authenticated) {
    return <SignInScreen oauthEnabled={auth.oauthEnabled} setupAvailable={auth.setupAvailable} />;
  }

  const selectedRecent = recentIds
    .map(id => data?.library.find(item => item.id === id))
    .filter((item): item is ScenarioSummary => Boolean(item));
  const nav = data && (
    <AppNav active={section} count={data.review.length} close={() => setMobileOpen(false)} />
  );

  return (
    <div className="qa-shell">
      <a
        className="skip-content"
        href="#qa-main"
        onClick={e => {
          e.preventDefault();
          document.getElementById('qa-main')?.focus();
        }}
      >
        Skip to content
      </a>
      <aside className="app-sidebar">
        <Brand />
        {nav}
        {selectedRecent.length > 0 && (
          <nav className="recent-nav" aria-label="Recently opened scenarios">
            <h2>Recently opened</h2>
            {selectedRecent.map(item => (
              <a key={item.id} href={'#/scenarios/' + item.id}>
                <span />
                {item.title}
              </a>
            ))}
          </nav>
        )}
        {data && <Profile config={data.config} onLogout={() => void handleLogout()} />}
      </aside>
      <div className="main-pane">
        <header className="app-topbar">
          <div className="crumbs">
            <Dialog open={mobileOpen} onOpenChange={setMobileOpen}>
              <DialogTrigger asChild>
                <button className="mobile-menu" aria-label="Open navigation">
                  <Menu size={19} />
                </button>
              </DialogTrigger>
              <DialogContent className="nav-drawer">
                <DialogTitle className="sr-only">Workspace navigation</DialogTitle>
                <DialogDescription className="sr-only">Navigate QA Workbench.</DialogDescription>
                <Brand onNavigate={() => setMobileOpen(false)} />
                {nav}
                {data && <Profile config={data.config} onLogout={() => void handleLogout()} />}
              </DialogContent>
            </Dialog>
            <a href={'#/' + (page?.key || 'scenarios')}>{page?.title || 'Workspace'}</a>
            {detailTitle && (
              <>
                <ChevronRight size={12} className="crumb-divider detail-crumb" />
                <span className="crumb-title detail-crumb">{detailTitle}</span>
              </>
            )}
          </div>
          {data && (
            <div className="top-utilities">
              <WorkspaceSearch data={data} />
              <span className="utility-divider" />
              <WorkspaceDetails config={data.config} targetsCount={data.targets.length} />
            </div>
          )}
        </header>
        <main id="qa-main" tabIndex={-1} className="app-main">
          {problem && (
            <div role="alert" className="fetch-error">
              <AlertCircle size={16} />
              {problem}
              <Button variant="outline" size="sm" onClick={refresh}>
                Retry
              </Button>
            </div>
          )}
          <RouteErrorBoundary
            key={[route.section, route.id, route.version].join('/')}
            inLibrary={isScenario && !route.id}
          >
            {!data ? (
              !problem && (
                <div className="app-loading" role="status">
                  <LoaderCircle className="spin" /> Loading QA Workbench…
                </div>
              )
            ) : isScenario ? (
              route.id ? (
                <ScenarioEditor
                  key={route.id + '/' + (route.version || '')}
                  id={route.id}
                  version={route.version}
                  config={data.config}
                  targets={data.targets}
                  notify={notify}
                  onChange={refresh}
                />
              ) : (
                <ScenarioLibrary
                  library={data.library}
                  runs={data.runs}
                  targets={data.targets}
                />
              )
            ) : route.section === 'run' && route.id ? (
              <RunDetail
                key={route.id}
                id={route.id}
                config={data.config}
                notify={notify}
                onChange={refresh}
              />
            ) : section === 'targets' ? (
              <TargetsPage
                targets={data.targets}
                config={data.config}
                notify={notify}
                onChange={refresh}
              />
            ) : section === 'runners' ? (
              <RunnerRegistry canRevoke={data.config.actor.role === 'reviewer'} />
            ) : section === 'runs' || section === 'review' ? (
              scopedError && runScope ? (
                <div className="fetch-error" role="alert">
                  {scopedError}
                  <Button size="sm" onClick={() => setScopeReload(n => n + 1)}>
                    Retry
                  </Button>
                </div>
              ) : runScope && scoped?.id !== runScope ? (
                <p className="app-loading" role="status">
                  Loading scenario runs…
                </p>
              ) : (
                <RunHistory
                  key={section + '/' + (runScope || '')}
                  status={section === 'review' ? 'needs_review' : undefined}
                  scenarioId={runScope}
                  library={data.library}
                  runs={
                    section === 'review'
                      ? data.review
                      : runScope
                        ? scoped!.runs
                        : data.runs
                  }
                />
              )
            ) : (
              <section className="home-empty">
                <FolderOpen />
                <strong>Page not found</strong>
                <a className="text-action" href="#/scenarios">
                  Return to library <ArrowRight size={14} />
                </a>
              </section>
            )}
          </RouteErrorBoundary>
        </main>
      </div>
      {notice && (
        <div
          className={'qa-toast' + (notice.error ? ' is-error' : '')}
          role={notice.error ? 'alert' : 'status'}
        >
          {notice.error ? <AlertCircle /> : <CheckCircle2 />}
          <span>{notice.message}</span>
          <button aria-label="Dismiss notification" onClick={() => setNotice(undefined)}>
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
