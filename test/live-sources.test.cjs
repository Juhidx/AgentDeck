const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, readFile, rename, rm, stat, symlink, utimes, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { dismissibleAt } = require('../dist/shared/sessions');
const { liveWorkerTree } = require('../dist/shared/live-tree');
const { readAlerts } = require('../dist/runtime/alerts/store');
const { eventChangePath, storeEvent } = require('../dist/runtime/event-store');
const { readRelayLogTails } = require('../dist/runtime/relay/job-logs');
const { AntigravitySubagentReader } = require('../dist/runtime/sources/antigravity-transcripts');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { eventually } = require('./helpers/fixture.cjs');
const { cli, tempHome, runCli, activityPanel, hook, manualClock } = require('./helpers/activity.cjs');

test('Relay discovers both Fleet metadata layouts across workspaces without exposing raw metadata', async t => {
  const { home, env } = await tempHome(t);
  const directory = join(env.FLEET_DIR, 'jobs');
  await mkdir(directory, { recursive: true });
  const started = Date.now() - 10_000;
  const installJob = async (label, id, fields, legacy = false) => {
    const workdir = join(home, 'private parent', label);
    const store = join(workdir, '.worker-state', 'durable-jobs');
    const durableRunDir = join(store, 'runs', id);
    const metadata = legacy ? join(store, 'jobs', `${id}.json`) : join(durableRunDir, 'meta.json');
    await mkdir(legacy ? join(store, 'jobs') : durableRunDir, { recursive: true });
    const record = { id, created_at: started, prompt: 'private prompt', token: 'private token', ...fields };
    const pointer = { jobId: id, workdir, durableRunDir, parentProvider: 'codex', parentSessionId: 'private-session' };
    await writeFile(metadata, JSON.stringify(record));
    await writeFile(join(directory, `${id}.json`), JSON.stringify(pointer));
    return { metadata, pointer, record };
  };
  const runningId = 'c'.repeat(16);
  const legacyId = 'a'.repeat(16);
  const current = await installJob('Current workspace', runningId, { agent: 'agy', status: 'running', timeout_seconds: 0,
    runner: { heartbeat_at: started + 3000 }, quiescence: { state: 'active', containment: 'windows_job_object_no_breakaway' } });
  await installJob('Legacy workspace', legacyId, { agent: 'kimi', status: 'completed', finished_at: started + 2000,
    quiescence: { state: 'verified_stopped', method: 'posix_tree_and_pgid', containment: 'posix_process_group',
      reason: 'private process snapshot' } }, true);
  await installJob('Another workspace', 'b'.repeat(16), { agent: 'shell', status: 'running' });
  await writeFile(join(directory, 'ordinary.json'), JSON.stringify({ id: 'ordinary', agent: 'codex', state: 'running' }));
  const invalid = 'd'.repeat(16);
  await writeFile(join(directory, `${invalid}.json`), JSON.stringify({ ...current.pointer, jobId: invalid }));
  const reader = new FleetJobReader(env.FLEET_DIR);
  const rows = await reader.readRelayJobs();
  assert.deepEqual(rows.map(row => [row.jobId, row.provider, row.workdirLabel, row.status]), [
    [runningId, 'antigravity', 'Current workspace', 'running'],
    [legacyId, 'kimi', 'Legacy workspace', 'completed'],
  ]);
  assert.equal(rows[0].timeoutSeconds, 0);
  assert.equal(rows[0].parentProvider, 'codex');
  assert.equal(rows[0].lastHeartbeatAt, new Date(started + 3000).toISOString());
  assert.equal(rows[0].supervisor, 'windows-job-object');
  assert.deepEqual(rows[0].quiescence, { state: 'active' });
  assert.equal(rows[1].timeoutSeconds, undefined);
  assert.deepEqual(rows[1].quiescence, { state: 'verified_stopped', scope: 'process_group' });
  assert.doesNotMatch(JSON.stringify(rows), /private|durableRunDir|parentSessionId/);
  await writeFile(current.metadata, JSON.stringify({ ...current.record, status: 'failed', finished_at: started + 4000,
    quiescence: { state: 'verified_stopped', containment: 'windows_uncontained_snapshot' } }));
  const [failed] = await reader.readRelayJobs();
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.quiescence, { state: 'unverified' });
});

