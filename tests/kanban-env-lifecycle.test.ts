import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { allocateSlot, contentHash, hasTaskEnv, readDraftSet, taskScripts, readLog, readTaskState, updateTaskState, writeProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { envRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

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

test('without published scripts nothing happens, whatever the card does', { skip }, async (t) => {
  const r = envRig(t);
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  assert.deepEqual(r.seen(), []);
});

test('a workspace gets its setup once, a card update does not repeat it and a new workspace does', { skip }, async (t) => {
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

test('a setup that failed is not run again by card updates', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ setupExit: 1 });
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['failed'], 5000);
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(r.seen().length, 1);
});

test('the generation task gets no automatic setup', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, status: 'ready', updatedAt: 1 });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
});

test('done, archived, reset and removed stop the apps and clean up with the task\'s own snapshot', { skip }, async (t) => {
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

test('a cleanup that fails keeps the folder, tells the user and is not retried by itself', { skip }, async (t) => {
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

test('on hold stops the apps and keeps the environment', { skip }, async (t) => {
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

test('a setup the user stopped is not started again by a card update', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  allocateSlot(r.ctx.filesDir, task.id);
  updateTaskState(r.ctx.filesDir, task.id, (s) => void (s.runs.setup = { status: 'stopped', startedAt: 1, workspace: r.wsDir('a') }));
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.lifecycle.reconcile(task.id);
  assert.deepEqual(r.seen(), []);
});

test('a failed cleanup keeps the environment (slot, snapshot, params, logs) however often it fails until a release', { skip }, async (t) => {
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

test('a cleanup that succeeds again after a failure removes the environment', { skip }, async (t) => {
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

test('a failed cleanup of a draft environment keeps it like any other', { skip }, async (t) => {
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

test('a cleanup stops a running setup and waits for it; nothing else starts while it runs', { skip }, async (t) => {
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

test('setups of two worktrees of a task go one after another, each ending with its own result', { skip }, async (t) => {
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

test('after a cleanup the setup reads idle, not Done, while its run stays as the evidence', { skip }, async (t) => {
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

test('starting an app that needs another runs the setup once, not again for the dependency', { skip }, async (t) => {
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

test('a cleanup run of a dirty environment goes where the environment was made, from whichever worktree it is asked', { skip }, async (t) => {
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
