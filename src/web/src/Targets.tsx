import {useState} from 'react';
import {Globe, LoaderCircle, Pencil, Plus, Trash2} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Card} from '@/components/ui/card';
import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {api, type QaConfig, type TargetConfig} from '@/lib/api';
import {Field, FieldSelect} from './FieldPrimitives';

function blankTarget(): TargetConfig {
  return {
    id: '',
    name: '',
    description: '',
    baseUrl: 'https://',
    entryPath: '/',
    auth: {
      loginPaths: ['/login', '/signin', '/auth'],
      loginSelectors: ['input[type=password]', 'input[autocomplete=one-time-code]'],
      readySelector: 'main, [role=main], h1, body',
    },
    privacyMask: {
      mode: 'selectors',
      selectors: ['[data-qa-redact]'],
    },
    fixturesDir: '',
  };
}

export default function TargetsPage({
  targets,
  config,
  notify,
  onChange,
}: {
  targets: TargetConfig[];
  config: QaConfig;
  notify: (msg: string, err?: boolean) => void;
  onChange: () => void;
}) {
  const canEdit = config.actor.role === 'reviewer';
  const [editing, setEditing] = useState<{isNew: boolean; target: TargetConfig; loginPathsText: string; maskText: string} | null>(null);
  const [saving, setSaving] = useState(false);

  function openEditor(target?: TargetConfig) {
    const t = target ? structuredClone(target) : blankTarget();
    setEditing({
      isNew: !target,
      target: t,
      loginPathsText: (t.auth?.loginPaths || []).join(', '),
      maskText: (t.privacyMask?.selectors || []).join(', '),
    });
  }

  async function save() {
    if (!editing || saving) return;
    setSaving(true);
    try {
      const payload: TargetConfig = {
        ...editing.target,
        auth: {
          ...editing.target.auth,
          loginPaths: editing.loginPathsText
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
        },
        privacyMask: {
          ...editing.target.privacyMask,
          selectors: editing.maskText
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
        },
      };
      await api('/api/targets', payload);
      setEditing(null);
      onChange();
      notify(`Target "${payload.name}" saved.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Unable to save target.', true);
    } finally {
      setSaving(false);
    }
  }

  async function remove(target: TargetConfig) {
    try {
      await api(`/api/targets/${encodeURIComponent(target.id)}`, undefined, 'DELETE');
      onChange();
      notify(`Target "${target.name}" deleted.`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Unable to delete target.', true);
    }
  }

  return (
    <div className="qr-workspace">
      <header className="qr-page-head">
        <div>
          <h1>Targets</h1>
          <p>Configure web applications, origin sandboxes, login handoff detection, and allowed upload fixture folders.</p>
        </div>
        {canEdit && (
          <Button onClick={() => openEditor()}>
            <Plus />
            New target
          </Button>
        )}
      </header>

      <Card className="qr-panel qr-history">
        {targets.length ? (
          <div className="runner-table-scroll">
            <table className="qr-table runner-table">
              <thead>
                <tr>
                  <th scope="col">Target</th>
                  <th scope="col">Base URL</th>
                  <th scope="col">Entry & Auth</th>
                  <th scope="col">Fixtures</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {targets.map(t => (
                  <tr key={t.id}>
                    <td>
                      <span className="qr-run-name">
                        <strong>{t.name}</strong>
                        <small>
                          <code>{t.id}</code>
                          {t.description ? ` · ${t.description}` : ''}
                        </small>
                      </span>
                    </td>
                    <td>
                      <code>{t.baseUrl}</code>
                    </td>
                    <td>
                      <small>
                        Entry <code>{t.entryPath}</code> · Login paths:{' '}
                        <code>{t.auth.loginPaths.join(', ') || 'none'}</code>
                      </small>
                    </td>
                    <td>
                      <code>{t.fixturesDir || '—'}</code>
                    </td>
                    <td>
                      {canEdit && (
                        <div style={{display: 'flex', gap: 8, justifyContent: 'flex-end'}}>
                          <Button variant="outline" size="sm" onClick={() => openEditor(t)}>
                            <Pencil size={14} />
                            Edit
                          </Button>
                          {targets.length > 1 && (
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={`Delete ${t.name}`}
                              onClick={() => void remove(t)}
                            >
                              <Trash2 size={14} />
                            </Button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="qr-empty">
            <Globe />
            <h2>No targets configured</h2>
            <p>Add your first web application target to begin drafting BYOA scenarios.</p>
          </div>
        )}
      </Card>

      {editing && (
        <Dialog open onOpenChange={open => !open && !saving && setEditing(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{editing.isNew ? 'New web target' : `Edit ${editing.target.name}`}</DialogTitle>
              <DialogDescription>
                BYOA runners stay strictly inside the target origin sandbox and hand off to you in Ego Lite whenever login is detected.
              </DialogDescription>
            </DialogHeader>
            <form
              className="runner-dialog-form"
              onSubmit={e => {
                e.preventDefault();
                void save();
              }}
            >
              <div className="se-fields">
                <Field label="Target ID (slug)">
                  <Input
                    required
                    disabled={!editing.isNew}
                    placeholder="e.g. vod-staging"
                    maxLength={63}
                    value={editing.target.id}
                    onChange={e =>
                      setEditing({
                        ...editing,
                        target: {...editing.target, id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '')},
                      })
                    }
                  />
                </Field>
                <Field label="Display name">
                  <Input
                    required
                    placeholder="e.g. VOD Dubbing Studio"
                    maxLength={120}
                    value={editing.target.name}
                    onChange={e => setEditing({...editing, target: {...editing.target, name: e.target.value}})}
                  />
                </Field>
                <Field label="Base URL (HTTPS or loopback HTTP)" wide>
                  <Input
                    required
                    placeholder="https://staging.example.com"
                    value={editing.target.baseUrl}
                    onChange={e => setEditing({...editing, target: {...editing.target, baseUrl: e.target.value}})}
                  />
                </Field>
                <Field label="Entry path">
                  <Input
                    required
                    placeholder="/vod"
                    value={editing.target.entryPath}
                    onChange={e => setEditing({...editing, target: {...editing.target, entryPath: e.target.value}})}
                  />
                </Field>
                <Field label="Fixtures folder on runner (optional)">
                  <Input
                    placeholder="./test-media"
                    value={editing.target.fixturesDir || ''}
                    onChange={e => setEditing({...editing, target: {...editing.target, fixturesDir: e.target.value}})}
                  />
                </Field>
                <Field label="Login URL paths (comma-separated)" wide>
                  <Input
                    placeholder="/login, /signin, /auth"
                    value={editing.loginPathsText}
                    onChange={e => setEditing({...editing, loginPathsText: e.target.value})}
                  />
                </Field>
                <Field label="Screenshot privacy mask mode">
                  <FieldSelect
                    value={editing.target.privacyMask.mode}
                    onChange={e =>
                      setEditing({
                        ...editing,
                        target: {
                          ...editing.target,
                          privacyMask: {
                            ...editing.target.privacyMask,
                            mode: e.target.value as 'none' | 'selectors',
                          },
                        },
                      })
                    }
                  >
                    <option value="selectors">Redact matching CSS selectors</option>
                    <option value="none">Mask password fields only</option>
                  </FieldSelect>
                </Field>
                <Field label="Redacted CSS selectors (comma-separated)">
                  <Input
                    placeholder="[data-qa-redact], .user-email"
                    value={editing.maskText}
                    onChange={e => setEditing({...editing, maskText: e.target.value})}
                  />
                </Field>
                <Field label="Description (optional)" wide>
                  <Textarea
                    rows={2}
                    maxLength={1000}
                    value={editing.target.description || ''}
                    onChange={e => setEditing({...editing, target: {...editing.target, description: e.target.value}})}
                  />
                </Field>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={saving} onClick={() => setEditing(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={saving}>
                  {saving && <LoaderCircle className="animate-spin" />}
                  Save target
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