test('Relay panel refuses old actions when the Fleet pointer moves after the card is published', async t => {
  const { home, env } = await tempHome(t);
  const messages = [];
  const clock = manualClock();
  const panel = activityPanel(t, env, message => messages.push(message), undefined, undefined, clock);
  const jobId = 'c'.repeat(16);
  const jobs = join(env.FLEET_DIR, 'jobs');
  await mkdir(jobs, { recursive: true });
  const pointer = join(jobs, `${jobId}.json`);
  const publish = async (label, status = 'running', worker) => {
    const workdir = join(home, label, 'Fixture workspace');
    const durableRunDir = join(workdir, '.worker-state', 'durable-jobs', 'runs', jobId);
    await mkdir(durableRunDir, { recursive: true });
    await writeFile(join(durableRunDir, 'meta.json'), JSON.stringify({
      id: jobId, owner: 'agentdeck-relay-v1', agent: 'codex', status, created_at: clock.now(),
      ...(status === 'failed' && {
        finished_at: clock.now(), runner: { pid: process.pid }, worker, quiescence: { state: 'unknown' },
      }),
    }));
    await writeFile(pointer, JSON.stringify({ jobId, workdir, durableRunDir }));
    return join(durableRunDir, 'stop');
  };
  const original = await publish('Original');
  panel.selectTab('relay');
  panel.setVisible(true);
  const first = await eventually(() => messages.find(message => message.type === 'relay:update'));
  assert.equal(first.jobs[0].canCancel, true);
  assert.equal(first.jobs[0].recoverId, undefined);
  assert.doesNotMatch(JSON.stringify(first), /Original|durableRunDir|cancelWorkspace/);
  const { logsId } = first.jobs[0];
  const logsTarget = await panel.relayLogsTarget(jobId, logsId);
  assert.equal(logsTarget.jobId, jobId);
  assert.deepEqual(await readRelayLogTails(logsTarget), []);
  const stdout = join(original, '..', 'stdout.log');
  const basic = Buffer.from('fixture:private').toString('base64');
  await writeFile(stdout, [
    '-----BEGIN PGP PRIVATE KEY BLOCK-----', 'x'.repeat(17_000), 'private clipped key material',
    '-----END PGP PRIVATE KEY BLOCK-----',
    `Authorization: Basic ${basic}`,
    'https://fixture:password@example.test/path',
    `ASIA${'X'.repeat(16)} npm_${'x'.repeat(16)} glpat-${'x'.repeat(16)} hf_${'x'.repeat(16)}`,
    'Basic guidance remains readable.',
  ].join('\n'));
  const [tail] = await readRelayLogTails(logsTarget);
  assert.equal(tail.clipped, true);
  assert.deepEqual(tail.text.split('\n'), [
    '[redacted]', 'Authorization: [redacted]', 'https://[redacted]@example.test/path',
    '[redacted] [redacted] [redacted] [redacted]', 'Basic guidance remains readable.',
  ]);
  await assert.rejects(readRelayLogTails({ ...logsTarget, provider: 'claude' }), /No AgentDeck Relay job matches/);
  assert.equal(await readRelayLogTails({ ...logsTarget, startedAt: new Date(0).toISOString() }), undefined);
  const logPath = join(original, '..', 'stderr.log');
  await mkdir(logPath);
  await assert.rejects(readRelayLogTails(logsTarget), /Expected a regular file/);
  const replacement = await publish('Replacement');
  assert.equal(await panel.relayLogsTarget(jobId, logsId), undefined);
  const originalCancelId = first.jobs[0].cancelId;
  assert.match(originalCancelId, /^[0-9a-f]{16}$/);
  await panel.cancelRelayJob(jobId, originalCancelId, message => messages.push(message));
  assert.equal(messages.find(message => message.type === 'relay:cancelResult').outcome, 'unavailable');
  const refreshed = await eventually(() => messages.findLast(message =>
    message.type === 'relay:update' && message.jobs?.[0]?.cancelId !== originalCancelId));
  assert.match(refreshed.jobs[0].cancelId, /^[0-9a-f]{16}$/);
  assert.notEqual(refreshed.jobs[0].logsId, logsId);
  await panel.cancelRelayJob(jobId, originalCancelId, message => messages.push(message));
  assert.equal(messages.findLast(message => message.type === 'relay:cancelResult').outcome, 'unavailable');
  for (const path of [original, replacement]) await assert.rejects(readFile(path), { code: 'ENOENT' });

  const stageId = 'a'.repeat(16);
  const workspace = join(home, 'Replacement', 'Fixture workspace');
  const stage = join(workspace, '.worker-state', 'agentdeck-workspaces', stageId);
  await mkdir(stage, { recursive: true });
  await writeFile(join(stage, 'stage.json'), JSON.stringify({
    kind: 'agentdeck-relay-stage', version: 1, id: stageId, job_id: jobId,
  }));
  await writeFile(join(replacement, '..', 'meta.json'), JSON.stringify({
    id: jobId, owner: 'agentdeck-relay-v1', agent: 'codex', status: 'cancelled', created_at: clock.now(),
    finished_at: clock.now(), stage_id: stageId, quiescence: { state: 'verified_stopped', scope: 'not_launched' },
  }));
  await panel.refreshRelayJobs();
  const { reviewId } = await eventually(() => messages.findLast(message =>
    message.type === 'relay:update' && message.jobs?.[0]?.reviewId)?.jobs[0]);
  assert.match(reviewId, /^[0-9a-f]{16}$/);
  assert.equal(await panel.relayReviewTarget(jobId, reviewId, 'review'), undefined);
  assert.equal(await panel.relayReviewTarget(jobId, reviewId, 'apply'), undefined);
  const target = await panel.relayReviewTarget(jobId, reviewId, 'abandon');
  assert.equal(target.jobId, jobId);
  assert.equal(target.stageId, stageId);
  await publish('Redirected');
  assert.equal(await panel.relayReviewTarget(jobId, reviewId, 'abandon'), undefined);

  await publish('Failed before worker launch', 'failed');
  await panel.refreshRelayJobs();
  const workerless = messages.findLast(message => message.type === 'relay:update').jobs[0];
  assert.equal(workerless.status, 'failed');
  assert.equal(workerless.recoverId, undefined);
  const worker = { pid: process.pid };
  await publish('Failed original', 'failed', worker);
  await panel.refreshRelayJobs();
  const { recoverId } = await eventually(() => messages.findLast(message =>
    message.type === 'relay:update' && message.jobs?.[0]?.recoverId)?.jobs[0]);
  assert.match(recoverId, /^[0-9a-f]{16}$/);
  const recover = id => panel.recoverRelayJob(jobId, id, message => messages.push(message));
  const outcome = () => messages.findLast(message => message.type === 'relay:recoverResult').outcome;
  await recover(recoverId);
  assert.equal(outcome(), 'blocked');
  await publish('Failed replacement', 'failed', worker);
  await recover(recoverId);
  assert.equal(outcome(), 'unavailable');
  const newRecoverId = await eventually(() => {
    const id = messages.findLast(message => message.type === 'relay:update')?.jobs?.[0]?.recoverId;
    return id !== recoverId && id;
  });
  assert.match(newRecoverId, /^[0-9a-f]{16}$/);
});

