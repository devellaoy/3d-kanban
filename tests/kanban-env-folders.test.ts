// Where a run works: its folder and each repository's folder together, carried with the run (not read back
// from the names of its variables).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Floor } from '../src/server/floor.js';
import type { ProjectRepo } from '../src/shared/kanban/types.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

const wsOf = (r: EnvRig, wt: string) => ({ dir: r.wsDir(wt), repos: [] });

test('a repository whose id is `main` (or ends in -main) is one of the run\'s folders: its setup counts and the app starts', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  const dir = (name: string) => {
    const d = path.join(r.root, name);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const ws = { dir: r.wsDir('a'), repos: [{ id: 'app', dir: r.wsDir('a'), mainDir: dir('app') }, { id: 'main', dir: dir('main-wt'), mainDir: dir('main-co') }, { id: 'api-main', dir: dir('api-wt'), mainDir: dir('api-co') }] };
  assert.ok(typeof core.run(task, 'app', ws) !== 'string');
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.equal(r.seen().filter((s) => s.startsWith('setup:')).length, 1);
  assert.deepEqual(core.runner.lastRun(task.id, 'app')?.dirs, [ws.dir, ws.repos[1].dir, ws.repos[2].dir].sort());
});

test('stopping the app of one worktree after another worktree was set up leaves the cleanup the folder of the last started script', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  core.run(task, 'app', wsOf(r, 'a'));
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  const b = core.run(task, 'setup', wsOf(r, 'b'));
  assert.ok(typeof b !== 'string', String(b));
  assert.equal((await core.runner.waitRun(task.id, b.runId, 30_000)).status, 'ok');
  core.runner.stop(task.id, 'app');
  await core.runner.waitFor(task.id, 'app', ['stopped', 'failed'], 30_000);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  assert.deepEqual(r.seen().filter((s) => s.startsWith('cleanup:')), [`cleanup:v1:${task.id}:1:${r.wsDir('b')}`]);
});

test('several repositories: an app that runs from the target branch is not taken for the pull request\'s after that worktree was set up', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@example.test', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  const repo = (name: string) => {
    const dir = path.join(r.root, name);
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    writeFileSync(path.join(dir, 'f.txt'), name);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'first');
    return dir;
  };
  // The tester's workspace: one folder with a worktree of each repository, and the API's pull request beside them.
  const app = repo('app');
  const api = repo('api');
  const root = path.join(r.root, 'tester');
  mkdirSync(root);
  git(app, 'worktree', 'add', '-q', '--detach', path.join(root, 'app'));
  git(api, 'worktree', 'add', '-q', '--detach', path.join(root, 'api'));
  const pr = path.join(root, 'pr-7');
  git(api, 'worktree', 'add', '-q', '--detach', pr);
  r.ctx.project('app')!.repos = [{ id: 'app', name: 'app', dir: app, kind: 'git', primary: true }, { id: 'api', name: 'api', dir: api, kind: 'git' }] as ProjectRepo[];
  const task = r.task({ wt: null });
  r.ctx.floors.set('app', { dir: app, workers: { shellSpec: (id: string) => (id === 'w9' ? { info: { worktree: { path: path.join(root, 'app'), branch: 'b', base: 'x' }, repos: [{ floor: 'app~api', dir: api, path: path.join(root, 'api'), name: 'api' }] }, cwd: root } : undefined) } } as unknown as Floor);
  const handler = r.plugin.hook!['/office/tasks/env'];
  const server = createServer((req, res) => void handler(req, res, new URL(req.url ?? '/', 'http://x'), { workerId: 'w9', floorId: 'app', taskId: task.id }));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => void server.close());
  const post = async (body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/office/tasks/env`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const { core } = r.plugin;
  assert.equal((await post({ op: 'run', script: 'app' })).status, 200);
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  // The pull request's worktree is set up while the app of the target branch stays up: a run of its own, in the same workspace folder.
  const setup = await post({ op: 'run', script: 'setup', in: pr });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  assert.equal((await core.runner.waitRun(task.id, setup.body.runId, 30_000)).status, 'ok');
  assert.equal(r.seen().filter((s) => s.startsWith('setup:')).length, 2);
  const asked = await post({ op: 'run', script: 'app', in: pr });
  assert.match(String(asked.body.note), /already running from .*stop it first/, 'the app that is up is the target branch\'s');
});
