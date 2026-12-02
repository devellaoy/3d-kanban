import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Floor } from '../src/server/floor.js';
import type { ProjectRepo } from '../src/shared/kanban/types.js';
import { instructionsBlock } from '../src/server/kanban/engine/instructions-block.js';
import { envParams, taskFields, taskWorkspace } from '../src/server/kanban/integrations/env/params.js';
import { allocateSlot, isPrepared, listTaskEnvIds, projectScripts, publishScripts, readDraftSet, readTaskState } from '../src/server/kanban/integrations/env/store.js';
import { def, makeCtx } from './kanban-integrations-ctx.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

const wsOf = (r: EnvRig, wt: string) => ({ dir: r.wsDir(wt), repos: [] });
const until = async (what: string, fn: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 20));
  }
};
const draftSet = (dir: string) => readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>;

test('a project whose id is `tasks` starts its tasks without environment instructions, and its scripts never meet the tasks\' folders', { skip }, (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'env-tasks-'));
  const ctx = makeCtx([def('tasks', root)]);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(ctx.tmp, { recursive: true, force: true });
  });
  const task = ctx.repo.createTask({ project: 'tasks', title: 'T', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'tester' });
  assert.equal(projectScripts(ctx.filesDir, 'tasks'), undefined);
  // What every agent's start composes: it must not throw for this project.
  assert.equal(typeof instructionsBlock(ctx, () => '', task, ctx.repos('tasks')), 'string');
  // With scripts published, a task's environment and the project's scripts are apart.
  allocateSlot(ctx.filesDir, task.id);
  const rig = envRig(t);
  const dir = path.join(root, 'draft');
  assert.ok(typeof publishScripts(ctx.filesDir, 'tasks', rig.draft(dir), dir) !== 'string');
  assert.ok(projectScripts(ctx.filesDir, 'tasks'));
  assert.deepEqual(listTaskEnvIds(ctx.filesDir), [task.id]);
  assert.equal(readTaskState(ctx.filesDir, task.id)?.slot, 1);
});

test('a draft edited in its own folder while its cleanup runs from there is another version: the request is refused, not joined', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  const dir = path.join(r.root, 'd');
  const gate = path.join(r.root, 'gate');
  /** Replaces the cleanup by a rename, so a shell that reads the old file keeps it. */
  const cleanupIs = (tag: string) => {
    const tmp = path.join(r.root, `cleanup-${tag}`);
    writeFileSync(tmp, `#!/bin/sh\necho "cleanup:${tag}" >> ${r.marks}\nwhile [ ! -f ${gate} ]; do sleep 0.05; done\n`);
    chmodSync(tmp, 0o755);
    renameSync(tmp, path.join(dir, 'cleanup.sh'));
  };
  r.draft(dir, { tag: 'A', cleanupExit: 2 });
  core.run(task, 'setup', wsOf(r, 'gen'), draftSet(dir));
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  core.run(task, 'cleanup', wsOf(r, 'gen'), draftSet(dir));
  assert.equal((await core.runner.waitFor(task.id, 'cleanup', ['failed', 'ok'], 5000)).status, 'failed');
  // The corrected draft's cleanup runs straight from the draft's folder (the old snapshot stays until it succeeds).
  cleanupIs('B');
  const b = core.run(task, 'cleanup', wsOf(r, 'gen'), draftSet(dir));
  assert.ok(typeof b !== 'string', String(b));
  await until('B cleanup', () => r.seen().includes('cleanup:B'));
  cleanupIs('C');
  const c = core.run(task, 'cleanup', wsOf(r, 'gen'), draftSet(dir));
  assert.ok(typeof c === 'string' && /Another version of the cleanup is running/.test(c), `refused, not joined: ${JSON.stringify(c)}`);
  writeFileSync(gate, '');
  assert.equal((await core.runner.waitRun(task.id, b.runId, 5000)).status, 'ok');
  assert.equal(r.seen().includes('cleanup:C'), false);
});

