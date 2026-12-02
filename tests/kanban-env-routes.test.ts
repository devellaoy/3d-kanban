import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Floor } from '../src/server/floor.js';
import type { KanbanHookCaller } from '../src/server/kanban/registry.js';
import { grantDir } from '../src/server/kanban/uploads.js';
import { hasTaskEnv, readTaskState, updateTaskState, writeProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { client, WHO } from './kanban-integrations-ctx.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

/** The hook route behind a real (loopback) HTTP server; `post` is what office-tasks sends. */
async function hookRig(t: { after(fn: () => void): void }, r: EnvRig, who: () => KanbanHookCaller) {
  const handler = r.plugin.hook!['/office/tasks/env'];
  const server = createServer((req, res) => void handler(req, res, new URL(req.url ?? '/', 'http://x'), who()));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => void server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/office/tasks/env`;
  return async (body: unknown) => {
    const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
}

/** A floor whose worker `w9` sits in the worktree wt/<name> (what shellSpec says of it). */
function seat(r: EnvRig, name: string) {
  r.ctx.floors.set('app', { dir: path.join(r.root, 'app'), workers: { shellSpec: (id: string) => (id === 'w9' ? { info: { worktree: { path: `wt/${name}`, branch: 'b', base: 'x' } }, cwd: r.wsDir(name) } : undefined) } } as unknown as Floor);
  mkdirSync(r.wsDir(name), { recursive: true });
}

const settle = async (post: (b: unknown) => Promise<{ body: Record<string, any> }>, script: string, ...want: string[]) => {
  for (let i = 0; i < 400; i++) {
    const { body } = await post({ op: 'status', script });
    if (want.includes(body.state.status)) return body.state;
    await new Promise((ok) => setTimeout(ok, 50));
  }
  throw new Error(`${script} never got to ${want}`);
};

test('the target is the calling worker\'s worktree, and a start script runs the setup there first', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  seat(r, 'rev');
  const task = r.task({ wt: 'a' });
  const post = await hookRig(t, r, () => ({ workerId: 'w9', floorId: 'app', taskId: task.id }));
  const list = await post({ op: 'list' });
  assert.equal(list.status, 200);
  assert.equal(list.body.workspace, r.wsDir('rev'));
  assert.deepEqual(list.body.scripts.map((s: { id: string }) => s.id), ['setup', 'app', 'cleanup']);
  const run = await post({ op: 'run', script: 'app' });
  assert.equal(run.body.state.status, 'running');
  await settle(post, 'app', 'ready');
  assert.deepEqual(r.seen(), [`setup:v1:${r.wsDir('rev')}`]);
  assert.deepEqual(readTaskState(r.ctx.filesDir, task.id)?.prepared, [r.wsDir('rev')]);
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.params?.OFFICE_WORKSPACE_DIR, r.wsDir('rev'));
  const logs = await post({ op: 'logs', script: 'app', from: 0 });
  assert.match(logs.body.text, /up/);
  assert.equal((await post({ op: 'stop', script: 'app' })).status, 200);
  await settle(post, 'app', 'stopped');
  const show = await post({ op: 'show', script: 'setup' });
  assert.match(show.body.content, /setup:v1/);
  assert.equal((await post({ op: 'run', script: 'nope' })).status, 404);
});

test('a setup that fails fails the start script with a clear message', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ setupExit: 4 });
  seat(r, 'rev');
  const task = r.task();
  const post = await hookRig(t, r, () => ({ workerId: 'w9', floorId: 'app', taskId: task.id }));
  await post({ op: 'run', script: 'app' });
  const st = await settle(post, 'app', 'failed');
  assert.equal(st.status, 'failed');
  const logs = await post({ op: 'logs', script: 'app' });
  assert.match(logs.body.text, /setup failed \(exit 4\)/);
});

test('info is set through the office and read back; a call without a task is refused', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  let taskId: number | undefined = task.id;
  const post = await hookRig(t, r, () => ({ workerId: 'w1', floorId: 'app', ...(taskId ? { taskId } : {}) }));
  const set = await post({ op: 'info-set', label: 'Admin login', value: 'a@b / pw', secret: true });
  assert.equal(set.status, 200);
  assert.deepEqual((await post({ op: 'info' })).body.items, [{ label: 'Admin login', value: 'a@b / pw', secret: true }]);
  assert.equal(r.ctx.sent.filter((s) => s.msg.t === 'kanban.env').length > 0, true);
  taskId = undefined;
  assert.equal((await post({ op: 'list' })).status, 400);
  taskId = task.id;
  assert.equal((await post({ op: 'wat' })).status, 400);
});

test('a draft belongs to the generation task and lives in its folder of files or the caller\'s worktree', { skip }, async (t) => {
  const r = envRig(t);
  seat(r, 'gen');
  const gen = r.task({ wt: 'gen' });
  const other = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: '', genTaskId: gen.id, status: 'generating', updatedAt: 1 });
  const post = await hookRig(t, r, () => ({ workerId: 'w9', floorId: 'app', taskId: gen.id }));
  const inGrant = path.join(grantDir(r.ctx.filesDir, gen.id), 'env-draft');
  r.draft(inGrant);
  const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'env-else-'));
  r.draft(elsewhere);
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  assert.equal((await post({ op: 'run', script: 'setup', draft: elsewhere })).status, 400);
  assert.equal((await post({ op: 'run', script: 'setup', draft: `${inGrant}/../../..` })).status, 400);
  assert.equal((await post({ op: 'run', script: 'setup', draft: 'env-draft' })).status, 400, 'a relative path');
  const link = path.join(grantDir(r.ctx.filesDir, gen.id), 'sneaky');
  symlinkSync(elsewhere, link);
  assert.equal((await post({ op: 'run', script: 'setup', draft: link })).status, 400, 'a link out of the folder');
  const ok = await post({ op: 'run', script: 'setup', draft: inGrant });
  assert.equal(ok.status, 200);
  await settle(post, 'setup', 'ok');
  // In the caller's worktree is fine too.
  const inWt = path.join(r.wsDir('gen'), 'draft');
  r.draft(inWt);
  assert.equal((await post({ op: 'show', script: 'setup', draft: inWt })).status, 200);
  // Any other task is refused a draft.
  const asOther = await hookRig(t, r, () => ({ workerId: 'w9', floorId: 'app', taskId: other.id }));
  assert.equal((await asOther({ op: 'run', script: 'setup', draft: inGrant })).status, 403);
  assert.equal((await asOther({ op: 'publish', dir: inGrant })).status, 403);
});

test('the browser: run, log and stop on the task\'s workspace; generating is for admins', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task({ wt: 'a' });
  const c = client(false);
  const ws = r.plugin.ws!;
  await ws['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '1', task: task.id, script: 'app' });
  const got = c.got.at(-1) as { t: string; view: { scripts: { id: string; run: { status: string } }[] } };
  assert.equal(got.t, 'kanban.env');
  assert.equal(got.view.scripts.find((s) => s.id === 'app')?.run.status, 'running');
  await r.plugin.core.runner.waitFor(task.id, 'app', ['ready'], 30_000);
  assert.deepEqual(r.seen(), [`setup:v1:${r.wsDir('a')}`]);
  await ws['kanban.env.log']!(c, { t: 'kanban.env.log', rid: '2', task: task.id, script: 'app', from: 0 });
  assert.match((c.got.at(-1) as { text: string }).text, /up/);
  await ws['kanban.env.stop']!(c, { t: 'kanban.env.stop', rid: '3', task: task.id, script: 'app' });
  await r.plugin.core.runner.waitFor(task.id, 'app', ['stopped'], 5000);
  await ws['kanban.env.get']!(c, { t: 'kanban.env.get', rid: '4', task: task.id });
  assert.equal((c.got.at(-1) as { view: { scripts: { id: string; run: { status: string } }[] } }).view.scripts.find((s) => s.id === 'app')?.run.status, 'stopped');
  await ws['kanban.env.generate']!(c, { t: 'kanban.env.generate', rid: '5', project: 'app' });
  assert.equal(c.got.at(-1)?.t, 'kanban.error');
  await ws['kanban.env.proposal.get']!(c, { t: 'kanban.env.proposal.get', rid: '6', project: 'app' });
  assert.equal(c.got.at(-1)?.t, 'kanban.error');
  await ws['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '7', task: 999, script: 'app' });
  assert.equal(c.got.at(-1)?.t, 'kanban.error');
});

test('a setup that ran is not run again by an agent without force, a joined app from another worktree is noted, script ids are checked', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  seat(r, 'rev');
  const task = r.task({ wt: 'a' });
  const post = await hookRig(t, r, () => ({ workerId: 'w9', floorId: 'app', taskId: task.id }));
  for (const op of ['run', 'status', 'stop', 'logs', 'show']) assert.equal((await post({ op, script: '../../../elsewhere/secret' })).status, 400, `${op} checks the script id`);
  await post({ op: 'run', script: 'setup' });
  await settle(post, 'setup', 'ok');
  const again = await post({ op: 'run', script: 'setup' });
  assert.equal(again.status, 200);
  assert.match(again.body.note, /already set up; use --force/);
  assert.equal(again.body.state.status, 'ok');
  await new Promise((ok) => setTimeout(ok, 200));
  assert.equal(r.seen().length, 1, 'not run again');
  await post({ op: 'run', script: 'setup', force: true });
  await settle(post, 'setup', 'ok');
  assert.equal(r.seen().length, 2, 'force runs it again');
  // The browser's button runs it again too.
  const c = client(false);
  await r.plugin.ws!['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '1', task: task.id, script: 'setup' });
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  assert.equal(r.seen().length, 3);
  // An app that runs from the task's own worktree is joined from the agent's, with a note.
  r.plugin.core.run(task, 'app', { dir: r.wsDir('a'), repos: [] });
  await r.plugin.core.runner.waitFor(task.id, 'app', ['ready'], 5000);
  const joined = await post({ op: 'run', script: 'app' });
  assert.match(joined.body.note, /already running from .*a; stop it first to run it from your worktree/);
});

test('the agent and the button name a project\'s other repository the same, by its configured id', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const apiMain = path.join(r.root, 'api-main');
  mkdirSync(apiMain, { recursive: true });
  (r.ctx as unknown as { repos: unknown }).repos = (id: string) => (id !== 'app' ? [] : [{ id: 'app', name: 'app', dir: path.join(r.root, 'app'), primary: true }, { id: 'back-end', name: 'back-end', dir: apiMain }]);
  const apiWt = path.join(r.root, 'api-wt');
  mkdirSync(apiWt, { recursive: true });
  r.ctx.floors.set('app', { dir: path.join(r.root, 'app'), workers: { shellSpec: (id: string) => (id === 'w9' ? { info: { worktree: { path: 'wt/a', branch: 'b', base: 'x' }, repos: [{ floor: 'app~back-end', dir: apiMain, path: apiWt, name: 'api-main' }] }, cwd: r.wsDir('a') } : undefined) } } as unknown as Floor);
  mkdirSync(r.wsDir('a'), { recursive: true });
  const ws = r.plugin.core.workerWorkspace({ workerId: 'w9', floorId: 'app' });
  assert.deepEqual(ws?.repos.map((x) => x.id), ['app', 'back-end'], 'the configured id, not the directory name');
});

test('an agent\'s setup for an already prepared worktree gets its own final answer, whatever another worktree\'s setup did', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  seat(r, 'rev');
  const task = r.task({ wt: 'a' });
  const post = await hookRig(t, r, () => ({ workerId: 'w9', floorId: 'app', taskId: task.id }));
  await post({ op: 'run', script: 'setup' });
  await settle(post, 'setup', 'ok');
  // The latest setup state is another worktree's failure now.
  updateTaskState(r.ctx.filesDir, task.id, (s) => void (s.runs.setup = { status: 'failed', exitCode: 1, workspace: r.wsDir('a') }));
  const again = await post({ op: 'run', script: 'setup' });
  assert.equal(again.body.final, true);
  assert.deepEqual(again.body.state, { status: 'ok', workspace: r.wsDir('rev') });
  assert.match(again.body.note, /already set up/);
});

test('release is for admins, removes the environment of a task whose row is gone and frees its slot; its cleanup can be run again from the browser', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task({ wt: 'a' });
  const ws = r.plugin.ws!;
  const c = client(true);
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  r.ctx.repo.deleteTask(task.id);
  assert.equal(r.plugin.generator.status('app').leftovers[0]?.removed, true);
  // Nothing runs by script id for a missing task; its cleanup is asked for by task number and is the snapshot's own.
  for (const script of ['app', 'cleanup']) {
    await ws['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '1', task: task.id, script });
    assert.equal(c.got.at(-1)?.t, 'kanban.error');
  }
  await ws['kanban.env.cleanup']!(c, { t: 'kanban.env.cleanup', rid: '2', task: task.id });
  assert.equal(c.got.at(-1)?.t, 'kanban.ok');
  await r.plugin.lifecycle.idle();
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, 2, 'the retry ran the stored snapshot\'s cleanup and failed again');
  // The project's scripts changed since (an app where the cleanup was, then emptied): the retry is still the snapshot's own cleanup.
  r.publish({ tag: 'v2', cleanupExit: 0 });
  r.ctx.settings.setProject('app', { environmentInstructions: '' });
  await r.plugin.generator.onSettingsSaved('app', WHO);
  assert.equal(r.plugin.generator.status('app').status, 'none');
  assert.deepEqual(r.plugin.generator.status('app').leftovers, [{ taskId: task.id, failures: 2, removed: true }], 'still listed when the instructions are emptied');
  await ws['kanban.env.cleanup']!(c, { t: 'kanban.env.cleanup', rid: '2b', task: task.id });
  await r.plugin.lifecycle.idle();
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, 3);
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')).map((s) => s.split(':')[1]), ['v1', 'v1', 'v1'], 'always the snapshot\'s version');
  await ws['kanban.env.cleanup']!(c, { t: 'kanban.env.cleanup', rid: '2c', task: 9999 });
  assert.equal(c.got.at(-1)?.t, 'kanban.error');
  const visitor = client(false);
  await ws['kanban.env.release']!(visitor, { t: 'kanban.env.release', rid: '3', task: task.id });
  assert.equal(visitor.got.at(-1)?.t, 'kanban.error');
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true);
  const cleanups = r.seen().filter((s) => s.startsWith('cleanup')).length;
  await ws['kanban.env.release']!(c, { t: 'kanban.env.release', rid: '4', task: task.id });
  assert.equal(c.got.at(-1)?.t, 'kanban.ok');
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  assert.equal(r.seen().filter((s) => s.startsWith('cleanup')).length, cleanups, 'no cleanup runs on a release');
  const pushed = r.ctx.sent.at(-1)!.msg as { t: string; status: { leftovers: unknown[] } };
  assert.equal(pushed.t, 'kanban.envProject');
  assert.deepEqual(pushed.status.leftovers, []);
});

test('a cleanup that fails from its button counts and is listed like one at the task\'s end; an ended task\'s retry that succeeds removes the environment', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task({ wt: 'a' });
  const ws = r.plugin.ws!;
  const c = client(true);
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  // The button on a task that is still worked on.
  await ws['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '1', task: task.id, script: 'cleanup' });
  await r.plugin.core.runner.waitFor(task.id, 'cleanup', ['failed'], 5000);
  assert.equal(r.plugin.core.view(task.id)?.cleanupFailures, 1);
  assert.deepEqual(r.plugin.generator.status('app').leftovers, [{ taskId: task.id, failures: 1, removed: false }]);
  assert.equal((r.ctx.sent.at(-1)!.msg as { t: string }).t, 'kanban.envProject', 'the settings hear of it');
  // The task ends: the failed cleanup waits for its button, and stays listed.
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(r.plugin.generator.status('app').leftovers[0]?.failures, 1);
  await ws['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '2', task: task.id, script: 'cleanup' });
  assert.equal(c.got.at(-1)?.t, 'kanban.env');
  await r.plugin.lifecycle.idle();
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, 2);
  // Mended: the retry of the ended task removes the environment and frees its slot.
  const file = path.join(r.ctx.filesDir, 'env', 'tasks', `task-${task.id}`, 'scripts', 'cleanup.sh');
  chmodSync(file, 0o755);
  writeFileSync(file, '#!/bin/sh\nexit 0\n');
  await ws['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '3', task: task.id, script: 'cleanup' });
  await r.plugin.lifecycle.idle();
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  assert.deepEqual(r.plugin.generator.status('app').leftovers, []);
});

test('kanban.env.cleanup runs the task\'s own snapshot\'s cleanup for a live and an ended task, whatever the project has now; the run message no longer guesses', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ tag: 'v1', cleanupExit: 2 });
  const task = r.task({ wt: 'a' });
  const ws = r.plugin.ws!;
  const c = client(true);
  await r.plugin.lifecycle.reconcile(task.id);
  await r.plugin.core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  r.publish({ tag: 'v2' });
  // An id of no script of the snapshot is not taken for its cleanup.
  await ws['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '1', task: task.id, script: 'teardown' });
  assert.equal(c.got.at(-1)?.t, 'kanban.error');
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')), []);
  await ws['kanban.env.cleanup']!(c, { t: 'kanban.env.cleanup', rid: '2', task: task.id });
  assert.equal(c.got.at(-1)?.t, 'kanban.env');
  await r.plugin.core.runner.waitFor(task.id, 'cleanup', ['failed'], 5000);
  assert.equal(r.plugin.core.view(task.id)?.cleanupFailures, 1);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await ws['kanban.env.cleanup']!(c, { t: 'kanban.env.cleanup', rid: '3', task: task.id });
  assert.equal(c.got.at(-1)?.t, 'kanban.env');
  await r.plugin.lifecycle.idle();
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')).map((s) => s.split(':')[1]), ['v1', 'v1']);
  await ws['kanban.env.cleanup']!(c, { t: 'kanban.env.cleanup', rid: '4', task: 4242 });
  assert.match(String((c.got.at(-1) as { message?: string }).message ?? ''), /no environment/);
});

test('a run has an id: status and logs by it are that run\'s, a queued run reads as running and a later run takes the log over', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ setup: 'sleep 0.4' });
  seat(r, 'rev');
  const task = r.task({ wt: 'a' });
  const post = await hookRig(t, r, () => ({ workerId: 'w9', floorId: 'app', taskId: task.id }));
  // The button's setup in worktree a is running; the agent's in rev waits for it, with an id of its own from the start.
  r.plugin.core.run(task, 'setup', { dir: r.wsDir('a'), repos: [] });
  const queued = await post({ op: 'run', script: 'setup' });
  assert.equal(queued.body.script, 'setup');
  assert.match(queued.body.runId, /^[a-z0-9]+$/);
  const q = await post({ op: 'status', script: 'setup', runId: queued.body.runId });
  assert.deepEqual([q.body.state.status, q.body.queued], ['running', true]);
  assert.deepEqual((await post({ op: 'logs', script: 'setup', runId: queued.body.runId })).body.text, '', 'the running setup\'s log is not this run\'s');
  assert.equal((await post({ op: 'status', script: 'setup' })).body.runId, queued.body.runId, 'without a run id: the latest run for the caller\'s worktree');
  const done = await (async () => {
    for (let i = 0; i < 100; i++) {
      const s = await post({ op: 'status', runId: queued.body.runId });
      if (s.body.state.status === 'ok') return s.body;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error('never ok');
  })();
  assert.equal(done.state.workspace, r.wsDir('rev'));
  // The run is followed by its id, and its log is read until a later run of the script takes the file over.
  const own = await post({ op: 'logs', script: 'setup', runId: queued.body.runId });
  assert.equal(own.body.superseded, undefined);
  const second = await post({ op: 'run', script: 'setup', force: true });
  assert.notEqual(second.body.runId, queued.body.runId);
  const old = await post({ op: 'logs', script: 'setup', runId: queued.body.runId });
  assert.deepEqual([old.body.superseded, old.body.text, old.body.state.status], [true, '', 'ok']);
  await settle(post, 'setup', 'ok');
  assert.equal((await post({ op: 'status', runId: 'nope' })).status, 404);
  assert.equal((await post({ op: 'status', runId: '../x' })).status, 400);
  assert.equal((await post({ op: 'logs', script: 'app', runId: queued.body.runId })).status, 400, 'a run id of another script');
});

test('status of a script gives the id and the state of one run: a worktree\'s failed setup does not read ok after another worktree\'s', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ setup: 'case "$OFFICE_WORKSPACE_DIR" in *bad) exit 1;; esac' });
  seat(r, 'bad');
  const task = r.task({ wt: 'good' });
  const post = await hookRig(t, r, () => ({ workerId: 'w9', floorId: 'app', taskId: task.id }));
  const bad = r.plugin.core.run(task, 'setup', { dir: r.wsDir('bad'), repos: [] }) as { runId: string };
  await r.plugin.core.runner.waitRun(task.id, bad.runId, 5000);
  const good = r.plugin.core.run(task, 'setup', { dir: r.wsDir('good'), repos: [] }) as { runId: string };
  await r.plugin.core.runner.waitRun(task.id, good.runId, 5000);
  const st = await post({ op: 'status', script: 'setup' });
  assert.deepEqual([st.body.runId, st.body.state.status], [bad.runId, 'failed']);
});

test('the cleanup message and the tab\'s run of the cleanup use the environment\'s own workspace, not the task\'s', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task({ wt: 'a' });
  const ws = r.plugin.ws!;
  const c = client(true);
  const other = r.plugin.core.run(task, 'setup', { dir: r.wsDir('b'), repos: [] }) as { runId: string };
  await r.plugin.core.runner.waitRun(task.id, other.runId, 5000);
  await ws['kanban.env.cleanup']!(c, { t: 'kanban.env.cleanup', rid: '1', task: task.id });
  await r.plugin.core.runner.waitFor(task.id, 'cleanup', ['failed'], 5000);
  await ws['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '2', task: task.id, script: 'cleanup' });
  await r.plugin.core.runner.waitFor(task.id, 'cleanup', ['running'], 5000);
  await r.plugin.core.runner.waitFor(task.id, 'cleanup', ['failed'], 5000);
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup')).map((s) => s.split(':').slice(4).join(':')), [r.wsDir('b'), r.wsDir('b')]);
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, 2);
});
