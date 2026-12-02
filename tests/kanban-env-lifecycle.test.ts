import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { allocateSlot, hasTaskEnv, readDraftSet, readTaskState, updateTaskState, writeProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { envRig } from './kanban-env-rig.js';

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
    assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')), ['cleanup:v1:' + task.id + ':1'], `${end}: cleanup from the snapshot`);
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

test('a retry of a setup after the scripts were made again uses the new ones, unless apps run from the old', async (t) => {
  const r = envRig(t);
  r.publish({ tag: 'v1', setupExit: 1 });
  const task = r.task();
  const { core } = r.plugin;
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['failed', 'ok'], 5000)).status, 'failed');
  r.publish({ tag: 'v2' });
  core.run(task, 'setup', wsOf(r, 'a'));
  assert.equal((await core.runner.waitFor(task.id, 'setup', ['failed', 'ok'], 5000)).status, 'ok', 'the retry runs the regenerated scripts');
  // With an app running from the snapshot the snapshot stays.
  core.run(task, 'app', wsOf(r, 'a'));
  await core.runner.waitFor(task.id, 'app', ['ready'], 5000);
  r.publish({ tag: 'v3' });
  core.run(task, 'setup', wsOf(r, 'a'), undefined);
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  assert.deepEqual(r.seen().map((s) => s.split(':')[1]), ['v1', 'v2', 'v2']);
  await core.stopApps(task.id);
  core.run(task, 'setup', wsOf(r, 'a'));
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  assert.equal(r.seen().at(-1)?.split(':')[1], 'v3');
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

test('a cleanup that failed is tried again when the office starts and the folder is released after the third failure', async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task();
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, 1);
  r.plugin.start?.();
  await r.plugin.lifecycle.idle();
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, 2);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true);
  r.plugin.start?.();
  await r.plugin.lifecycle.idle();
  assert.equal(r.seen().filter((s) => s.startsWith('cleanup')).length, 3);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false, 'released after the third failure');
  assert.match(r.ctx.toasts.at(-1)!.text, new RegExp(`#${task.id}.*by hand`));
});

test('the generation task\'s draft environment is removed with its apps when the task ends, with no cleanup of a snapshot', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, status: 'generating', updatedAt: 1 });
  const dir = `${r.root}/gen-draft`;
  r.draft(dir);
  const set = readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>;
  r.plugin.core.run(task, 'app', wsOf(r, 'gen'), set);
  await r.plugin.core.runner.waitFor(task.id, 'app', ['ready'], 5000);
  const pid = r.plugin.core.runner.lastRun(task.id, 'app')!.pid!;
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(alive(pid), false);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')), []);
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