test('a setup that fails when run again takes the worktree\'s prepared mark away: the next app start runs the setup', { skip }, async (t) => {
  const r = envRig(t);
  const broken = path.join(r.root, 'broken');
  r.publish({ setup: `if [ -f ${broken} ]; then exit 3; fi` });
  const task = r.task();
  const { core } = r.plugin;
  const ws = wsOf(r, 'a');
  const setups = () => r.seen().filter((s) => s.startsWith('setup:')).length;
  const first = core.run(task, 'setup', ws, undefined, true);
  assert.ok(typeof first !== 'string');
  assert.equal((await core.runner.waitRun(task.id, first.runId, 5000)).status, 'ok');
  assert.equal(isPrepared(r.ctx.filesDir, task.id, ws.dir), true);
  writeFileSync(broken, '');
  const again = core.run(task, 'setup', ws, undefined, true);
  assert.ok(typeof again !== 'string');
  assert.equal((await core.runner.waitRun(task.id, again.runId, 5000)).status, 'failed');
  assert.equal(isPrepared(r.ctx.filesDir, task.id, ws.dir), false, 'the earlier success no longer counts');
  // An app does not skip the setup: it runs (and fails) again, so the app does not start.
  const app = core.run(task, 'app', ws);
  assert.ok(typeof app !== 'string');
  assert.equal((await core.runner.waitRun(task.id, app.runId, 5000)).status, 'failed');
  assert.equal(setups(), 3);
  rmSync(broken);
  const ok = core.run(task, 'app', ws);
  assert.ok(typeof ok !== 'string');
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 5000)).status, 'ready');
  assert.equal(setups(), 4);
  assert.equal(isPrepared(r.ctx.filesDir, task.id, ws.dir), true);
});

test('an agent\'s run and a button\'s run get the same variables for a task\'s plain folders', { skip }, (t) => {
  const r = envRig(t);
  r.publish();
  const checkout = path.join(r.root, 'app');
  const docs = path.join(r.root, 'docs');
  mkdirSync(docs, { recursive: true });
  const project = r.ctx.project('app')!;
  project.repos = [
    { id: 'app', name: 'app', dir: checkout, kind: 'git', primary: true },
    { id: 'docs', name: 'docs', dir: docs, kind: 'folder' },
    { id: 'other', name: 'other', dir: path.join(r.root, 'other'), kind: 'folder' },
  ] as ProjectRepo[];
  const task = r.task({ wt: 'a' });
  r.ctx.repo.updateTask(task.id, { repoIds: ['docs'] });
  const now = r.ctx.repo.getTask(task.id)!;
  r.ctx.floors.set('app', { dir: checkout, workers: { shellSpec: (id: string) => (id === 'w9' ? { info: { worktree: { path: 'wt/a', branch: 'b', base: 'x' } }, cwd: r.wsDir('a') } : undefined) } } as unknown as Floor);
  const agent = r.plugin.core.workerWorkspace({ workerId: 'w9', floorId: 'app' }, now)!;
  const button = taskWorkspace(project, now);
  assert.deepEqual(agent.repos.map((x) => x.id), ['app', 'docs'], 'the chosen folder, not the one left out');
  const vars = (workspace: typeof agent) => envParams({ filesDir: r.ctx.filesDir, task: taskFields(now), slot: 1, workspace });
  assert.deepEqual(vars(agent), vars(button));
  assert.equal(vars(agent).OFFICE_REPO_DOCS_DIR, docs);
  assert.equal(vars(agent).OFFICE_CHECKOUT_DOCS_DIR, docs);
});

test('the cleanup of a deleted task still runs with its owner\'s sign-ins', { skip }, async (t) => {
  const r = envRig(t);
  (r.ctx as { runAs?: unknown }).runAs = { claudeReady: () => true, why: () => '', apply: (owner: string, env: Record<string, string>) => void (env.TEST_OWNER = owner) };
  r.publish({ setup: `echo "owner-setup:$TEST_OWNER" >> ${r.marks}`, cleanup: `echo "owner-cleanup:$TEST_OWNER" >> ${r.marks}` });
  const task = r.task();
  const { core } = r.plugin;
  const s = core.run(task, 'setup', wsOf(r, 'a'));
  assert.ok(typeof s !== 'string');
  assert.equal((await core.runner.waitRun(task.id, s.runId, 5000)).status, 'ok');
  assert.equal(readTaskState(r.ctx.filesDir, task.id)?.owner, 'acc1');
  r.ctx.repo.deleteTask(task.id);
  await r.plugin.lifecycle.reconcile(task.id, true);
  assert.deepEqual(r.seen().filter((x) => x.startsWith('owner-')), ['owner-setup:acc1', 'owner-cleanup:acc1']);
});
