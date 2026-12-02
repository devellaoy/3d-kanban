// The one rule of script versions: a task's scripts are frozen from the moment a setup starts until a cleanup
// has succeeded; while the environment is clean every run takes the newest (the project's, or the draft).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { contentHash, hasTaskEnv, projectScripts, readDraftSet, readLog, readTaskState, removeProjectScripts, taskScripts, writeProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

const wsOf = (r: EnvRig, wt: string) => ({ dir: r.wsDir(wt), repos: [] });
const draftSet = (dir: string) => readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>;
/** Runs a script and waits for its end (an app: until it is ready); the final status. */
async function go(r: EnvRig, taskId: number, script: string, wt: string, draft?: ReturnType<typeof draftSet>) {
  const got = r.plugin.core.run(r.ctx.repo.getTask(taskId)!, script, wsOf(r, wt), draft);
  if (typeof got === 'string') return got;
  if (script === 'app') return (await r.plugin.core.runner.waitFor(taskId, 'app', ['ready', 'failed'], 30_000)).status;
  return (await r.plugin.core.runner.waitRun(taskId, got.runId, 30_000)).status;
}
const marks = (r: EnvRig, kind: string) => r.seen().filter((s) => s.startsWith(`${kind}:`)).map((s) => s.split(':').slice(0, 2).join(':'));

test('published scripts made again do not reach an environment that is set up; after its cleanup the next setup takes them', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ tag: 'v1' });
  const task = r.task();
  const { core } = r.plugin;
  assert.equal(await go(r, task.id, 'setup', 'a'), 'ok');
  r.publish({ tag: 'v2' });
  assert.equal(core.view(task.id)?.scriptsNewer, true);
  // Another worktree's setup, a setup asked for again and an app all run the scripts the environment was made with.
  assert.equal(await go(r, task.id, 'setup', 'b'), 'ok');
  assert.equal(await go(r, task.id, 'setup', 'a'), 'ok');
  assert.equal(await go(r, task.id, 'app', 'a'), 'ready');
  assert.deepEqual(marks(r, 'setup'), ['setup:v1', 'setup:v1', 'setup:v1']);
  // The cleanup is the old version's too, with the environment's own variables; then the environment is clean.
  assert.equal(await go(r, task.id, 'cleanup', 'a'), 'ok');
  assert.deepEqual(marks(r, 'cleanup'), ['cleanup:v1']);
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.dirty, undefined);
  assert.equal(core.view(task.id)?.scriptsNewer, false, 'the next run takes the new ones');
  assert.equal(await go(r, task.id, 'setup', 'a'), 'ok');
  assert.equal(marks(r, 'setup').at(-1), 'setup:v2');
  assert.equal(contentHash(taskScripts(r.ctx.filesDir, task.id)!), contentHash(projectScripts(r.ctx.filesDir, 'app')!));
});

test('a cleanup that fails keeps the old scripts: nothing of the new version runs until one has succeeded', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ tag: 'v1', cleanupExit: 2 });
  const task = r.task();
  assert.equal(await go(r, task.id, 'setup', 'a'), 'ok');
  r.publish({ tag: 'v2' });
  assert.equal(await go(r, task.id, 'cleanup', 'a'), 'failed');
  assert.equal(await go(r, task.id, 'setup', 'a'), 'ok');
  assert.equal(marks(r, 'setup').at(-1), 'setup:v1');
  // The task ends: the environment is cleaned with the version that made it, and kept when that fails.
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id, false, true);
  assert.deepEqual(marks(r, 'cleanup'), ['cleanup:v1', 'cleanup:v1']);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true);
});

