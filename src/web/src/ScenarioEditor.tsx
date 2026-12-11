import {useEffect, useRef, useState} from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Check,
  ClipboardList,
  Code2,
  Copy,
  Download,
  FilePenLine,
  GitBranch,
  History,
  ListOrdered,
  LoaderCircle,
  MoreHorizontal,
  Play,
  Plus,
  Save,
  Sparkles,
} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Card} from '@/components/ui/card';
import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle} from '@/components/ui/dialog';
import {DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {api, displayTime, type QaConfig, type TargetConfig} from '@/lib/api';
import ContractEditor, {emptyContract, type ScenarioContract} from './ContractEditor';
import {Field, FieldSelect} from './FieldPrimitives';
import {PairRunner, RunnerDeviceDetails, useRunnerList} from './RunnerRegistry';
import StatusBadge from './StatusBadge';
import './scenario-editor.css';

type Definition = {
  targetId: string;
  title: string;
  role: string;
  description: string;
  tags: string[];
  questions: string[];
  contract: ScenarioContract;
};

type Version = {
  version: number;
  author: string;
  created: string;
  published: string | null;
  publisher: string | null;
};
type Revision = Version & {definition: Definition; scenario_id: string; script: string};
type Scenario = {id: string; targetId: string; archived: number; versions: (Version & {has_passed_run: number})[]};
type Draft = {definition: Definition};
type DraftJob = {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  definition?: Definition;
  error?: string;
};

type Props = {
  id: string;
  version?: string;
  config: QaConfig;
  targets: TargetConfig[];
  notify: (message: string, error?: boolean) => void;
  onChange: () => void;
};

const emptyDefinition = (defaultTargetId = 'default'): Definition => ({
  targetId: defaultTargetId,
  title: '',
  role: 'Operator',
  description: '',
  tags: [],
  questions: [],
  contract: emptyContract(),
});

const versionUrl = (id: string, version: number) => `#/scenarios/${id}/${version}`;

function preference(key: string, next?: string) {
  try {
    if (next === '') sessionStorage.removeItem(key);
    else if (next !== undefined) sessionStorage.setItem(key, next);
    return sessionStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function editableDefinition(stored?: Partial<Definition>, fallbackTarget = 'default'): Definition {
  if (!stored) return emptyDefinition(fallbackTarget);
  return {
    targetId: stored.targetId || fallbackTarget,
    title: stored.title || '',
    role: stored.role || 'Operator',
    description: stored.description || '',
    tags: Array.isArray(stored.tags) ? stored.tags : [],
    questions: Array.isArray(stored.questions) ? stored.questions : [],
    contract: stored.contract
      ? {
          objective: stored.contract.objective || '',
          allowWriteActions: Boolean(stored.contract.allowWriteActions),
          maxActionsPerMilestone: stored.contract.maxActionsPerMilestone || 6,
          milestones: Array.isArray(stored.contract.milestones) ? stored.contract.milestones : [],
        }
      : emptyContract(),
  };
}

function readDraft(key: string, fallbackTarget: string): Draft | null {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (draft?.definition && typeof draft.definition.title === 'string') {
      return {definition: editableDefinition(draft.definition, fallbackTarget)};
    }
  } catch {}
  return null;
}

function writeDraft(key: string, draft: Draft | null) {
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {}
}

export default function ScenarioEditor({id, version, config, targets, notify, onChange}: Props) {
  const defaultTargetId = targets[0]?.id || 'default';
  const [scenario, setScenario] = useState<Scenario | null>(null);
  const [revision, setRevision] = useState<Revision | null>(null);
  const [definition, setDefinition] = useState<Definition>(() => emptyDefinition(defaultTargetId));
  const [tagsText, setTagsText] = useState('');
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [pending, setPending] = useState('');
  const [dialog, setDialog] = useState<'source' | 'discard' | 'run-options' | null>(null);
  const [overrideBaseUrl, setOverrideBaseUrl] = useState('');

  const mounted = useRef(true);
  const keyBase = 'qa-workbench:draft:' + encodeURIComponent(config.actor.login) + ':' + id + ':';
  const draftKey = keyBase + (revision?.version ?? 'new');
  const revisionPath = `/api/scenarios/${id}/versions/${revision?.version}`;

  const devices = useRunnerList(true);
  const [pair, setPair] = useState(false);
  const [runnerId, setRunnerId] = useState('');
  const device = devices.runners?.find(item => item.id === runnerId);
  const anyOnlineExecutor = Boolean(
    devices.runners?.some(r => r.online && r.capabilities?.execute && r.profileId),
  );
  const mayDraft = Boolean(device?.online && device.capabilities?.generate);
  const mayExecute = runnerId
    ? Boolean(device?.online && device.capabilities?.execute && device.profileId)
    : anyOnlineExecutor;

  const [job, setJob] = useState<DraftJob | null>(null);
  const [jobError, setJobError] = useState('');
  const drafting = job !== null || pending === 'request-draft';
  const locked = Boolean(pending) || drafting;

  function chooseDevice(value: string) {
    preference(draftKey + ':device', value);
    setRunnerId(value);
  }

  useEffect(() => {
    let active = true;
    mounted.current = true;
    async function load() {
      let existing: Scenario | null = null;
      let current: Revision | null = null;
      if (id !== 'new') {
        existing = await api<Scenario>('/api/scenarios/' + id);
        current = await api<Revision>(
          `/api/scenarios/${id}/versions/${version || existing.versions[0].version}`,
        );
      }
      if (!active) return;
      const canEdit = !existing || (!existing.archived && current?.version === existing.versions[0].version);
      const prefix = keyBase + (current?.version ?? 'new');
      const recovered = canEdit ? readDraft(prefix, defaultTargetId) : null;
      setScenario(existing);
      setRevision(current);
      const initial = recovered?.definition ?? editableDefinition(current?.definition, defaultTargetId);
      setDefinition(initial);
      setTagsText((initial.tags || []).join(', '));
      setRunnerId(preference(prefix + ':device'));
      const pendingJob = preference(prefix + ':job');
      setJob(pendingJob ? {id: pendingJob, status: 'queued'} : null);
      setDirty(Boolean(recovered));
      setLoading(false);
    }
    load().catch(error => {
      if (active) {
        setLoadError(error.message);
        setLoading(false);
      }
    });
    return () => {
      active = false;
      mounted.current = false;
    };
  }, [id, version, keyBase, defaultTargetId]);

  useEffect(() => {
    if (!job?.id) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await api<DraftJob>('/api/drafts/' + job!.id);
        if (!active) return;
        setJobError('');
        if (next.status === 'completed' || next.status === 'failed') {
          preference(draftKey + ':job', '');
          setJob(null);
          if (next.status === 'failed' || !next.definition?.contract) {
            setJobError(next.error || 'The runner did not return a valid scenario contract.');
          } else {
            const nextDef = editableDefinition(next.definition, definition.targetId);
            changeDraft(nextDef);
            setTagsText((nextDef.tags || []).join(', '));
            notify('Draft ready. Review milestones, checks, and open questions before saving.');
          }
          return;
        }
        setJob(next);
        timer = setTimeout(poll, 1300);
      } catch (error) {
        if (active) {
          setJobError(error instanceof Error ? error.message : 'Unable to load draft status.');
          timer = setTimeout(poll, 3500);
        }
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [job?.id, draftKey, notify, definition.targetId]);

  function changeDraft(next: Definition) {
    setDefinition(next);
    setDirty(true);
    writeDraft(draftKey, {definition: next});
  }

  function patch(fields: Partial<Definition>) {
    changeDraft({...definition, ...fields});
  }

  async function requestDraft() {
    if (locked || !mayDraft) return;
    setPending('request-draft');
    setJobError('');
    try {
      const next = await api<DraftJob>('/api/drafts', {
        runnerId,
        targetId: definition.targetId,
        title: definition.title,
        description: definition.description,
        role: definition.role,
        allowWriteActions: definition.contract.allowWriteActions,
      });
      preference(draftKey + ':job', next.id);
      if (mounted.current) setJob(next);
    } catch (error) {
      if (mounted.current) setJobError(error instanceof Error ? error.message : 'Draft request failed.');
    } finally {
      if (mounted.current) setPending('');
    }
  }

  async function perform(action: 'save' | 'copy' | 'archive' | 'publish' | 'run') {
    if (locked) return;
    setPending(action);
    try {
      if (action === 'save' || action === 'copy') {
        const parsedTags = tagsText
          .split(',')
          .map(s => s.trim().toLowerCase())
          .filter(Boolean);
        const payload = {...definition, tags: parsedTags};
        const saved =
          action === 'copy'
            ? await api<Revision>('/api/scenarios', {...payload, title: payload.title + ' (copy)'})
            : revision
              ? await api<Revision>(`/api/scenarios/${id}/versions`, {base: revision.version, definition: payload})
              : await api<Revision>('/api/scenarios', payload);
        if (action === 'save') {
          writeDraft(draftKey, null);
          if (runnerId) {
            preference(
              `qa-workbench:draft:${encodeURIComponent(config.actor.login)}:${saved.scenario_id}:${saved.version}:device`,
              runnerId,
            );
          }
        }
        onChange();
        if (!mounted.current) return;
        notify(action === 'copy' ? 'Scenario duplicated.' : `Version ${saved.version} saved.`);
        window.location.hash = versionUrl(saved.scenario_id, saved.version);
      } else if (action === 'archive') {
        const changed = await api<Scenario>(`/api/scenarios/${id}/archive`, {archived: !scenario?.archived});
        onChange();
        if (!mounted.current) return;
        setScenario(changed);
        notify(changed.archived ? 'Scenario archived.' : 'Scenario restored.');
      } else if (action === 'publish') {
        const changed = await api<Revision>(revisionPath + '/publish', {});
        onChange();
        if (!mounted.current) return;
        setRevision(changed);
        setScenario(
          old =>
            old && {
              ...old,
              versions: old.versions.map(v => (v.version === changed.version ? {...v, ...changed} : v)),
            },
        );
        notify('Scenario version published for CI & team runs.');
      } else {
        const run = await api<{id: string}>(revisionPath + '/run', {
          ...(runnerId ? {runnerId, expectedProfileId: device?.profileId} : {}),
          ...(overrideBaseUrl.trim() ? {overrideBaseUrl: overrideBaseUrl.trim()} : {}),
        });
        setDialog(null);
        onChange();
        if (mounted.current) window.location.hash = '#/run/' + run.id;
      }
    } catch (error) {
      if (mounted.current) notify(error instanceof Error ? error.message : 'Action failed.', true);
    } finally {
      if (mounted.current) setPending('');
    }
  }

  if (loading) {
    return (
      <div className="se-loading" role="status">
        <LoaderCircle className="se-spin" />
        Loading scenario…
      </div>
    );
  }
  if (loadError) {
    return (
      <Card className="se-error">
        <h1>Scenario unavailable</h1>
        <p role="alert">{loadError}</p>
        <Button variant="outline" asChild>
          <a href="#/scenarios">Scenario library</a>
        </Button>
      </Card>
    );
  }

  const archived = Boolean(scenario?.archived);
  const historical = Boolean(revision && revision.version !== scenario?.versions[0].version);
  const editable = !archived && !historical;
  const metadata = scenario?.versions.find(item => item.version === revision?.version);
  const published = Boolean(metadata?.published || revision?.published);
  const showPublish = !dirty && revision && !published && config.actor.role === 'reviewer' && !archived;
  const needsTrial = Boolean(showPublish && !metadata?.has_passed_run);
  const status = archived ? 'archived' : published ? 'published' : 'draft';
  const saveTitle = revision ? 'Save new version' : 'Save scenario';
  const selectedTarget = targets.find(t => t.id === definition.targetId);
  const checksCount = definition.contract.milestones.reduce((sum, m) => sum + m.checks.length, 0);
  const canRun =
    !locked &&
    !archived &&
    Boolean(revision) &&
    !dirty &&
    mayExecute &&
    definition.questions.length === 0 &&
    definition.contract.milestones.length > 0;

  return (
    <div className="se-editor">
      <header className="se-header">
        <div className="se-title-group">
          <div className="se-eyebrow">
            <StatusBadge status={status} />
            {revision && (
              <span>
                <GitBranch />
                Version {revision.version}
              </span>
            )}
            {dirty && <span className="se-unsaved">Unsaved changes</span>}
          </div>
          <h1>{revision?.definition.title || 'New scenario'}</h1>
        </div>
        <div className="se-controls">
          <div className="se-header-actions">
            {showPublish && (
              <Button
                variant="outline"
                disabled={Boolean(pending) || needsTrial}
                aria-describedby={needsTrial ? 'publish-condition' : undefined}
                onClick={() => void perform('publish')}
              >
                <Check />
                Publish version
              </Button>
            )}
            {!dirty && revision ? (
              <Button disabled={!canRun} onClick={() => void perform('run')}>
                {pending === 'run' ? <LoaderCircle className="se-spin" /> : <Play />}
                {published ? 'Run scenario' : 'Run trial'}
              </Button>
            ) : (
              <Button
                disabled={locked || !editable || !definition.title.trim()}
                onClick={() => void perform('save')}
              >
                {pending === 'save' ? <LoaderCircle className="se-spin" /> : <Save />}
                {saveTitle}
              </Button>
            )}
            {(revision || dirty) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" aria-label="Scenario actions" disabled={locked}>
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {!dirty && revision && (
                    <DropdownMenuItem onSelect={() => setDialog('run-options')}>
                      <Play />
                      Run against preview URL…
                    </DropdownMenuItem>
                  )}
                  {revision && (
                    <DropdownMenuItem onSelect={() => void perform('copy')}>
                      <Copy />
                      Duplicate
                    </DropdownMenuItem>
                  )}
                  {revision && (
                    <DropdownMenuItem disabled={dirty} onSelect={() => void perform('archive')}>
                      {archived ? <ArchiveRestore /> : <Archive />}
                      {archived ? 'Restore' : 'Archive'}
                    </DropdownMenuItem>
                  )}
                  {dirty && (
                    <DropdownMenuItem onSelect={() => setDialog('discard')}>
                      <FilePenLine />
                      Discard changes
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {!dirty && revision && definition.questions.length > 0 && (
            <p className="se-publish-note">Resolve open questions and save a new version before running.</p>
          )}
          {!dirty && revision && !mayExecute && (
            <p className="se-publish-note">Connect an online BYOA runner with an Ego Lite profile to run this trial.</p>
          )}
          {needsTrial && (
            <p className="se-publish-note" id="publish-condition">
              A passing trial unlocks publishing for CI & team workflows.
            </p>
          )}
        </div>
      </header>

      {(historical || archived) && (
        <p className="se-readonly">
          {archived ? 'Archived scenario. Restore it to run or edit it.' : 'You are viewing an earlier version.'}{' '}
          {historical && <a href={versionUrl(id, scenario!.versions[0].version)}>Open latest version</a>}
        </p>
      )}

      <div className="se-columns">
        <div className="se-main">
          <Card className="se-card">
            <div className="se-section-head">
              <span className="se-section-icon">
                <ClipboardList />
              </span>
              <h2>Scenario brief</h2>
            </div>
            <fieldset className="se-brief-body" disabled={!editable || locked}>
              <div className="se-fields se-brief-fields">
                <Field label="Target application">
                  <FieldSelect
                    value={definition.targetId}
                    onChange={e => patch({targetId: e.target.value})}
                  >
                    {targets.map(t => (
                      <option key={t.id} value={t.id}>
                        {t.name} ({t.baseUrl})
                      </option>
                    ))}
                  </FieldSelect>
                </Field>
                <Field label="Business role">
                  <Input
                    maxLength={70}
                    value={definition.role}
                    placeholder="e.g. Content Operator"
                    onChange={e => patch({role: e.target.value})}
                  />
                </Field>
                <Field label="Scenario name" wide>
                  <Input
                    maxLength={160}
                    value={definition.title}
                    placeholder="e.g. Upload MP4 clip and verify Spanish VOD dubbing"
                    onChange={e => patch({title: e.target.value})}
                  />
                </Field>
                <Field label="CI tags (comma-separated, optional)" wide>
                  <Input
                    maxLength={200}
                    value={tagsText}
                    placeholder="e.g. smoke, vod, dubbing"
                    onChange={e => {
                      setTagsText(e.target.value);
                      setDirty(true);
                    }}
                  />
                </Field>
                <Field label="Natural-language brief" wide>
                  <Textarea
                    maxLength={7000}
                    value={definition.description}
                    rows={4}
                    placeholder="Describe the user journey, media/inputs to use, and what outcomes must be proven."
                    onChange={e => patch({description: e.target.value})}
                  />
                </Field>
              </div>

              {(definition.questions.length > 0 || editable) && (
                <div className="se-questions">
                  <h3>Open questions</h3>
                  {definition.questions.map((question, i) => (
                    <div key={i}>
                      {editable ? (
                        <Input
                          aria-label={'Open question ' + (i + 1)}
                          value={question}
                          onChange={e =>
                            patch({
                              questions: definition.questions.map((q, j) => (i === j ? e.target.value : q)),
                            })
                          }
                        />
                      ) : (
                        <span>{question}</span>
                      )}
                      {editable && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            patch({questions: definition.questions.filter((_, pos) => pos !== i)})
                          }
                        >
                          Mark resolved
                        </Button>
                      )}
                    </div>
                  ))}
                  {editable && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => patch({questions: [...definition.questions, '']})}
                    >
                      <Plus />
                      Add question
                    </Button>
                  )}
                </div>
              )}
            </fieldset>

            <div className="byoa-runner-panel">
              <Field label="BYOA Runner">
                <FieldSelect
                  value={runnerId}
                  onChange={e => chooseDevice(e.target.value)}
                  disabled={locked}
                >
                  <option value="">Any available online runner (pool)</option>
                  {runnerId && !device && (
                    <option value={runnerId} disabled>
                      {devices.runners ? 'Selected runner disconnected' : 'Loading selected runner…'}
                    </option>
                  )}
                  {devices.runners?.map(item => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.agent?.label || 'Agent'} · {item.online ? 'Online' : 'Offline'} ·{' '}
                      {item.id.slice(0, 8)}
                    </option>
                  ))}
                </FieldSelect>
              </Field>
              {devices.error && (
                <p role="alert">
                  {devices.error}{' '}
                  <button type="button" className="text-action" onClick={devices.refresh}>
                    Retry
                  </button>
                </p>
              )}
              {device && (
                <>
                  <RunnerDeviceDetails runner={device} targetId={definition.targetId} />
                  {!device.online && <p>Waiting for {device.name} to reconnect, or pick another runner.</p>}
                  {device.online && device.targetLogins?.[definition.targetId] === 'signed_out' && (
                    <p>Sign-in will hand off to you in Ego Lite during the trial.</p>
                  )}
                </>
              )}
              <Button type="button" variant="outline" size="sm" onClick={() => setPair(true)} disabled={locked}>
                <Plus />
                Connect BYOA runner
              </Button>
              {editable && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={locked || !mayDraft || !definition.description.trim()}
                  title={!runnerId ? 'Select a specific connected BYOA runner to generate a draft' : undefined}
                  onClick={() => void requestDraft()}
                >
                  {drafting ? <LoaderCircle className="se-spin" /> : <Sparkles />}
                  Draft with {device?.agent?.label || 'BYOA Agent'}
                </Button>
              )}
              {job && (
                <div className="byoa-job" role="status">
                  <span>
                    {device?.agent?.id === 'external'
                      ? `Draft queued for external agent on ${device.name} (run "qa-runner job claim").`
                      : `${job.status === 'running' ? `${device?.agent?.label || 'Agent'} is drafting on ` : 'Draft queued for '}${device?.name || 'runner'}.`}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      preference(draftKey + ':job', '');
                      setJob(null);
                      setJobError('');
                    }}
                  >
                    Stop waiting
                  </Button>
                </div>
              )}
              {jobError && (
                <p className="runner-error" role="alert">
                  {jobError}
                </p>
              )}
            </div>
          </Card>

          <Card className="se-card">
            <div className="se-section-head">
              <span className="se-section-icon">
                <ListOrdered />
              </span>
              <h2>Milestone contract</h2>
            </div>
            <ContractEditor
              value={definition.contract}
              change={contract => patch({contract})}
              disabled={!editable || locked}
            />
          </Card>
        </div>

        <aside className="se-aside" aria-label="Scenario details">
          <Card className="se-card">
            <div className="se-section-head">
              <h2>Scenario details</h2>
            </div>
            <div className="se-details">
              {scenario && revision && (
                <Field label="Version">
                  <FieldSelect
                    value={revision.version}
                    onChange={e => {
                      window.location.hash = versionUrl(id, Number(e.target.value));
                    }}
                  >
                    {scenario.versions.map(v => (
                      <option key={v.version} value={v.version}>
                        v{v.version} · {v.published ? 'Published' : 'Draft'}
                      </option>
                    ))}
                  </FieldSelect>
                </Field>
              )}
              <dl>
                <div>
                  <dt>Target</dt>
                  <dd>{selectedTarget ? `${selectedTarget.name} (${selectedTarget.baseUrl})` : definition.targetId}</dd>
                </div>
                <div>
                  <dt>Author</dt>
                  <dd>{revision?.author || config.actor.name}</dd>
                </div>
                {revision && (
                  <div>
                    <dt>Saved</dt>
                    <dd>{displayTime(revision.created)}</dd>
                  </div>
                )}
                {revision?.publisher && (
                  <div>
                    <dt>Published by</dt>
                    <dd>{revision.publisher}</dd>
                  </div>
                )}
                <div>
                  <dt>Contract</dt>
                  <dd>
                    {definition.contract.milestones.length} milestones · {checksCount} checks
                  </dd>
                </div>
                <div>
                  <dt>Policy</dt>
                  <dd>{definition.contract.allowWriteActions ? 'Write & uploads allowed' : 'Read-only'}</dd>
                </div>
              </dl>
            </div>
            {revision && (
              <div className="se-related">
                <a href={'#/runs/' + id}>
                  <History />
                  Run history
                  <ArrowUpRight />
                </a>
                <button type="button" onClick={() => setDialog('source')}>
                  <Code2 />
                  Export contract (.mjs)
                  <ArrowUpRight />
                </button>
              </div>
            )}
          </Card>
        </aside>
      </div>

      {pair && (
        <PairRunner
          close={() => {
            setPair(false);
            devices.refresh();
          }}
        />
      )}

      <Dialog open={dialog !== null} onOpenChange={open => !open && setDialog(null)}>
        <DialogContent className={dialog === 'source' ? 'se-source-dialog' : ''}>
          <DialogHeader>
            <DialogTitle>
              {dialog === 'run-options'
                ? 'Run against preview or override URL'
                : dialog === 'source'
                  ? 'Scenario contract export'
                  : 'Discard unsaved changes?'}
            </DialogTitle>
            <DialogDescription>
              {dialog === 'run-options'
                ? 'Override the target baseUrl for this single trial (for example, a PR preview deployment).'
                : dialog === 'source'
                  ? `Scenario version ${revision?.version}`
                  : 'This restores the last saved version of this scenario.'}
            </DialogDescription>
          </DialogHeader>
          {dialog === 'run-options' ? (
            <form
              onSubmit={e => {
                e.preventDefault();
                void perform('run');
              }}
            >
              <Field label="Override Base URL (optional)">
                <Input
                  autoFocus
                  placeholder={selectedTarget?.baseUrl || 'https://pr-123.preview.example.com'}
                  value={overrideBaseUrl}
                  onChange={e => setOverrideBaseUrl(e.target.value)}
                />
              </Field>
              <DialogFooter className="mt-4">
                <Button type="button" variant="outline" onClick={() => setDialog(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={!canRun}>
                  <Play />
                  Start trial
                </Button>
              </DialogFooter>
            </form>
          ) : dialog === 'source' ? (
            <>
              <pre tabIndex={0}>{revision?.script}</pre>
              {!dirty && revision && (
                <DialogFooter>
                  <Button variant="outline" asChild>
                    <a href={revisionPath + '/script'}>
                      <Download />
                      Download .mjs
                    </a>
                  </Button>
                </DialogFooter>
              )}
            </>
          ) : (
            <DialogFooter>
              <Button variant="outline" onClick={() => setDialog(null)}>
                Cancel
              </Button>
              <Button
                onClick={() => {
                  writeDraft(draftKey, null);
                  const restored = editableDefinition(revision?.definition, defaultTargetId);
                  setDefinition(restored);
                  setTagsText((restored.tags || []).join(', '));
                  setDirty(false);
                  setDialog(null);
                }}
              >
                Discard changes
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
