import {createHash} from 'node:crypto';
import {QaError} from './errors.mjs';

export const milestoneModes = ['goal', 'navigate', 'reload'];
export const checkKinds = [
  'url_contains',
  'visible_text',
  'text_absent',
  'element_visible',
  'media_playable',
  'api_status',
];

const targetSlug = /^[a-z0-9][a-z0-9-]{1,62}$/;
const tagSlug = /^[a-z0-9][a-z0-9-]{0,31}$/;
const stepIdPattern = /^[a-z0-9][a-z0-9-]{0,31}$/;

function clean(value, field, max, required = true) {
  if (typeof value !== 'string') {
    if (!required && value == null) return '';
    throw new QaError(`${field} must be a string.`);
  }
  const trimmed = value.trim();
  if ((required && !trimmed) || trimmed.length > max) {
    throw new QaError(`${field} must be ${required ? 'non-empty and ' : ''}at most ${max} characters.`);
  }
  return trimmed;
}

export function normalizeCheck(input) {
  if (!input || typeof input !== 'object' || !checkKinds.includes(input.kind)) {
    throw new QaError('Choose a supported check kind.');
  }
  const label = clean(input.label, 'Check acceptance label', 300);
  const value = clean(input.value ?? '', 'Check expected value', 400, false);
  if (['url_contains', 'visible_text', 'text_absent', 'element_visible', 'api_status'].includes(input.kind) && !value) {
    throw new QaError(`Enter an expected value or selector for "${label}".`);
  }
  if (input.kind === 'api_status' && !value.startsWith('/')) {
    throw new QaError('API status check value must be a same-origin path starting with "/".');
  }
  return {
    kind: input.kind,
    label,
    value: input.kind === 'media_playable' && !value ? 'video, audio' : value,
  };
}

export function normalizeContract(input, {complete = false} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new QaError('Provide a scenario contract.');
  }
  const objective = clean(input.objective ?? '', 'Contract objective', 2000, complete);
  const allowWriteActions = Boolean(input.allowWriteActions);
  const maxActionsPerMilestone = input.maxActionsPerMilestone == null ? 6 : Number(input.maxActionsPerMilestone);
  if (!Number.isInteger(maxActionsPerMilestone) || maxActionsPerMilestone < 1 || maxActionsPerMilestone > 15) {
    throw new QaError('maxActionsPerMilestone must be an integer between 1 and 15.');
  }
  if (!Array.isArray(input.milestones) || input.milestones.length > 16) {
    throw new QaError('A contract supports up to 16 milestones.');
  }
  if (complete && !input.milestones.length) {
    throw new QaError('Add at least one milestone before running or publishing.');
  }

  const seenIds = new Set();
  const milestones = input.milestones.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new QaError(`Invalid milestone ${index + 1}.`);
    const id = clean(raw.id || `milestone-${index + 1}`, 'Milestone ID', 32);
    if (!stepIdPattern.test(id) || seenIds.has(id)) {
      throw new QaError('Milestone IDs must be unique lowercase slugs.');
    }
    seenIds.add(id);
    const title = clean(raw.title, `Milestone ${index + 1} title`, 180);
    const mode = raw.mode || 'goal';
    if (!milestoneModes.includes(mode)) {
      throw new QaError(`Choose goal, navigate, or reload for milestone "${title}".`);
    }
    const goal = mode === 'goal' ? clean(raw.goal, `Milestone "${title}" goal`, 800) : '';
    const path = mode === 'navigate' ? clean(raw.path, `Milestone "${title}" path`, 400) : '';
    if (mode === 'navigate' && !path.startsWith('/') && !path.startsWith('#')) {
      throw new QaError(`Milestone "${title}" navigation path must start with "/" or "#".`);
    }
    if (!Array.isArray(raw.checks) || raw.checks.length > 8 || (complete && !raw.checks.length)) {
      throw new QaError(`Milestone "${title}" must have 1 to 8 acceptance checks.`);
    }
    const checks = raw.checks.map(normalizeCheck);
    const captureScreenshot = raw.captureScreenshot !== false;
    return {
      id,
      title,
      mode,
      ...(mode === 'goal' ? {goal} : {}),
      ...(mode === 'navigate' ? {path} : {}),
      captureScreenshot,
      checks,
    };
  });

  return {
    objective,
    allowWriteActions,
    maxActionsPerMilestone,
    milestones,
  };
}

export function contractSteps(contract) {
  return contract.milestones.map(m => ({
    id: m.id,
    title: m.title,
    action: m.mode,
    actionTarget: m.mode === 'navigate' ? m.path : m.mode === 'goal' ? m.goal : 'Reload current page',
    captureScreenshot: m.captureScreenshot !== false,
    checks: m.checks.map(c => ({
      kind: c.kind,
      label: c.label,
      expected: c.value,
    })),
  }));
}

export function normalizeScenario(input, {complete = false} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new QaError('Enter a scenario definition.');
  }
  const title = clean(input.title, 'Scenario name', 160);
  const description = clean(input.description ?? '', 'Scenario description', 7000, complete);
  const role = clean(input.role || 'Operator', 'Business role', 70);
  const targetId = clean(input.targetId || 'default', 'Target ID', 63);
  if (!targetSlug.test(targetId)) {
    throw new QaError('Choose a valid target ID.');
  }

  const rawTags = Array.isArray(input.tags) ? input.tags : [];
  if (rawTags.length > 12) throw new QaError('Add at most 12 tags.');
  const tags = [...new Set(rawTags.map(t => clean(t, 'Tag', 32).toLowerCase()))];
  for (const tag of tags) {
    if (!tagSlug.test(tag)) throw new QaError(`Tag "${tag}" must use lowercase letters, digits, or hyphens.`);
  }

  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  if (rawQuestions.length > 12) throw new QaError('Add up to 12 open questions.');
  const questions = rawQuestions.map(q => clean(q, 'Open question', 400));
  if (complete && questions.length > 0) {
    throw new QaError('Resolve all open questions before running or publishing this scenario.');
  }

  const contract = normalizeContract(
    input.contract ?? {objective: '', allowWriteActions: false, milestones: []},
    {complete},
  );
  const steps = contractSteps(contract);

  return {
    schemaVersion: 2,
    targetId,
    title,
    role,
    description,
    tags,
    contract,
    steps,
    questions,
  };
}

export function exportContractSource(scenario) {
  return `// QA Workbench BYOA scenario contract (Ego Lite + Codex CLI)\nexport const scenario = ${JSON.stringify(scenario, null, 2)};\n`;
}

export function scenarioDigest(scenario) {
  const normalized = normalizeScenario(scenario);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
