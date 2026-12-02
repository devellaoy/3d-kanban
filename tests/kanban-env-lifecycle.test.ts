import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { allocateSlot, contentHash, hasTaskEnv, readDraftSet, taskScripts, readLog, readTaskState, updateTaskState, writeProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { envRig } from './kanban-env-rig.js';

const until = async (what: string, fn: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 20));
  }
};
const wsOf = (r: ReturnType<typeof envRig>, wt: string) => ({ dir: r.wsDir(wt), repos: [] });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('without published scripts nothing happens, whatever the card does', async (t) => {
  const r = envRig(t);
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  assert.deepEqual(r.seen(), []);
});

test('a workspace gets its setup once, a card update does not repeat it and a new workspace does', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task({ status: 'todo', wt: null });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false, 'a todo task without a workspace has nothing');
  r.ctx.repo.updateTask(task.id, { status: 'in_progress' });
  r.moveTo(task.id, 'a');
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok', 'failed'], 5000);
  for (let i = 0; i < 3; i++) await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.lifecycle.idle();
  assert.deepEqual(r.seen(), [`setup:v1:${r.wsDir('a')}`]);
  assert.deepEqual(readTaskState(r.ctx.filesDir, task.id)?.prepared, [r.wsDir('a')]);
  r.moveTo(task.id, 'b');
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok', 'failed'], 5000);
  assert.deepEqual(r.seen().map((s) => s.split(':')[0]), ['setup', 'setup']);
  assert.deepEqual(readTaskState(r.ctx.filesDir, task.id)?.prepared, [r.wsDir('a'), r.wsDir('b')]);
  assert.ok(r.ctx.sent.some((s) => s.msg.t === 'kanban.env' && s.project === 'app'), 'the browsers are told');
});

test('a setup that failed is not run again by card updates', async (t) => {
  const r = envRig(t);
  r.publish({ setupExit: 1 });
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['failed'], 5000);
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(r.seen().length, 1);
});

test('the generation task gets no automatic setup', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, status: 'ready', updatedAt: 1 });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
});

test('done, archived, reset and removed stop the apps and clean up with the task\'s own snapshot', async (t) => {
  for (const end of ['done', 'archived', 'todo', 'removed'] as const) {
    const r = envRig(t);
    r.publish({ tag: 'v1' });
    const task = r.task();
    await r.plugin.lifecycle.reconcile(task.id);
    await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
    const ws = r.plugin.core.browserWorkspace(task);
    assert.ok(typeof ws !== 'string');
    assert.equal(typeof r.plugin.core.run(task, 'app', ws as never), 'object');
    await r.plugin.core.runner.waitFor(task.id, 'app', ['ready'], 5000);
    const pid = r.plugin.core.runner.lastRun(task.id, 'app')!.pid!;
    assert.ok(alive(pid));
    // The project's scripts change meanwhile: the cleanup is still the version the task was set up with.
    r.publish({ tag: 'v2' });
    if (end === 'removed') r.ctx.repo.deleteTask(task.id);
    else if (end === 'todo') r.moveTo(task.id, null), r.ctx.repo.updateTask(task.id, { status: 'todo' });
    else r.ctx.repo.updateTask(task.id, { status: end });
    await r.plugin.lifecycle.reconcile(task.id, end === 'removed');
    assert.equal(alive(pid), false, `${end}: the app is stopped`);
    assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')), ['cleanup:v1:' + task.id + ':1:' + r.wsDir('a')], `${end}: cleanup from the snapshot`);
    assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false, `${end}: the folder is gone`);
    // Its own write of state must not start another cleanup.
    await r.plugin.lifecycle.reconcile(task.id, end === 'removed');
    assert.equal(r.seen().filter((s) => s.startsWith('cleanup')).length, 1);
  }
});

test('a cleanup that fails keeps the folder, tells the user and is not retried by itself', async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(existsSync(r.ctx.filesDir) && hasTaskEnv(r.ctx.filesDir, task.id), true);
  assert.equal(r.plugin.core.view(task.id)?.cleanup.status, 'failed');
  assert.equal(r.ctx.toasts.length, 1);
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(r.seen().filter((s) => s.startsWith('cleanup')).length, 1);
});

test('on hold stops the apps and keeps the environment', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.plugin.core.run(task, 'app', r.plugin.core.browserWorkspace(task) as never);
  await r.plugin.core.runner.waitFor(task.id, 'app', ['ready'], 5000);
  r.ctx.repo.updateTask(task.id, { status: 'on_hold' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(r.plugin.core.runner.state(task.id, 'app').status, 'stopped');
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true);
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')), []);
});