test('Fleet snapshots stay read-only and refresh Live without an AgentDeck hook event', async t => {
  const { home, env } = await tempHome(t);
  const messages = [];
  const clock = manualClock();
  const panel = activityPanel(t, env, message => messages.push(message), undefined, undefined, clock);
  const jobs = join(env.FLEET_DIR, 'jobs');
  await mkdir(jobs, { recursive: true });
  const path = join(jobs, 'build.json');
  const started = Math.floor(Date.now() / 1000) - 30;
  const build = { id: 'build', agent: 'shell', state: 'running', started, beat: started + 20,
    step: 2, total: 4, title: 'private prompt', note: 'private command', cwd: 'C:\\private\\Dashboard' };
  const bytes = JSON.stringify(build);
  await Promise.all([
    writeFile(path, bytes),
    writeFile(join(jobs, 'relay.json'), JSON.stringify({ ...build, id: 'relay', agent: 'AGY', state: 'failed',
      cwd: 'https://example.test/Private' })),
    writeFile(join(jobs, 'retired.json'), JSON.stringify({ ...build, id: 'retired', state: 'done', started: 100, beat: 101 })),
    writeFile(join(jobs, 'broken.json'), '{'),
    writeFile(join(jobs, 'wrong-id.json'), bytes),
  ]);
  const rows = runCli(env, 'sessions');
  assert.deepEqual(rows.map(row => [row.sessionId, row.provider, row.source, row.status]), [
    ['fleet:build', 'shell', 'shell', 'active'], ['fleet:relay', 'antigravity', 'fleet', 'failed'],
  ]);
  assert.equal(rows[0].projectLabel, 'Dashboard');
  assert.equal(rows[1].projectLabel, undefined);
  assert.deepEqual(rows[0].progress, { step: 2, total: 4 });
  assert.equal(rows[0].heartbeatAt, new Date(build.beat * 1000).toISOString());
  const day = 24 * 60 * 60 * 1000;
  assert.equal(dismissibleAt({ ...rows[0], last: { ...rows[0].last, occurredAt: new Date(Date.now() - 2 * day).toISOString() } }),
    Date.parse(rows[0].heartbeatAt) + day);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.equal(await readFile(path, 'utf8'), bytes);
  panel.selectTab('live');
  panel.setVisible(true);
  await eventually(() => messages.find(message => message.type === 'live:update' && message.rows[0]?.status === 'active'));
  const tokenPath = eventChangePath(home);
  await assert.rejects(stat(tokenPath), { code: 'ENOENT' });
  const finished = JSON.stringify({ ...build, state: 'done', step: 4, beat: started + 21 });
  panel.selectTab('alerts');
  await writeFile(path, finished);
  await clock.advance(10_000);
  await eventually(() => messages.find(message => message.type === 'live:update' && message.rows[0]?.status === 'finished'));
  await assert.rejects(stat(tokenPath), { code: 'ENOENT' });
  assert.equal(await readFile(path, 'utf8'), finished);
  panel.selectTab('live');
  const completed = messages.findLast(message => message.type === 'live:update').rows[0];
  await panel.dismissRow({ provider: completed.provider, sessionId: completed.sessionId,
    lastOccurredAt: completed.last.occurredAt });
  assert.ok(!runCli(env, 'sessions').some(row => row.sessionId === 'fleet:build'));
  assert.equal(await readFile(path, 'utf8'), finished);
  await writeFile(path, JSON.stringify({ ...build, started: started + 22, beat: started + 23 }));
  await clock.advance(3000);
  await eventually(() => messages.findLast(message => message.type === 'live:update').rows
    .some(row => row.sessionId === 'fleet:build' && row.status === 'active'));
});

