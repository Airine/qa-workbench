export interface Actor {
  name: string;
  login: string;
  avatarUrl?: string | null;
  role: 'reviewer' | 'editor';
  authMode: 'github' | 'local';
}

export interface AuthStatus {
  authenticated: boolean;
  oauthEnabled: boolean;
  setupAvailable?: boolean;
  actor: Actor | null;
}

export interface QaConfig {
  actor: Actor;
  local: boolean;
  oauthEnabled: boolean;
  githubChecksEnabled: boolean;
  ciTokenConfigured: boolean;
  milestoneModes: string[];
  checkKinds: string[];
}

export interface TargetConfig {
  id: string;
  name: string;
  description?: string;
  baseUrl: string;
  allowedOrigins?: string[];
  entryPath: string;
  auth: {
    loginPaths: string[];
    loginSelectors: string[];
    readySelector: string;
    identityProbe?: {path: string; actorField: string; tenantField?: string} | null;
  };
  routes?: Record<string, {path: string; label: string}>;
  privacyMask: {
    mode: 'none' | 'selectors';
    selectors: string[];
  };
  fixturesDir?: string;
  created?: string;
  updated?: string;
}

export interface ScenarioSummary {
  id: string;
  targetId: string;
  title: string;
  role: string;
  description: string;
  tags: string[];
  updated: string;
  step_count: number;
  version: number;
  archived: number;
  published_version: number | null;
}

export interface GithubRef {
  owner: string;
  repo: string;
  sha: string;
  prNumber?: number | null;
  checkName?: string;
}

export interface RunSummary {
  id: string;
  scenario_id: string;
  targetId: string;
  overrideBaseUrl?: string | null;
  suiteId?: string | null;
  title: string;
  version: number;
  status: string;
  created: string;
  started: string | null;
  finished: string | null;
  app_build: string | null;
  build?: string | null;
  runnerId?: string | null;
  runnerName?: string | null;
  github?: GithubRef | null;
  checkRunId?: number | null;
}

export interface RunEvent {
  seq: number;
  created: string;
  actor: string;
  type: string;
  message: string;
  handoffId?: string;
  profileId?: string;
  stepId?: string;
}

export interface RegisteredRunner {
  id: string;
  name: string;
  online: boolean;
  lastSeen: string | null;
  agent?: {
    id: string | null;
    label: string | null;
    status: 'ready' | 'signed_out' | 'unavailable' | 'external';
  };
  browser?: 'ego' | 'unavailable';
  profileId?: string | null;
  profileName?: string | null;
  targetLogins?: Record<string, 'signed_in' | 'signed_out' | 'unknown'>;
  workspace?: string;
  capabilities?: {generate: boolean; execute: boolean};
}

export function activeRun(status: string) {
  return ['queued', 'running', 'waiting_for_human'].includes(status);
}

export async function api<T>(path: string, payload?: unknown, method?: string): Promise<T> {
  const options =
    payload === undefined && !method
      ? undefined
      : {
          method: method || 'POST',
          headers: payload !== undefined ? {'Content-Type': 'application/json'} : undefined,
          body: payload !== undefined ? JSON.stringify(payload) : undefined,
        };
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Request returned HTTP ${response.status}.`);
  }
  return response.json();
}

const statusNames: Record<string, string> = {
  waiting_for_human: 'Waiting for human',
  needs_review: 'Needs review',
  infrastructure_error: 'Runner error',
  insufficient: 'Insufficient evidence',
};

export function statusLabel(status: string) {
  return statusNames[status] || status.replaceAll('_', ' ').replace(/^./, first => first.toUpperCase());
}

export function scenarioStatus(scenario: ScenarioSummary) {
  return scenario.archived ? 'archived' : scenario.version === scenario.published_version ? 'published' : 'draft';
}

export function displayTime(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