test('the snapshot is frozen once a setup has started: only an explicit setup switches, after the old version\'s cleanup', async (t) => {
  const r = envRig(t);
  r.publish({ tag: 'v1', setupExit: 1 });
  const task = r.task();
  const { core } = r.plugin;
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['failed', 'ok'], 5000)).status, 'failed');
  r.publish({ tag: 'v2' });
  // A lazy setup for a new worktree keeps the frozen version, whatever the project has now.
  core.run(task, 'setup', wsOf(r, 'b'));
  await core.runner.waitFor(task.id, 'setup', ['failed'], 5000);
  assert.deepEqual(r.seen().map((s) => s.split(':')[1]), ['v1', 'v1']);
  // The explicit retry first cleans up what v1 may have made, then sets up with v2.
  core.run(task, 'setup', wsOf(r, 'a'), undefined, true);
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['failed', 'ok'], 5000)).status, 'ok');
  assert.deepEqual(r.seen().map((s) => s.split(':').slice(0, 2).join(':')), ['setup:v1', 'setup:v1', 'cleanup:v1', 'setup:v2']);
  assert.deepEqual(readTaskState(r.ctx.filesDir, task.id)?.prepared, [wsOf(r, 'a').dir], 'prepared was reset by the switch');
  // With an app running from the snapshot the snapshot stays, even for an explicit setup.
  core.run(task, 'app', wsOf(r, 'a'));
  await core.runner.waitFor(task.id, 'app', ['ready'], 5000);
  r.publish({ tag: 'v3' });
  core.run(task, 'setup', wsOf(r, 'a'), undefined, true);
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  assert.equal(r.seen().at(-1)?.split(':')[1], 'v2');
  assert.equal(core.view(task.id)?.scriptsNewer, true);
  await core.stopApps(task.id);
  core.run(task, 'setup', wsOf(r, 'a'), undefined, true);
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  assert.deepEqual(r.seen().slice(-2).map((s) => s.split(':').slice(0, 2).join(':')), ['cleanup:v2', 'setup:v3']);
  assert.equal(core.view(task.id)?.scriptsNewer, false);
});

test('a switch whose old cleanup fails fails the setup with a log line and keeps the old snapshot; a changed snapshot invalidates prepared', async (t) => {
  const r = envRig(t);
  r.publish({ tag: 'v1', cleanupExit: 2 });
  const task = r.task();
  const { core } = r.plugin;
  await r.plugin.lifecycle.reconcile(task.id);
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  assert.deepEqual(core.view(task.id)?.prepared, [wsOf(r, 'a').dir]);
  r.publish({ tag: 'v2' });
  core.run(task, 'setup', wsOf(r, 'a'), undefined, true);
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['failed', 'ok'], 5000)).status, 'failed');
  assert.match(readLog(r.ctx.filesDir, task.id, 'setup', 0).text, /cleanup of the previous scripts failed.*kept/);
  assert.deepEqual(r.seen().map((s) => s.split(':')[0] + s.split(':')[1]), ['setupv1', 'cleanupv1']);
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.dirty !== undefined, true, 'still frozen');
  // A prepared entry of another version of the snapshot is not "prepared".
  updateTaskState(r.ctx.filesDir, task.id, (s) => void (s.preparedHash = { [wsOf(r, 'a').dir]: 'old-hash' }));
  assert.deepEqual(core.view(task.id)?.prepared, []);
});

test('a setup the user stopped is not started again by a card update', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  allocateSlot(r.ctx.filesDir, task.id);
  updateTaskState(r.ctx.filesDir, task.id, (s) => void (s.runs.setup = { status: 'stopped', startedAt: 1, workspace: r.wsDir('a') }));
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.lifecycle.reconcile(task.id);
  assert.deepEqual(r.seen(), []);
});