test('a changed draft: its setup and apps are refused while the earlier draft\'s environment is there, its cleanup is tried on that environment, then it is taken', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const da = path.join(r.root, 'da');
  const db = path.join(r.root, 'db');
  // The first draft's cleanup is broken.
  r.draft(da, { tag: 'A', cleanupExit: 2 });
  assert.equal(await go(r, task.id, 'setup', 'gen', draftSet(da)), 'ok');
  assert.equal(await go(r, task.id, 'cleanup', 'gen', draftSet(da)), 'failed');
  r.draft(db, { tag: 'B' });
  for (const script of ['setup', 'app']) {
    const refused = await go(r, task.id, script, 'other', draftSet(db));
    assert.match(refused, /run the cleanup first \(office-tasks env run --draft .*db cleanup/, script);
  }
  assert.equal(contentHash(taskScripts(r.ctx.filesDir, task.id)!), contentHash(draftSet(da)), 'the snapshot is still the draft that made the environment');
  // The fixed cleanup runs on the environment as it was made (its worktree), whoever asks from wherever.
  assert.equal(await go(r, task.id, 'cleanup', 'other', draftSet(db)), 'ok');
  assert.equal(r.seen().at(-1), `cleanup:B:${task.id}:1:${r.wsDir('gen')}`);
  assert.equal(await go(r, task.id, 'setup', 'gen', draftSet(db)), 'ok');
  assert.equal(contentHash(taskScripts(r.ctx.filesDir, task.id)!), contentHash(draftSet(db)), 'the draft is the snapshot now');
  // Closing the task cleans with it.
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(marks(r, 'cleanup').at(-1), 'cleanup:B');
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
});

test('a task that ends with a changed draft never tried is cleaned with the draft that made its environment', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  r.draft(path.join(r.root, 'da'), { tag: 'A' });
  assert.equal(await go(r, task.id, 'setup', 'gen', draftSet(path.join(r.root, 'da'))), 'ok');
  r.draft(path.join(r.root, 'db'), { tag: 'B' });
  assert.equal(typeof (await go(r, task.id, 'setup', 'gen', draftSet(path.join(r.root, 'db')))), 'string');
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.deepEqual(marks(r, 'cleanup'), ['cleanup:A']);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
});

test('scripts the project no longer has serve the environment they made until it is cleaned, and set nothing up after that', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  assert.equal(await go(r, task.id, 'setup', 'a'), 'ok');
  // The environment instructions were emptied.
  removeProjectScripts(r.ctx.filesDir, 'app');
  assert.equal(await go(r, task.id, 'app', 'a'), 'ready', 'the environment that exists still runs');
  assert.equal(await go(r, task.id, 'cleanup', 'a'), 'ok');
  for (const script of ['setup', 'app']) assert.match(await go(r, task.id, script, 'a'), /no published scripts/, script);
  assert.equal(marks(r, 'setup').length, 1);
  assert.equal(core.view(task.id), undefined, 'nothing to run on the tab');
  // The browsers were told so: the last message of the cleanup is not a running one.
  const last = r.ctx.sent.filter((m) => m.msg.t === 'kanban.env' && m.msg.taskId === task.id).at(-1)!.msg as { view: { scripts: unknown[]; cleanup: { status: string } } };
  assert.deepEqual([last.view.scripts.length, last.view.cleanup.status], [0, 'idle']);
  assert.equal(core.scripts(task), undefined);
});

// Node scripts run on every platform, so this one is not skipped: the sh set is only ever refused, never run.
test('on Windows a setup refused for its .sh scripts leaves the task unfrozen: regenerated Node scripts reach the same task', async (t) => {
  const r = envRig(t, { platform: 'win32' });
  r.publish({ tag: 'v1' });
  const task = r.task();
  assert.equal(await go(r, task.id, 'setup', 'a'), 'failed');
  const state = readTaskState(r.ctx.filesDir, task.id);
  assert.match(readLog(r.ctx.filesDir, task.id, 'setup', 0).text, /couldn't start setup\.sh: on Windows a script must be a Node script/);
  assert.equal(state?.dirty, undefined, 'a refused setup made nothing: no dirty mark');
  assert.equal(state?.runs.setup?.pid, undefined);
  // The scripts are regenerated as Node scripts: the same task's setup now runs them.
  r.publish({ tag: 'v2', node: true });
  assert.equal(await go(r, task.id, 'setup', 'a'), 'ok');
  assert.deepEqual(marks(r, 'setup'), ['setup:v2']);
  assert.equal(contentHash(taskScripts(r.ctx.filesDir, task.id)!), contentHash(projectScripts(r.ctx.filesDir, 'app')!));
  assert.equal(await go(r, task.id, 'cleanup', 'a'), 'ok');
});