test('Live follows durable Fleet pointers to in-workspace job metadata and ignores unsafe pointers', async t => {
  const { home, env } = await tempHome(t);
  const jobs = join(env.FLEET_DIR, 'jobs');
  const project = join(home, 'Fixture workspace');
  const store = join(project, '.worker-state', 'durable-jobs');
  const id = 'a'.repeat(16);
  const run = join(store, 'runs', id);
  const outside = join(home, 'outside');
  const created = Date.now() - 15_000;
  const heartbeat = created + 500;
  const record = { id, agent: 'codex', status: 'running', created_at: created, runner: { heartbeat_at: heartbeat },
    extra: 'private prompt', working_directory: project };
  await Promise.all([jobs, run, outside, join(store, 'jobs')].map(path => mkdir(path, { recursive: true })));
  const pointer = fields => JSON.stringify({ jobId: id, workdir: project, durableRunDir: run, ...fields });
  const pointerPath = join(jobs, `${id}.json`);
  const legacyMeta = join(store, 'jobs', `${id}.json`);
  await writeFile(pointerPath, pointer());
  await writeFile(legacyMeta, JSON.stringify(record));
  await writeFile(join(run, 'meta.json'), JSON.stringify({ ...record, status: 'queued' }));

  const externalId = 'b'.repeat(16);
  const linkedId = 'c'.repeat(16);
  const brokenId = 'd'.repeat(16);
  const oldId = 'e'.repeat(16);
  const oldRun = join(store, 'runs', oldId);
  await mkdir(oldRun);
  await symlink(outside, join(store, 'runs', linkedId), process.platform === 'win32' ? 'junction' : 'dir');
  await Promise.all([
    writeFile(join(jobs, `${externalId}.json`), pointer({ jobId: externalId, durableRunDir: outside })),
    writeFile(join(jobs, `${linkedId}.json`), pointer({ jobId: linkedId, durableRunDir: join(store, 'runs', linkedId) })),
    writeFile(join(jobs, `${brokenId}.json`), pointer({ jobId: brokenId, durableRunDir: join(store, 'runs', brokenId) })),
    writeFile(join(jobs, `${oldId}.json`), pointer({ jobId: oldId, durableRunDir: oldRun })),
    writeFile(join(outside, 'meta.json'), JSON.stringify({ ...record, id: linkedId })),
    writeFile(join(oldRun, 'meta.json'), JSON.stringify({ ...record, id: oldId, status: 'completed', created_at: 1000, finished_at: 2000 })),
  ]);
  const rows = runCli(env, 'sessions');
  assert.deepEqual(rows.map(row => [row.sessionId, row.status]), [[`fleet:${id}`, 'active']]);
  assert.equal(rows[0].projectLabel, 'Fixture workspace');
  assert.equal(rows[0].last.occurredAt, new Date(heartbeat).toISOString());
  assert.doesNotMatch(JSON.stringify(rows), /private|\.worker-state/);

  const finished = created + 1000;
  const finalBytes = JSON.stringify({ ...record, status: 'completed', finished_at: finished });
  const { FleetJobReader } = require('../dist/runtime/sources/fleet');
  const reader = new FleetJobReader(env.FLEET_DIR);
  assert.deepEqual(await reader.read(), rows);
  await rm(legacyMeta);
  await writeFile(join(run, 'meta.json'), finalBytes);
  const completed = await reader.read();
  assert.deepEqual(completed.map(row => [row.sessionId, row.status]), [[`fleet:${id}`, 'finished']]);
  assert.equal(completed[0].last.occurredAt, new Date(finished).toISOString());
  assert.equal(await readFile(pointerPath, 'utf8'), pointer());
  assert.equal(await readFile(join(run, 'meta.json'), 'utf8'), finalBytes);
});