test('a failed cleanup keeps the environment (slot, snapshot, params, logs) however often it fails until a release', async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, 1);
  for (let n = 2; n <= 4; n++) {
    r.plugin.start?.();
    await r.plugin.lifecycle.idle();
    assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, n);
  }
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true, 'kept after more than three failures');
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.slot, 1);
  assert.equal(r.plugin.core.view(task.id)?.cleanupFailures, 4);
  assert.deepEqual(r.plugin.generator.status('app').leftovers, [{ taskId: task.id, failures: 4, removed: false }]);
  // The slot is not given to the next task meanwhile.
  const other = r.task();
  allocateSlot(r.ctx.filesDir, other.id);
  assert.equal(readTaskState(r.ctx.filesDir, other.id)?.slot, 2);
  // A release removes everything without a cleanup, also for a task whose row is gone.
  r.ctx.repo.deleteTask(task.id);
  assert.equal(r.plugin.generator.status('app').leftovers[0].removed, true);
  const before = r.seen().filter((s) => s.startsWith('cleanup')).length;
  assert.equal(await r.plugin.core.release(task.id), 'app');
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  assert.equal(r.seen().filter((s) => s.startsWith('cleanup')).length, before);
  assert.deepEqual(r.plugin.generator.status('app').leftovers, []);
});

test('a cleanup that succeeds again after a failure removes the environment', async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true);
  // What was wrong is mended: the snapshot's cleanup now ends ok.
  const file = path.join(r.ctx.filesDir, 'env', 'tasks', `task-${task.id}`, 'scripts', 'cleanup.sh');
  chmodSync(file, 0o755);
  writeFileSync(file, '#!/bin/sh\nexit 0\n');
  r.plugin.start?.();
  await r.plugin.lifecycle.idle();
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  assert.deepEqual(r.plugin.generator.status('app').leftovers, []);
});

test('the generation task\'s draft environment is cleaned up with the newest draft\'s cleanup when the task ends', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const dir = `${r.root}/gen-draft`;
  const { core } = r.plugin;
  const draft = (tag: string) => (r.draft(dir, { tag }), readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>);
  core.run(task, 'setup', wsOf(r, 'gen'), draft('d1'));
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  core.run(task, 'app', wsOf(r, 'gen'), draft('d2'));
  await core.runner.waitFor(task.id, 'app', ['ready'], 5000);
  const pid = core.runner.lastRun(task.id, 'app')!.pid!;
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(alive(pid), false);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  // The d1 environment was cleaned when d2 replaced it (d1 had set something up); the newest draft's cleanup ran at the end.
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')).map((s) => s.split(':')[1]), ['d1', 'd2']);
});

test('a failed cleanup of a draft environment keeps it like any other', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const dir = `${r.root}/gen-draft`;
  r.draft(dir, { cleanupExit: 3 });
  r.plugin.core.run(task, 'setup', wsOf(r, 'gen'), readDraftSet(dir) as never);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true);
  assert.equal(r.plugin.generator.status('app').leftovers[0]?.taskId, task.id);
});

test('a cleanup stops a running setup and waits for it; nothing else starts while it runs', async (t) => {
  const r = envRig(t);
  r.publish({ setup: 'sleep 30', cleanupExit: 0 });
  const task = r.task();
  const { core } = r.plugin;
  core.run(task, 'setup', wsOf(r, 'a'));
  await core.runner.waitFor(task.id, 'setup', ['running'], 2000);
  await new Promise((ok) => setTimeout(ok, 100));
  const c = core.run(task, 'cleanup', wsOf(r, 'a'));
  assert.equal(typeof c, 'object');
  assert.match(core.run(task, 'app', wsOf(r, 'a')) as string, /cleanup of task #\d+'s environment is running/);
  assert.equal((await core.runner.waitFor(task.id, 'cleanup', ['ok', 'failed'], 5000)).status, 'ok');
  assert.equal(core.runner.state(task.id, 'setup').status, 'stopped', 'the setup was ended first');
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.dirty, undefined);
});

test('setups of two worktrees of a task go one after another, each ending with its own result', async (t) => {
  const r = envRig(t);
  r.publish({ setup: 'sleep 0.3' });
  const task = r.task();
  const { runner } = r.plugin.core;
  const { core } = r.plugin;
  core.run(task, 'setup', wsOf(r, 'a'));
  const second = core.run(task, 'setup', wsOf(r, 'b')) as { runId: string };
  assert.equal((await runner.waitRun(task.id, second.runId, 8000)).workspace, wsOf(r, 'b').dir);
  assert.deepEqual(readTaskState(r.ctx.filesDir, task.id)?.prepared, [wsOf(r, 'a').dir, wsOf(r, 'b').dir]);
  assert.deepEqual(r.seen().map((s) => s.split(':')[2]), [wsOf(r, 'a').dir, wsOf(r, 'b').dir]);
});

