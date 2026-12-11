import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {probeSingleAgent, runAgentDraft, runAgentTrial} from './agents.mjs';
import {runId} from './client.mjs';
import {egoProfiles} from './config.mjs';
import {createEgoBrowser} from './ego-browser.mjs';
import {
  finalizeRunSession,
  performHandoffAndWait,
  prepareRunTaskSpace,
  readActiveJob,
  remoteJobApi,
  writeActiveJob,
} from './job-session.mjs';
import {buildTrialAgentPrompt} from './skill.mjs';

export async function detectCapabilities(
  config,
  {probeAgent = probeSingleAgent, profiles = egoProfiles} = {},
) {
  const [agentInfo, available] = await Promise.all([
    probeAgent(config.agentId || 'claude', {agentCmd: config.agentCmd, agentLabel: config.agentLabel}),
    profiles(),
  ]);
  const profile = available?.find(p => p.id === config.profileId);
  const agentReady = agentInfo.status === 'ready' || agentInfo.status === 'external';
  return {
    agent: {
      id: agentInfo.id,
      label: agentInfo.label,
      status: agentInfo.status,
    },
    browser: profile ? 'ego' : 'unavailable',
    profileName: profile?.name || config.profileName,
    profileId: config.profileId,
    workspace: config.workspace,
    targetLogins: {},
    capabilities: {
      generate: agentReady,
      execute: agentReady && Boolean(profile),
    },
  };
}

export async function executeDaemonJob({
  request,
  instanceName = 'default',
  instanceDir,
  config,
  job,
  owner,
  signal,
  reportTargetLogin,
  generate = runAgentDraft,
  runTrial = runAgentTrial,
  browser = createEgoBrowser(signal),
  runnerBin = fileURLToPath(new URL('./cli.mjs', import.meta.url)),
}) {
  const id = runId(job.id);
  const remote = remoteJobApi(request, owner);

  if (job.kind === 'draft') {
    let definition;
    try {
      definition = await generate({agentConfig: config, brief: job.brief, signal});
    } catch (err) {
      signal.throwIfAborted();
      await remote.failDraft(
        id,
        err?.message || `Agent "${config.agentLabel}" could not generate a valid scenario contract.`,
      );
      return;
    }
    signal.throwIfAborted();
    await remote.submitDraft(id, definition);
    return;
  }

  let prepared;
  try {
    prepared = await prepareRunTaskSpace({
      job,
      config,
      remote,
      browser,
      reportTargetLogin,
    });
  } catch {
    return;
  }

  const sessionState = {
    kind: 'run',
    jobId: id,
    owner,
    agentId: config.agentId,
    agentLabel: config.agentLabel,
    targetId: job.targetId,
    target: job.targetConfig,
    definition: job.revision.definition,
    space: prepared.space,
    pageIdentity: prepared.pageIdentity,
    delegated: false,
    completedMilestones: {},
  };
  await writeActiveJob(instanceDir, sessionState);

  try {
    if (prepared.loginRequired) {
      const resumed = await performHandoffAndWait({
        state: sessionState,
        instanceDir,
        remote,
        browser,
        signal,
      });
      prepared.loginRequired = resumed.loginRequired;
    }

    await remote.event(id, {
      type: 'agent_started',
      actor: config.agentLabel || config.agentId || 'agent',
      message: `Launching ${config.agentLabel || config.agentId} to drive Ego Lite TaskSpace ${prepared.space.spaceId}.`,
    });

    const prompt = buildTrialAgentPrompt({
      job,
      spaceId: prepared.space.spaceId,
      loginRequired: prepared.loginRequired,
      fixtures: prepared.fixtures,
      instance: instanceName,
      runnerBin,
    });

    await runTrial({
      agentConfig: config,
      prompt,
      workspace: config.workspace,
      envVars: {
        QA_JOB_KIND: 'run',
        QA_JOB_ID: id,
        QA_TASKSPACE_ID: String(prepared.space.spaceId),
        QA_RUNNER_INSTANCE: instanceName,
        QA_RUNNER_BIN: runnerBin,
      },
      signal,
    });

    // If the spawned agent called `qa-runner job finish` itself, active-job.json is already cleared.
    const remaining = await readActiveJob(instanceDir);
    if (remaining && remaining.jobId === id) {
      await finalizeRunSession({
        state: remaining,
        instanceDir,
        remote,
        browser,
      });
    }
  } catch (err) {
    if (signal.aborted) return;
    const remaining = await readActiveJob(instanceDir).catch(() => null);
    if (remaining && remaining.jobId === id) {
      if (remaining.space && !remaining.delegated) {
        await browser('close', {
          runId: id,
          target: remaining.target,
          spaceId: remaining.space.spaceId,
          profileId: remaining.space.profileId,
        }).catch(() => {});
      }
      await remote
        .finish(id, 'infrastructure_error', {
          script: 'infrastructure_error',
          reason: err?.message || 'The local BYOA agent exited unexpectedly before finishing the trial.',
          evidenceComplete: false,
        })
        .catch(() => {});
      await writeActiveJob(instanceDir, null).catch(() => {});
    }
  }
}

