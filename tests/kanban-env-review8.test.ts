import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ProjectRepo } from '../src/shared/kanban/types.js';
import { draftDirOf } from '../src/server/kanban/integrations/env/generate.js';
import { RunBook } from '../src/server/kanban/integrations/env/runs.js';
import { hasTaskEnv, readDraftSet, readProjectRecord, readTaskState } from '../src/server/kanban/integrations/env/store.js';
import { client, WHO } from './kanban-integrations-ctx.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

const wsOf = (r: EnvRig, wt: string) => ({ dir: r.wsDir(wt), repos: [] });
const draftSet = (dir: string) => readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a review of pull requests in two repositories: the scripts get them, by the project\'s repository ids', (t) => {
  const r = envRig(t);
  r.publish();
  r.ctx.project('app')!.repos = [
    { id: 'app', name: 'app', dir: path.join(r.root, 'app'), kind: 'git', primary: true, remote: 'acme/web' },
    { id: 'back-end', name: 'back-end', dir: path.join(r.root, 'api'), kind: 'git', remote: 'acme/api' },
  ] as ProjectRepo[];
  const task = r.task();
  r.ctx.repo.appendEvent(task.id, 'pr.review', { by: 'tester', prs: ['acme/web#12', 'acme/api#7'], request: { project: 'app', prs: [{ repo: 'acme/web', number: 12 }, { repo: 'Acme/API', number: 7 }] } });
  const p = r.plugin.core.prepare(task, wsOf(r, 'a'));
  assert.ok(typeof p !== 'string', String(p));
  assert.equal(p.params.OFFICE_TASK_PRS, 'app#12,back-end#7');
  // A task with no review has none.
  const plain = r.plugin.core.prepare(r.task(), wsOf(r, 'b'));
  assert.ok(typeof plain !== 'string');
  assert.equal(plain.params.OFFICE_TASK_PRS, '');
});

test('a task that has ended runs nothing new, from a button either: its cleaned environment does not come back', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  const s = core.run(task, 'setup', wsOf(r, 'a'));
  assert.ok(typeof s !== 'string');
  await core.runner.waitRun(task.id, s.runId, 30_000);
  // Done keeps the worktree.
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false, 'cleaned up and removed');
  const done = r.ctx.repo.getTask(task.id)!;
  assert.ok(done.workspace, 'the worktree is still there');
  const c = client(false);
  for (const script of ['setup', 'app', 'cleanup']) {
    await r.plugin.ws!['kanban.env.run']!(c, { t: 'kanban.env.run', rid: script, task: task.id, script });
    assert.equal(c.got.at(-1)?.t, 'kanban.error', script);
    assert.equal(typeof core.run(done, script, wsOf(r, 'a')), 'string', script);
  }
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false, 'no slot was taken again');
  const view = core.view(task.id)!;
  assert.equal(view.ended, true);
  assert.equal(view.runnable, undefined);
});

test('the cleanup of an ended task that failed can still be run again', async (t) => {
  const r = envRig(t);
  const broken = path.join(r.root, 'broken');
  writeFileSync(broken, '');
  r.publish({ cleanup: `if [ -f ${broken} ]; then exit 2; fi` });
  const task = r.task();
  const { core } = r.plugin;
  const s = core.run(task, 'setup', wsOf(r, 'a'));
  assert.ok(typeof s !== 'string');
  await core.runner.waitRun(task.id, s.runId, 30_000);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true, 'kept after the failed cleanup');
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.cleanupFailures, 1);
  rmSync(broken);
  const c = client(false);
  await r.plugin.ws!['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '1', task: task.id, script: 'cleanup' });
  assert.equal(c.got.at(-1)?.t, 'kanban.env');
  await r.plugin.lifecycle.idle();
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
});

test('an app that ends by itself with exit 0 after it was ready does not pass the publish gate', async (t) => {
  const r = envRig(t);
  r.ctx.settings.setProject('app', { environmentInstructions: 'Use the scripts' });
  await r.plugin.generator.onSettingsSaved('app', WHO);
  const id = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  const task = r.ctx.repo.getTask(id)!;
  const dir = draftDirOf(r.ctx.filesDir, id);
  r.draft(dir, { app: 'echo up; sleep 0.2; exit 0' });
  const set = draftSet(dir);
  const { core } = r.plugin;
  const ws = wsOf(r, 'gen');
  core.run(task, 'setup', ws, set);
  assert.equal((await core.runner.waitFor(id, 'setup', ['ok', 'failed'], 30_000)).status, 'ok');
  core.run(task, 'app', ws, set);
  assert.equal((await core.runner.waitFor(id, 'app', ['failed', 'stopped'], 30_000)).status, 'stopped');
  core.run(task, 'cleanup', ws, set);
  assert.equal((await core.runner.waitFor(id, 'cleanup', ['ok', 'failed'], 30_000)).status, 'ok');
  const refused = r.plugin.generator.publish(id, 'app', dir);
  assert.ok(typeof refused === 'string' && /no passing test run/.test(refused) && /app \(/.test(refused), JSON.stringify(refused));
});

test('a version switch stops the old app whose id the new version gives its setup', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  const ws = wsOf(r, 'gen');
  const a = (r.draft(path.join(r.root, 'da'), { tag: 'A' }), draftSet(path.join(r.root, 'da')));
  core.run(task, 'app', ws, a);
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  const pid = core.runner.lastRun(task.id, 'app')!.pid!;
  // Version B: `app` is now the setup's id, the app is `web`.
  const db = path.join(r.root, 'db');
  const m = r.draft(db, { tag: 'B' });
  m.scripts.find((s) => s.kind === 'start')!.id = 'web';
  m.scripts.find((s) => s.kind === 'setup')!.id = 'app';
  writeFileSync(path.join(db, 'env.json'), JSON.stringify(m));
  const b = core.run(task, 'app', ws, draftSet(db));
  assert.ok(typeof b !== 'string', String(b));
  assert.equal((await core.runner.waitRun(task.id, b.runId, 30_000)).status, 'ok');
  assert.ok(r.seen().some((s) => s.startsWith('cleanup:A')) && r.seen().some((s) => s.startsWith('setup:B')));
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(alive(pid), false, 'the old version\'s app is gone');
});

test('the run book keeps a task with a run that is still going, however many tasks come after it', () => {
  const book = new RunBook();
  const live = book.newId();
  book.put(1, live, { script: 'app', status: 'ready' });
  const ended = book.newId();
  book.put(2, ended, { script: 'setup', status: 'ok' });
  for (let task = 3; task < 160; task++) book.put(task, book.newId(), { script: 'setup', status: 'ok' });
  assert.equal(book.get(1, live)?.status, 'ready');
  assert.equal(book.get(2, ended), undefined, 'ended runs of the oldest tasks still go');
});
