import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Floor } from '../src/server/floor.js';
import { hasTaskEnv, isPrepared, readTaskState } from '../src/server/kanban/integrations/env/store.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

const wsOf = (r: EnvRig, wt: string) => ({ dir: r.wsDir(wt), repos: [] });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a tester runs the app from the pull request\'s worktree inside its workspace with --in: that code, that folder in the variables', { skip }, async (t) => {
  const r = envRig(t);
  const code = (where: string) => `echo "code:$(cat version.txt):${where}" >> ${r.marks}`;
  r.publish({ setup: code('setup:$OFFICE_REPO_APP_DIR'), app: `${code('app:$OFFICE_WORKSPACE_DIR')}; echo up; exec sleep 60` });
  // A real repository: the tester's worktree on the target branch, and the pull request's head in a worktree of its own inside it.
  const main = path.join(r.root, 'app');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@example.test', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  git(main, 'init', '-q');
  writeFileSync(path.join(main, 'version.txt'), 'target\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'target');
  const mine = path.join(r.root, 'tester');
  git(main, 'worktree', 'add', '-q', '--detach', mine);
  const pr = path.join(mine, 'pr-7');
  git(mine, 'worktree', 'add', '-q', '--detach', pr);
  writeFileSync(path.join(pr, 'version.txt'), 'pull-request\n');
  mkdirSync(path.join(mine, 'plain'));
  const task = r.task({ wt: null });
  r.ctx.floors.set('app', { dir: main, workers: { shellSpec: (id: string) => (id === 'w9' ? { info: { worktree: { path: mine, branch: 'b', base: 'x' } }, cwd: mine } : undefined) } } as unknown as Floor);
  const handler = r.plugin.hook!['/office/tasks/env'];
  const server = createServer((req, res) => void handler(req, res, new URL(req.url ?? '/', 'http://x'), { workerId: 'w9', floorId: 'app', taskId: task.id }));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => void server.close());
  const post = async (body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/office/tasks/env`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const { core } = r.plugin;
  const started = await post({ op: 'run', script: 'app' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  // Asked for the other worktree while it runs: it is not taken for that one.
  const busy = await post({ op: 'run', script: 'app', in: pr });
  assert.match(busy.body.note, /stop it first/);
  await post({ op: 'stop', script: 'app' });
  await core.runner.waitFor(task.id, 'app', ['stopped', 'failed'], 30_000);
  const inPr = await post({ op: 'run', script: 'app', in: pr });
  assert.equal(inPr.status, 200, JSON.stringify(inPr.body));
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  const seen = r.seen().filter((s) => s.startsWith('code:'));
  assert.equal(seen.length, 4, seen.join(' | '));
  assert.match(seen[0], /^code:target:setup:.*tester$/);
  assert.match(seen[1], /^code:target:app:.*tester$/);
  assert.match(seen[2], /^code:pull-request:setup:.*tester\/pr-7$/, 'the setup ran for the pull request\'s worktree');
  assert.match(seen[3], /^code:pull-request:app:.*tester\/pr-7$/, 'the app is the pull request\'s code');
  // Only a worktree of the task's repository, inside the caller's own workspace.
  assert.equal((await post({ op: 'run', script: 'app', in: r.root })).status, 400);
  assert.equal((await post({ op: 'run', script: 'app', in: main })).status, 400);
  assert.equal((await post({ op: 'run', script: 'app', in: 'pr-7' })).status, 400);
  const plain = await post({ op: 'run', script: 'app', in: path.join(mine, 'plain') });
  assert.equal(plain.status, 400, 'a folder inside the worktree is not a worktree');
  assert.match(plain.body.error, /worktree of one of this task's repositories/);
});

test('a setup refused for a folder that is gone leaves the environment\'s cleanup variables alone', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  const a = core.run(task, 'setup', wsOf(r, 'a'));
  assert.ok(typeof a !== 'string');
  assert.equal((await core.runner.waitRun(task.id, a.runId, 30_000)).status, 'ok');
  const gone = path.join(r.root, 'gone');
  const b = core.run(task, 'setup', { dir: gone, repos: [] }, undefined, true);
  assert.ok(typeof b !== 'string', String(b));
  assert.equal((await core.runner.waitRun(task.id, b.runId, 30_000)).status, 'failed');
  assert.equal(core.runner.runInfo(task.id, b.runId)?.status, 'failed', 'the refused attempt is in the run history');
  const st = readTaskState(r.ctx.filesDir, task.id)!;
  assert.equal(st.params?.OFFICE_WORKSPACE_DIR, r.wsDir('a'));
  assert.equal(st.workspace, r.wsDir('a'));
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup:')), [`cleanup:v1:${task.id}:1:${r.wsDir('a')}`]);
});

test('a cleanup that fails half-way: the worktree is not prepared any more, the next app start sets up again, and closing the task stops that app', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ cleanupExit: 2 });
  const task = r.task();
  const { core } = r.plugin;
  const ws = wsOf(r, 'a');
  const setups = () => r.seen().filter((s) => s.startsWith('setup:')).length;
  const s = core.run(task, 'setup', ws);
  assert.ok(typeof s !== 'string');
  assert.equal((await core.runner.waitRun(task.id, s.runId, 30_000)).status, 'ok');
  assert.equal(isPrepared(r.ctx.filesDir, task.id, ws.dir), true);
  const c = core.run(task, 'cleanup', ws);
  assert.ok(typeof c !== 'string');
  assert.equal((await core.runner.waitRun(task.id, c.runId, 30_000)).status, 'failed');
  assert.equal(isPrepared(r.ctx.filesDir, task.id, ws.dir), false, 'what the cleanup began to undo is not set up');
  const st = readTaskState(r.ctx.filesDir, task.id)!;
  assert.ok(st.dirty && st.params, 'what a retry needs stays');
  // The card changing does not set it up again by itself.
  await r.plugin.lifecycle.reconcile(task.id);
  assert.equal(setups(), 1);
  core.run(task, 'app', ws);
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.equal(setups(), 2, 'the app start ran the setup again');
  const pid = core.runner.lastRun(task.id, 'app')!.pid!;
  // The task ends while the failed cleanup waits for its button: the app goes all the same.
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(alive(pid), false);
  assert.notEqual(core.runner.state(task.id, 'app').status, 'ready');
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true, 'the environment is kept for the retry');
});