export async function runDeviceLoop({
  request,
  device,
  instanceName = 'default',
  instanceDir,
  config,
  signal,
  once = false,
  id,
  print = console.log,
  capabilities = detectCapabilities,
  executeJob = executeDaemonJob,
}) {
  if (id !== undefined) runId(id);
  const owner = randomUUID();
  let capability = await capabilities(config);
  let lastDetection = Date.now();

  const publish = async () => {
    const info = await request('status', {data: capability});
    if (info.id !== device.id) throw new Error('Workbench returned a mismatched device identity.');
  };

  const reportTargetLogin = async (targetId, loginState) => {
    if (capability.targetLogins?.[targetId] !== loginState) {
      capability = {
        ...capability,
        targetLogins: {...capability.targetLogins, [targetId]: loginState},
      };
      await publish();
    }
  };

  await publish();
  print(
    'BYOA runner "%s" connected to %s. Agent: %s (%s). Ego Lite: %s.',
    device.name,
    device.origin,
    capability.agent.label,
    capability.agent.status,
    capability.browser === 'ego' ? capability.profileName : 'unavailable',
  );

  if (config.agentId === 'external') {
    print(
      'External Agent (Skill) mode active: heartbeat online. Run "qa-runner --instance %s skill" in your AI agent to claim and execute jobs.',
      instanceName,
    );
    try {
      while (!signal.aborted) {
        await delay(25_000, undefined, {signal}).catch(() => {});
        if (signal.aborted) break;
        const active = await readActiveJob(instanceDir).catch(() => null);
        if (!active) {
          capability = await capabilities(config);
          await publish().catch(() => {});
        }
      }
    } finally {
      return null;
    }
  }

  try {
    while (!signal.aborted) {
      try {
        if (Date.now() - lastDetection > 60_000) {
          const next = await capabilities(config);
          next.targetLogins = capability.targetLogins;
          capability = next;
          await publish();
          lastDetection = Date.now();
        }
        const {job} = await request('claim', {data: {owner, ...(id && {id})}, retry: true});
        if (!job) {
          if (once) return null;
        } else {
          if (id && job.id !== id) throw new Error('Workbench returned a different job than requested.');
          const lease = new AbortController();
          const active = AbortSignal.any([signal, lease.signal]);
          let beating = false;
          let renewed = Date.now();
          const heartbeat = setInterval(async () => {
            if (beating || active.aborted) return;
            beating = true;
            try {
              const response = await request('heartbeat', {data: {owner, id: job.id}});
              if (!response.owned) lease.abort();
              else renewed = Date.now();
            } catch {
              if (Date.now() - renewed > 45_000) lease.abort();
            } finally {
              beating = false;
            }
          }, 8000);

          print('Claimed %s %s (%s).', job.kind, runId(job.id), config.agentLabel);
          try {
            await executeJob({
              request,
              device,
              instanceName,
              instanceDir,
              config,
              job,
              owner,
              signal: active,
              reportTargetLogin,
            });
          } catch (error) {
            await request('disconnect', {data: {owner}}).catch(() => {});
            throw error;
          } finally {
            clearInterval(heartbeat);
          }
          if (once) return {id: job.id, kind: job.kind};
          continue;
        }
      } catch (error) {
        if (signal.aborted) break;
        if (once || error.status === 401 || error.status === 403) throw error;
        print('Runner polling interrupted: %s', error.message);
      }
      await delay(1500, undefined, {signal}).catch(() => {});
    }
  } finally {
    await request('disconnect', {data: {owner}}).catch(() => {});
  }
}