test('Live merges verified Relay jobs and detaches ongoing workers when a parent stops or is dismissed', async t => {
  const { home, env } = await tempHome(t);
  const { dismissSession } = require('../dist/runtime/live');
  const jobs = join(env.FLEET_DIR, 'jobs');
  const project = join(home, 'Relay fixture');
  const workerId = 'c'.repeat(16);
  const chainedId = 'd'.repeat(16);
  const created = Date.now() - 15_000;
  await mkdir(jobs, { recursive: true });

  async function publish(id, agent, lineage) {
    const durableRunDir = join(project, '.worker-state', 'durable-jobs', 'runs', id);
    await mkdir(durableRunDir, { recursive: true });
    const metadata = { id, agent, created_at: created, runner: { heartbeat_at: created + 1000 }, step: 2, total: 4 };
    const metadataPath = join(durableRunDir, 'meta.json');
    await writeFile(metadataPath, JSON.stringify({ ...metadata, status: 'running' }));
    await writeFile(join(jobs, `${id}.json`), JSON.stringify({ jobId: id, workdir: project, durableRunDir, ...lineage }));
    return () => writeFile(metadataPath, JSON.stringify({ ...metadata, status: 'completed', finished_at: Date.now() }));
  }

  const parent = { parentProvider: 'claude', parentSessionId: 'driver' };
  const finishWorker = await publish(workerId, 'agy', parent);
  await publish(chainedId, 'kimi', { ...parent, parentJobId: workerId });
  const driver = { session_id: 'driver' };
  await hook(cli, env, 'claude', { ...driver, hook_event_name: 'UserPromptSubmit' });
  const worker = { conversationId: 'agy-worker', hookEventName: 'Stop', fullyIdle: true };
  const workerHook = spawnSync(process.execPath, [cli, 'hook', 'antigravity', 'Stop'], {
    env: { ...env, AGENTDECK_RELAY_JOB_ID: workerId }, encoding: 'utf8', input: JSON.stringify(worker), timeout: 8000,
  });
  assert.ifError(workerHook.error);
  assert.equal(workerHook.status, 0, workerHook.stderr);
  await hook(cli, { ...env, AGENTDECK_RELAY_JOB_ID: workerId }, 'codex', {
    hook_event_name: 'UserPromptSubmit', session_id: 'independent-codex', cwd: project,
  });

  const sessions = () => runCli(env, 'sessions');
  const get = (rows, id) => rows.find(row => row.sessionId === id);
  const live = sessions();
  assert.equal(live.length, 4);
  const merged = get(live, 'agy-worker');
  assert.equal(merged.relayJobId, workerId);
  assert.equal(merged.parentProvider, 'claude');
  assert.equal(merged.parentSessionId, 'driver');
  assert.equal(merged.detachedFromParent, undefined);
  assert.equal(merged.status, 'active');
  assert.equal(merged.last.sourceEvent, 'Stop');
  assert.deepEqual(merged.progress, { step: 2, total: 4 });
  assert.equal(get(live, `fleet:${chainedId}`).parentSessionId, 'agy-worker');
  assert.equal(get(live, `fleet:${chainedId}`).parentProvider, 'antigravity');
  assert.equal(get(live, 'independent-codex').parentSessionId, undefined);
  assert.equal(get(live, 'independent-codex').relayJobId, undefined);
  assert.doesNotMatch(JSON.stringify(await readAlerts(home)), /relayJobId/);

  await hook(cli, env, 'claude', { ...driver, hook_event_name: 'Stop' });
  const stopped = sessions();
  const finishedDriver = get(stopped, 'driver');
  assert.equal(finishedDriver.status, 'finished');
  assert.equal(get(stopped, 'agy-worker').detachedFromParent, true);
  const detachedWorker = liveWorkerTree(stopped).find(node => node.key === 'antigravity:agy-worker');
  assert.deepEqual(detachedWorker?.children.map(node => node.key), [`kimi:fleet:${chainedId}`]);
  await dismissSession(finishedDriver, home);
  const detached = sessions();
  assert.equal(get(detached, 'driver'), undefined);
  assert.equal(get(detached, 'agy-worker').detachedFromParent, true);
  assert.equal(get(detached, `fleet:${chainedId}`).detachedFromParent, undefined);

  await finishWorker();
  const complete = get(sessions(), 'agy-worker');
  assert.equal(complete.status, 'finished');
  assert.equal(complete.last.sourceEvent, 'FleetDone');
  assert.equal(get(sessions(), `fleet:${chainedId}`).detachedFromParent, true);
  await dismissSession(complete, home);
  const survivor = get(sessions(), `fleet:${chainedId}`);
  assert.equal(survivor.detachedFromParent, true);
  await rm(join(jobs, `${workerId}.json`));
  assert.equal(get(sessions(), 'agy-worker'), undefined);
  await storeEvent({ provider: 'antigravity', sessionId: 'agy-worker', sourceEvent: 'PreInvocation',
    kind: 'agent.active', startsTurn: true, occurredAt: new Date(Date.parse(complete.last.occurredAt) + 10_000).toISOString() }, home);
  assert.equal(get(sessions(), 'agy-worker').status, 'active');
});

