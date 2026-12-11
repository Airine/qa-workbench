import {Plus, Trash2} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {Field, FieldSelect} from './FieldPrimitives';

export const checkKindLabels = {
  url_contains: 'URL contains path/query',
  visible_text: 'Visible text on screen',
  text_absent: 'Text is absent',
  element_visible: 'Element visible (CSS selector)',
  media_playable: 'Video / audio element is playable',
  api_status: 'Same-origin API GET returns HTTP 2xx',
} as const;

export const modeLabels = {
  goal: 'Agentic goal (BYOA Agent + Ego Lite)',
  navigate: 'Direct navigate to path',
  reload: 'Reload current page (persistence)',
} as const;

export type CheckKind = keyof typeof checkKindLabels;
export type MilestoneMode = keyof typeof modeLabels;

export type ContractCheck = {
  kind: CheckKind;
  label: string;
  value: string;
};

export type ContractMilestone = {
  id?: string;
  title: string;
  mode: MilestoneMode;
  goal?: string;
  path?: string;
  captureScreenshot?: boolean;
  checks: ContractCheck[];
};

export type ScenarioContract = {
  objective: string;
  allowWriteActions: boolean;
  maxActionsPerMilestone: number;
  milestones: ContractMilestone[];
};

export function emptyContract(): ScenarioContract {
  return {
    objective: '',
    allowWriteActions: false,
    maxActionsPerMilestone: 6,
    milestones: [],
  };
}

const newCheck = (): ContractCheck => ({kind: 'visible_text', label: '', value: ''});

const placeholderForCheck = (kind: CheckKind) => {
  switch (kind) {
    case 'url_contains':
      return '/vod/jobs';
    case 'visible_text':
      return 'Processing complete';
    case 'text_absent':
      return 'Failed to upload';
    case 'element_visible':
      return '[data-testid="player-ready"]';
    case 'media_playable':
      return 'video';
    case 'api_status':
      return '/api/health';
  }
};

export default function ContractEditor({
  value,
  change,
  disabled,
}: {
  value: ScenarioContract;
  change: (value: ScenarioContract) => void;
  disabled: boolean;
}) {
  function setMilestones(milestones: ContractMilestone[]) {
    change({...value, milestones});
  }
  function updateMilestone(index: number, fields: Partial<ContractMilestone>) {
    setMilestones(value.milestones.map((step, i) => (i === index ? {...step, ...fields} : step)));
  }

  return (
    <fieldset className="byoa-contract" disabled={disabled}>
      <Field label="Business objective" wide>
        <Textarea
          maxLength={2000}
          rows={2}
          placeholder="What business outcome should this trial prove?"
          value={value.objective}
          onChange={e => change({...value, objective: e.target.value})}
        />
      </Field>
      <div className="se-fields">
        <Field label="Interaction policy">
          <FieldSelect
            value={value.allowWriteActions ? 'write' : 'readonly'}
            onChange={e => change({...value, allowWriteActions: e.target.value === 'write'})}
          >
            <option value="readonly">Read-only navigation & checks</option>
            <option value="write">Allow inputs, selects & media uploads</option>
          </FieldSelect>
        </Field>
        <Field label="Max agent actions / milestone">
          <Input
            type="number"
            min={1}
            max={15}
            value={value.maxActionsPerMilestone}
            onChange={e =>
              change({
                ...value,
                maxActionsPerMilestone: Math.max(1, Math.min(15, Number(e.target.value) || 6)),
              })
            }
          />
        </Field>
      </div>

      {value.milestones.map((step, index) => {
        function setCheck(j: number, fields: Partial<ContractCheck>) {
          updateMilestone(index, {
            checks: step.checks.map((c, k) => (k === j ? {...c, ...fields} : c)),
          });
        }
        return (
          <section key={step.id || index} className="byoa-milestone" aria-label={'Milestone ' + (index + 1)}>
            <div className="byoa-line">
              <h3>Milestone {index + 1}</h3>
              {!disabled && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={'Remove milestone ' + (index + 1)}
                  onClick={() => setMilestones(value.milestones.filter((_, i) => i !== index))}
                >
                  <Trash2 />
                </Button>
              )}
            </div>
            <div className="se-fields">
              <Field label="Milestone title">
                <Input
                  maxLength={180}
                  placeholder="e.g. Upload MP4 clip and start Spanish dubbing"
                  value={step.title}
                  onChange={e => updateMilestone(index, {title: e.target.value})}
                />
              </Field>
              <Field label="Execution mode">
                <FieldSelect
                  value={step.mode}
                  onChange={e => {
                    const mode = e.target.value as MilestoneMode;
                    updateMilestone(index, {
                      mode,
                      ...(mode === 'navigate' && !step.path ? {path: '/'} : {}),
                    });
                  }}
                >
                  {Object.entries(modeLabels).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </FieldSelect>
              </Field>
              {step.mode === 'goal' && (
                <Field label="Agent goal for Ego Lite" wide>
                  <Textarea
                    rows={2}
                    maxLength={800}
                    placeholder="Describe what your BYOA agent should navigate to or interact with on the page."
                    value={step.goal || ''}
                    onChange={e => updateMilestone(index, {goal: e.target.value})}
                  />
                </Field>
              )}
              {step.mode === 'navigate' && (
                <Field label="Relative path" wide>
                  <Input
                    maxLength={400}
                    placeholder="/vod/library"
                    value={step.path || ''}
                    onChange={e => updateMilestone(index, {path: e.target.value})}
                  />
                </Field>
              )}
            </div>

            {step.checks.map((check, j) => (
              <div className="se-assertion" key={j}>
                <div className="byoa-line">
                  <h4>Check {j + 1}</h4>
                  {!disabled && (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={'Remove check ' + (j + 1)}
                      onClick={() =>
                        updateMilestone(index, {checks: step.checks.filter((_, k) => j !== k)})
                      }
                    >
                      <Trash2 />
                    </Button>
                  )}
                </div>
                <div className="se-fields">
                  <Field label="Acceptance criterion">
                    <Input
                      maxLength={300}
                      placeholder="e.g. Spanish dubbing job is listed"
                      value={check.label}
                      onChange={e => setCheck(j, {label: e.target.value})}
                    />
                  </Field>
                  <Field label="Check kind">
                    <FieldSelect
                      value={check.kind}
                      onChange={e => {
                        const kind = e.target.value as CheckKind;
                        setCheck(j, {kind, value: kind === 'media_playable' && !check.value ? 'video' : check.value});
                      }}
                    >
                      {Object.entries(checkKindLabels).map(([id, label]) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </FieldSelect>
                  </Field>
                  <Field label="Expected value / selector" wide>
                    <Input
                      maxLength={400}
                      placeholder={placeholderForCheck(check.kind)}
                      value={check.value}
                      onChange={e => setCheck(j, {value: e.target.value})}
                    />
                  </Field>
                </div>
              </div>
            ))}

            {!disabled && (
              <Button
                type="button"
                className="byoa-add"
                variant="outline"
                size="sm"
                disabled={step.checks.length >= 8}
                onClick={() => updateMilestone(index, {checks: [...step.checks, newCheck()]})}
              >
                <Plus />
                Add check
              </Button>
            )}
          </section>
        );
      })}

      {!disabled && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={value.milestones.length >= 16}
          onClick={() =>
            setMilestones([
              ...value.milestones,
              {title: '', mode: 'goal', goal: '', checks: [newCheck()]},
            ])
          }
        >
          <Plus />
          Add milestone
        </Button>
      )}
    </fieldset>
  );
}