test('after a cleanup the setup reads idle, not Done, while its run stays as the evidence', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  await r.plugin.lifecycle.reconcile(task.id);
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  assert.equal(core.runner.state(task.id, 'setup').status, 'ok');
  core.run(task, 'cleanup', wsOf(r, 'a'));
  await core.runner.waitFor(task.id, 'cleanup', ['ok'], 5000);
  assert.equal(core.runner.state(task.id, 'setup').status, 'idle');
  assert.equal(core.runner.lastRun(task.id, 'setup')?.status, 'ok');
  assert.equal(core.view(task.id)?.scripts.find((s) => s.id === 'setup')?.run.status, 'idle');
});

test('starting an app that needs another runs the setup once, not again for the dependency', async (t) => {
  const r = envRig(t);
  r.publish({ dep: 'echo dep up; exec sleep 60' });
  const task = r.task();
  const { core } = r.plugin;
  const ws = wsOf(r, 'a');
  core.run(task, 'app', ws);
  await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 8000);
  assert.equal(core.runner.state(task.id, 'app').status, 'ready');
  assert.equal(core.runner.state(task.id, 'dep').status, 'ready');
  assert.equal(r.seen().filter((s) => s.startsWith('setup')).length, 1);
  await core.stopApps(task.id);
});

test('a version switch cleans the old environment with the OLD run\'s variables and workspace, also when its cleanup fails', async (t) => {
  const r = envRig(t);
  r.publish({ tag: 'v1' });
  const task = r.task();
  const { core } = r.plugin;
  await r.plugin.lifecycle.reconcile(task.id);
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.publish({ tag: 'v2' });
  // --force in worktree B: A's environment is what the old cleanup undoes.
  core.run(task, 'setup', wsOf(r, 'b'), undefined, true);
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')), [`cleanup:v1:${task.id}:1:${r.wsDir('a')}`]);
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.params?.OFFICE_WORKSPACE_DIR, r.wsDir('b'), 'the new setup is recorded once it has made something');
  // A failing old cleanup leaves the old variables on record: the cleanup that is tried later still undoes A's environment.
  const r2 = envRig(t);
  r2.publish({ tag: 'v1', cleanupExit: 2 });
  const t2 = r2.task();
  await r2.plugin.lifecycle.reconcile(t2.id);
  await r2.plugin.core.runner.waitFor(t2.id, 'setup', ['ok'], 5000);
  r2.publish({ tag: 'v2' });
  r2.plugin.core.run(t2, 'setup', wsOf(r2, 'b'), undefined, true);
  assert.equal((await r2.plugin.core.runner.waitFor(t2.id, 'setup', ['failed', 'ok'], 5000)).status, 'failed');
  const st = readTaskState(r2.ctx.filesDir, t2.id);
  assert.equal(st?.params?.OFFICE_WORKSPACE_DIR, r2.wsDir('a'));
  assert.equal(st?.workspace, r2.wsDir('a'));
  assert.ok(st?.dirty, 'still frozen');
});

test('a changed draft cleans what the previous draft made first, with its variables; a failing old cleanup refuses the new run', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const dir = `${r.root}/gen-draft`;
  const { core } = r.plugin;
  const draft = (tag: string, o: { cleanupExit?: number } = {}) => (r.draft(dir, { tag, ...o }), readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>);
  core.run(task, 'setup', wsOf(r, 'gen'), draft('d1'));
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  // Draft B renames what A made: A's cleanup runs first, then B's setup.
  core.run(task, 'setup', wsOf(r, 'gen'), draft('d2', { cleanupExit: 2 }));
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['ok', 'failed'], 5000)).status, 'ok');
  assert.deepEqual(r.seen().map((s) => s.split(':').slice(0, 2).join(':')), ['setup:d1', 'cleanup:d1', 'setup:d2']);
  // The draft that created resources is kept until its cleanup succeeded: d3 can't replace d2 when d2's cleanup fails.
  core.run(task, 'setup', wsOf(r, 'gen'), draft('d3'));
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['ok', 'failed'], 5000)).status, 'failed');
  assert.match(readLog(r.ctx.filesDir, task.id, 'setup', 0).text, /cleanup of the previous scripts failed.*kept/);
  assert.deepEqual(r.seen().map((s) => s.split(':').slice(0, 2).join(':')), ['setup:d1', 'cleanup:d1', 'setup:d2', 'cleanup:d2']);
  assert.match(readFileSync(`${r.ctx.filesDir}/env/tasks/task-${task.id}/scripts/cleanup.sh`, 'utf8'), /cleanup:d2/, 'the old snapshot stays');
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.dirty !== undefined, true);
});