test('Codex forks preserve child identity, recover verified parents and reconcile hook rows', async t => {
  const { home, env } = await tempHome(t);
  const at = Date.now();
  const time = offset => new Date(at + offset).toISOString();
  const directory = join(env.CODEX_HOME, 'sessions', '2026', '12', '02');
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'rollout-2026-12-02T10-00-00-child.jsonl');
  const fork = [
    { type: 'session_meta', ordinal: 0, timestamp: time(0), payload: { id: 'child', session_id: 'parent',
      source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } } },
    { type: 'session_meta', ordinal: 1, timestamp: time(-1000), payload: { id: 'parent', source: 'vscode' } },
    { type: 'event_msg', ordinal: 2, timestamp: time(-500), payload: { type: 'task_complete', last_agent_message: 'private parent output' } },
    { type: 'event_msg', ordinal: 3, timestamp: time(1000), payload: { type: 'task_started' } },
  ];
  await writeFile(path, fork.map(record => JSON.stringify(record)).join('\n') + '\n');
  const writeRoot = (filenameId, headerId) => writeFile(join(directory, `rollout-2026-12-02T09-00-00-${filenameId}.jsonl`), [
    { type: 'session_meta', ordinal: 0, timestamp: time(-1000), payload: { id: headerId, source: 'vscode' } },
    { type: 'event_msg', timestamp: time(-500), payload: { type: 'task_started' } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  await writeRoot('peer', 'peer');
  await writeRoot('parent', 'wrong-id');
  assert.deepEqual(runCli(env, 'sessions').map(row => row.sessionId), ['child']);

  await writeRoot('parent', 'parent');
  const discovered = runCli(env, 'sessions');
  assert.deepEqual(discovered.map(row => [row.sessionId, row.parentSessionId, row.status]), [
    ['child', 'parent', 'active'], ['parent', undefined, 'active'],
  ]);
  assert.deepEqual(discovered.map(row => row.source), ['rollout', 'rollout']);

  const hook = { provider: 'codex', sessionId: 'parent', sourceEvent: 'UserPromptSubmit', kind: 'agent.active', occurredAt: time(0) };
  await storeEvent(hook, home);
  await storeEvent({ ...hook, sessionId: 'child', sourceEvent: 'SubagentStart', kind: 'session.started',
    parentSessionId: 'parent', occurredAt: time(1500) }, home);
  const running = runCli(env, 'sessions');
  assert.equal(running.length, 2);
  assert.equal(running[0].last.occurredAt, time(1500));
  assert.equal(running[1].last.sourceEvent, 'UserPromptSubmit');
  await writeFile(path, [...fork, { type: 'event_msg', ordinal: 4, timestamp: time(2000),
    payload: { type: 'turn_complete', last_agent_message: 'private child output' } }]
    .map(record => JSON.stringify(record)).join('\n') + '\n');
  const completed = runCli(env, 'sessions');
  assert.deepEqual(completed.map(row => [row.sessionId, row.parentSessionId, row.status]), [
    ['parent', undefined, 'active'], ['child', 'parent', 'finished'],
  ]);
  assert.doesNotMatch(JSON.stringify(completed), /private/);
});

test('Antigravity transcript subagents reconcile with hooks and existing Snitch feed rows', async t => {
  const { home, env } = await tempHome(t);
  const makeId = digit => `${digit.repeat(8)}-0000-0000-0000-000000000000`;
  const parent = makeId('a');
  const child = makeId('b');
  const unrelated = makeId('c');
  const standalone = makeId('d');
  const competingParents = [makeId('e'), makeId('f')];
  const now = Date.now() - 10_000;
  const time = offset => new Date(now + offset).toISOString();
  const userInput = (source, offset) => ({ type: 'USER_INPUT', created_at: time(offset), source, content: 'private fixture prompt' });
  async function writeTranscript(id, records) {
    const logs = join(env.ANTIGRAVITY_HOME, 'brain', id, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, 'transcript.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n');
  }
  const jobs = join(env.FLEET_DIR, 'jobs');
  await mkdir(jobs, { recursive: true });
  const snitchId = 'agy-sub-00000000';
  const snitch = JSON.stringify({ id: snitchId, agent: 'agy', source: 'agy-subagent-events', session_id: child,
    started: Math.floor(now / 1000), beat: Math.floor((now + 10_000) / 1000), state: 'running' });
  await Promise.all([
    writeTranscript(parent, [
      userInput('USER_EXPLICIT', 0),
      { type: 'PLANNER_RESPONSE', created_at: time(1000), tool_calls: [{ name: 'swarm', args: { action: 'add' } }] },
      { type: 'GENERIC', created_at: time(1100), content: `Spawned ${child}` },
      { type: 'GENERIC', created_at: time(1300), content: unrelated },
    ]),
    writeTranscript(child, [
      userInput('SYSTEM_MESSAGE', 1200),
      { type: 'PLANNER_RESPONSE', created_at: time(3000), tool_calls: [], content: 'private fixture response' },
    ]),
    writeTranscript(unrelated, [userInput('USER_EXPLICIT', 1500)]),
    writeTranscript(standalone, [userInput('SYSTEM_MESSAGE', 1400)]),
    ...competingParents.map(id => writeTranscript(id, [
      userInput('USER_EXPLICIT', 0),
      { type: 'PLANNER_RESPONSE', created_at: time(1000), tool_calls: [{ name: 'invoke_subagent' }] },
      { type: 'GENERIC', created_at: time(1100), content: `Spawned ${standalone}` },
    ])),
    writeTranscript(makeId('9'), [
      userInput('USER_EXPLICIT', 0),
      { type: 'PLANNER_RESPONSE', created_at: time(1000), tool_calls: [{ name: 'invoke_subagent' }] },
      { type: 'GENERIC', created_at: time(1050), content: 'a'.repeat(1_200_000) },
      { type: 'GENERIC', created_at: time(1100), content: `Unrelated record with ${child}` },
    ]),
    writeFile(join(jobs, `${snitchId}.json`), snitch),
    writeFile(join(jobs, 'older-snitch.json'), JSON.stringify({ ...JSON.parse(snitch), id: 'older-snitch',
      state: 'failed', beat: Math.floor(now / 1000) })),
  ]);
  const { FleetJobReader } = require('../dist/runtime/sources/fleet');
  assert.deepEqual((await new FleetJobReader(env.FLEET_DIR).read()).map(row => [row.sessionId, row.status]), [[child, 'active']]);
  const common = { provider: 'antigravity', sourceEvent: 'PostToolUse', kind: 'agent.active' };
  await storeEvent({ ...common, sessionId: child, occurredAt: time(2000) }, home);
  await storeEvent({ ...common, sessionId: standalone, occurredAt: time(2200) }, home);
  const { SessionTitleReader } = require('../dist/runtime/session-titles');
  const titles = await new SessionTitleReader(true, () => [env.ANTIGRAVITY_HOME]).read(
    [parent, child, standalone].map(sessionId => ({ provider: 'antigravity', sessionId })),
  );
  assert.deepEqual([...titles], [[`antigravity:${parent}`, 'private fixture prompt']]);
  const fallback = runCli(env, 'sessions');
  assert.deepEqual(fallback.map(row => row.sessionId), [standalone, parent, child]);
  assert.equal(fallback[1].source, 'agyfeed');
  assert.equal(fallback[1].last.sourceEvent, 'PostInvocation');
  assert.equal(fallback[0].parentSessionId, undefined);
  const parentNode = liveWorkerTree(fallback).find(row => row.key === `antigravity:${parent}`);
  assert.deepEqual(parentNode.children.map(row => row.key), [`antigravity:${child}`]);
  await storeEvent({ ...common, sessionId: parent, occurredAt: time(1500) }, home);
  const result = runCli(env, 'sessions');
  assert.deepEqual(result.map(row => [row.sessionId, row.parentSessionId, row.status, row.isSubagent]), [
    [standalone, undefined, 'active', true], [parent, undefined, 'active', undefined], [child, parent, 'finished', true],
  ]);
  assert.equal(result[2].source, 'agyfeed');
  assert.equal(result[2].origin, 'swarm');
  assert.equal(result[0].origin, 'subagent');
  assert.equal(result[1].last.sourceEvent, 'PostToolUse');
  assert.doesNotMatch(JSON.stringify(result), /private fixture/);
  assert.equal(await readFile(join(jobs, `${snitchId}.json`), 'utf8'), snitch);

  const transcript = join(env.ANTIGRAVITY_HOME, 'brain', child, '.system_generated', 'logs', 'transcript.jsonl');
  const modificationTime = new Date(Math.floor(now / 1000) * 1000);
  await utimes(transcript, modificationTime, modificationTime);
  const reader = new AntigravitySubagentReader(() => [env.ANTIGRAVITY_HOME]);
  const readChild = async () => (await reader.read()).find(row => row.sessionId === child);
  assert.equal((await readChild()).last.occurredAt, time(3000));

  const replacement = transcript + '.next';
  const original = await readFile(transcript, 'utf8');
  await writeFile(replacement, original.replace(time(3000), time(4000)));
  await utimes(replacement, modificationTime, modificationTime);
  await rename(replacement, transcript);
  assert.equal((await readChild()).last.occurredAt, time(4000), 'Detect a replacement with unchanged size and mtime');
});

test('Active top-level Codex hook session reconciles against rollout task_complete without a Stop hook', async t => {
  const { home, env } = await tempHome(t);
  const sessionId = '01a22b81-8181-7bd3-8e38-0e46793bbd02';
  const rolloutDir = join(env.CODEX_HOME, 'sessions', '2026', '12', '09');
  await mkdir(rolloutDir, { recursive: true });
  await hook(cli, env, 'codex', { hook_event_name: 'UserPromptSubmit', session_id: sessionId, turn_id: 'turn-1' });
  const finishedAt = new Date(Date.now() + 5000).toISOString();
  await writeFile(join(rolloutDir, `rollout-2026-12-09T21-40-00-${sessionId}.jsonl`), [
    { timestamp: new Date(Date.now() - 5000).toISOString(), type: 'session_meta', payload: { id: sessionId, timestamp: new Date(Date.now() - 5000).toISOString() } },
    { timestamp: finishedAt, type: 'event_msg', payload: { type: 'task_complete' } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');

  const rows = runCli(env, 'sessions');
  const codex = rows.find(row => row.provider === 'codex' && row.sessionId === sessionId);
  assert.ok(codex);
  assert.equal(codex.status, 'finished');
  assert.equal(codex.last.occurredAt, finishedAt);
  assert.ok(home);
});

test('Antigravity parallel invoke_subagent calls and SYSTEM_MESSAGE subagents attach to parent with roles and prompts', async t => {
  const { home, env } = await tempHome(t);
  const now = Date.now();
  const time = offset => new Date(now + offset).toISOString();
  const makeId = tag => `${tag.repeat(8)}-${tag.repeat(4)}-${tag.repeat(4)}-${tag.repeat(4)}-${tag.repeat(12)}`;
  const parent = makeId('a');
  const child1 = makeId('b');
  const child2 = makeId('c');
  const child3 = makeId('d');
  const writeTranscript = async (id, records) => {
    const dir = join(env.ANTIGRAVITY_HOME, 'brain', id, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'transcript.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  };
  await Promise.all([
    writeTranscript(parent, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: time(0), content: '<USER_REQUEST>\nreview #38\n</USER_REQUEST>' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: time(1000),
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: '"PR 38 Codex Reviewer"', TypeName: '"research"', Prompt: '"Audit Codex"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"', Prompt: '"Audit Copilot"' } },
        ],
      },
      { type: 'GENERIC', created_at: time(1100), content: `Created the following subagent:\n{"conversationId":"${child1}"}` },
      { type: 'GENERIC', created_at: time(1200), content: `Created the following subagent:\n{"conversationId":"${child2}"}` },
    ]),
    writeTranscript(child1, [
      {
        step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: time(1150),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${time(1150)} sender=${parent} priority=MESSAGE_PRIORITY_HIGH content=Audit Codex collectors\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: time(2000), tool_calls: [{ name: 'read_file' }] },
    ]),
    writeTranscript(child2, [
      {
        step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: time(1250),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${time(1250)} sender=${parent} priority=MESSAGE_PRIORITY_HIGH content=Audit Copilot history\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: time(2100), tool_calls: [] },
    ]),
    writeTranscript(child3, [
      {
        step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: time(1350),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${time(1350)} sender=${parent} priority=MESSAGE_PRIORITY_HIGH content=Fallback sender link task\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: time(2200), tool_calls: [{ name: 'read_file' }] },
    ]),
  ]);

  const common = { provider: 'antigravity', sourceEvent: 'PreInvocation', kind: 'agent.active', projectLabel: 'AgentDeck' };
  await storeEvent({ ...common, sessionId: parent, occurredAt: time(500) }, home);
  await storeEvent({ ...common, sessionId: child1, occurredAt: time(1500) }, home);
  await storeEvent({ ...common, sessionId: child2, occurredAt: time(1600) }, home);
  await storeEvent({ ...common, sessionId: child3, occurredAt: time(1700) }, home);

  const rows = runCli(env, 'sessions');
  const tree = liveWorkerTree(rows);
  assert.equal(tree.length, 1, 'All three subagents should nest under the single parent root');
  assert.equal(tree[0].key, `antigravity:${parent}`);
  assert.deepEqual(
    tree[0].children.map(node => node.key).sort(),
    [`antigravity:${child1}`, `antigravity:${child2}`, `antigravity:${child3}`].sort(),
  );
  for (const id of [child1, child2, child3]) {
    const row = rows.find(r => r.sessionId === id);
    assert.equal(row.parentSessionId, parent);
    assert.equal(row.isSubagent, true);
    assert.equal(row.origin, 'subagent');
  }
  assert.doesNotMatch(JSON.stringify(rows), /PR 38 Codex Reviewer|Fallback sender link task|review #38/);

  const { SessionTitleReader } = require('../dist/runtime/session-titles');
  const titles = await new SessionTitleReader(true, () => [env.ANTIGRAVITY_HOME]).read(rows);
  assert.equal(titles.get(`antigravity:${parent}`), 'review #38');
  assert.equal(titles.get(`antigravity:${child1}`), 'PR 38 Codex Reviewer');
  assert.equal(titles.get(`antigravity:${child2}`), 'Audit Copilot');
  assert.equal(titles.get(`antigravity:${child3}`), 'Fallback sender link task');
});