test('closing a task during the cleanup of a version switch releases the environment and sets nothing up, for a setup and for a start of a changed draft', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const dir = `${r.root}/gen-draft`;
  const { core } = r.plugin;
  const draft = (tag: string, o: { cleanup?: string } = {}) => (r.draft(dir, { tag, ...o }), readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>);
  const gate = `${r.root}/gate`;
  for (const script of ['app', 'setup']) {
    rmSync(gate, { force: true });
    // The old cleanup waits for a file the test creates, so the closing is under way before the switch can go on.
    core.run(task, 'setup', wsOf(r, 'gen'), draft(`old-${script}`, { cleanup: `while [ ! -f ${gate} ]; do sleep 0.02; done` }));
    await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
    // The new draft's request waits for the old cleanup; the task is closed meanwhile and joins that very cleanup.
    const asked = core.run(task, script, wsOf(r, 'gen'), draft(`new-${script}`)) as { runId: string };
    await until('the old cleanup', () => r.seen().some((s) => s.startsWith(`cleanup:old-${script}`)));
    r.ctx.repo.updateTask(task.id, { status: 'done' });
    const closing = r.plugin.lifecycle.reconcile(task.id);
    await until('the closing mark', () => core.runner.isClosing(task.id));
    assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true, 'the environment is still there while the cleanup runs');
    assert.match(String(core.run(task, 'setup', wsOf(r, 'gen'), draft(`late-${script}`))), /being removed/, 'nothing new starts for a task that is being closed');
    writeFileSync(gate, '');
    const got = await core.runner.waitRun(task.id, asked.runId, 5000);
    assert.equal(got.status, 'failed');
    await closing;
    assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false, 'released');
    assert.ok(!r.seen().some((s) => s.startsWith(`setup:new-${script}`)), 'nothing was set up under the release');
    assert.equal(core.runner.isClosing(task.id), false, 'the mark is gone with the release');
    r.ctx.repo.updateTask(task.id, { status: 'in_progress' });
  }
});

test('a cleanup request with a fixed draft tries the new cleanup on the old environment; the snapshot becomes the draft when it passes, a changed setup says how to fix a failing cleanup', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const dir = `${r.root}/gen-draft`;
  const { core } = r.plugin;
  const draft = (tag: string, o: { cleanupExit?: number } = {}) => (r.draft(dir, { tag, ...o }), readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>);
  core.run(task, 'setup', wsOf(r, 'gen'), draft('a', { cleanupExit: 2 }));
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  core.run(task, 'cleanup', wsOf(r, 'gen'), draft('a', { cleanupExit: 2 }));
  assert.equal((await core.runner.waitFor(task.id, 'cleanup', ['failed', 'ok'], 5000)).status, 'failed');
  // The setup of the fixed draft is refused with the way out (the old cleanup still fails) ...
  const b = draft('b');
  core.run(task, 'setup', wsOf(r, 'other'), b);
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['failed', 'ok'], 5000)).status, 'failed');
  assert.match(readLog(r.ctx.filesDir, task.id, 'setup', 0).text, /office-tasks env run --draft .* cleanup/);
  // ... and the cleanup of the fixed draft is tried on A's environment: A's variables and workspace, the new script.
  core.run(task, 'cleanup', wsOf(r, 'other'), b);
  assert.equal((await core.runner.waitFor(task.id, 'cleanup', ['failed', 'ok'], 5000)).status, 'ok');
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup:b')), [`cleanup:b:${task.id}:1:${r.wsDir('gen')}`]);
  const st = readTaskState(r.ctx.filesDir, task.id);
  assert.equal(st?.dirty, undefined, 'clean now');
  assert.equal(contentHash(taskScripts(r.ctx.filesDir, task.id)!), contentHash(b), 'the snapshot is the draft that passed');
  core.run(task, 'setup', wsOf(r, 'other'), b);
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['failed', 'ok'], 5000)).status, 'ok');
});

test('a cleanup run of a dirty environment goes where the environment was made, from whichever worktree it is asked', async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task();
  const { core } = r.plugin;
  const b = core.run(task, 'setup', wsOf(r, 'b')) as { runId: string };
  await core.runner.waitRun(task.id, b.runId, 5000);
  core.run(task, 'cleanup', wsOf(r, 'a'));
  await core.runner.waitFor(task.id, 'cleanup', ['failed'], 5000);
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')), [`cleanup:v1:${task.id}:1:${r.wsDir('b')}`]);
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.workspace, r.wsDir('b'));
});
