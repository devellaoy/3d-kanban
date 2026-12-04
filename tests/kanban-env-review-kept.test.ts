// A pull-request review's task keeps its worktrees after the review so a person can run the project's environment scripts from the
// task's Environment tab (integrations/env/kept.ts): the tester's when its environment ran in a `pr-<n>` folder inside it, else the
// main reviewer's. The task never gets a workspace of its own; the environment's cleanup, a Retry or the task's deletion take them away.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createEnvPlugin } from '../src/server/kanban/integrations/env/index.js';
import { KeptWorkspaces } from '../src/server/kanban/integrations/env/kept.js';
import { publishScripts, readKept, readTaskState } from '../src/server/kanban/integrations/env/store.js';
import type { KanbanTask } from '../src/shared/kanban/types.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ADA, engineFixture, makeRepo, type EngineFixture, type Rule } from './kanban-engine-fixture.js';
import { keptHolds, keptTaskOf } from '../src/server/kept-worktrees.js';
import { envRig } from './kanban-env-rig.js';

const skip = process.platform === 'win32'; // the scripts are sh ones
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'pipe' }).toString().trim();
const noFetch = async () => {
  throw new Error('no network');
};
const pr = (n: number) => ({ repo: 'acme/proj', number: n, title: `PR ${n}`, base: 'main', fork: false }) as never;
const TESTER = (reply: string, more: Partial<Rule> = {}): Rule => ({ when: 'Test what these pull requests change', reply, ...more });
const MAIN = (reply: string, more: Partial<Rule> = {}): Rule => ({ when: 'Review these pull requests', reply, ...more });
const APPROVED = 'Looks right.\nREVIEW: APPROVED';
const inReview = (x: KanbanTask) => x.status === 'review' && x.runState === 'idle';
const same = (a: string | undefined, b: string) => !!a && (existsSync(a) ? realpathSync(a) : a) === (existsSync(b) ? realpathSync(b) : b);
const branchLeft = (fx: EngineFixture, wt: string) => git(fx.dir, 'branch', '--list', 'office/*').includes(path.basename(wt));
/** A fetch that works: the pull request's head is a local branch `office-pr/<n>` (what the fetch would have made), so the reviewer's worktree is cut from it. */
const fetched = async () => undefined;
function prBranch(dir: string, n: number) {
  const was = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(dir, 'checkout', '-q', '-b', `office-pr/${n}`);
  writeFileSync(path.join(dir, `pr${n}.txt`), `pull request ${n}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', `PR ${n}`);
  git(dir, 'checkout', '-q', was);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, fn: () => boolean, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (!fn()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

/** An office with the env plugin on the engine's context and scripts published, whose cleanup needs its workspace folder to be there. */
async function office(t: Parameters<typeof envRig>[0], prGit: typeof noFetch = noFetch, repos?: Parameters<typeof engineFixture>[0] extends infer O ? (O extends { repos?: infer R } ? R : never) : never, cleanup = 'cd "$OFFICE_WORKSPACE_DIR" || exit 1') {
  const fx = await engineFixture({ engine: { prGit, restartStaggerMs: 50 }, ...(repos ? { repos } : {}) });
  t.after(() => fx.close());
  const rig = envRig(t);
  const dir = path.join(rig.root, 'published');
  const published = publishScripts(fx.ctx.filesDir, 'proj', rig.draft(dir, { cleanup }), dir);
  assert.ok(typeof published !== 'string', String(published));
  const env = createEnvPlugin(fx.ctx, { aliveMs: 50, killGraceMs: 300 });
  t.after(() => env.stop?.());
  return { fx, rig, env };
}

test('a review with a test keeps the tester\'s worktree when its environment ran in a pr folder, runs there, and the cleanup then removes it', { skip }, async (t) => {
  const { fx, rig, env } = await office(t);
  fx.setRules([TESTER('Tested it.', { delayMs: 3000 }), MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude', uiTest: true }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  const id = got.taskId;
  const wt = path.join(fx.dir, fx.workers.get(got.workerId!)!.worktree!.path);
  // What the tester does: the pull request's head in a worktree of its own inside its workspace, the environment set up there.
  const prDir = path.join(wt, 'pr-3');
  git(wt, 'worktree', 'add', '--detach', prDir, 'HEAD');
  const ran = env.core.run(fx.task(id), 'setup', { dir: prDir, repos: [{ id: 'proj', dir: prDir, mainDir: fx.dir }] });
  assert.ok(typeof ran !== 'string', String(ran));
  if (typeof ran === 'string') return;
  assert.equal((await env.core.runner.waitRun(id, ran.runId, 30_000)).status, 'ok');
  // An app the tester left running in the pr folder: recording the workspace as kept must not stop it.
  const ws0 = { dir: prDir, repos: [{ id: 'proj', dir: prDir, mainDir: fx.dir }] };
  assert.ok(typeof env.core.run(fx.task(id), 'app', ws0) !== 'string');
  assert.equal((await env.core.runner.waitFor(id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  const alive = env.core.runner.latestRunId(id, 'app');

  const done = await fx.waitTask(id, inReview, 'the review column', 40_000);
  assert.equal(done.workspace, undefined, 'the kept worktree never becomes the task\'s');
  assert.ok(existsSync(wt) && existsSync(prDir), 'the tester\'s worktree stays');
  assert.equal(readKept(fx.ctx.filesDir, id)?.kind, 'tester');
  assert.equal(env.core.runner.state(id, 'app').status, 'ready', 'the app is still running');
  assert.equal(env.core.runner.latestRunId(id, 'app'), alive, 'the same run');
  const ws = env.core.browserWorkspace(done);
  assert.ok(typeof ws === 'object' && same(ws.dir, prDir), `a button runs in the pr folder, not the target branch: ${JSON.stringify(ws)}`);
  const view = env.core.view(id);
  assert.equal(view?.runnable, true);
  assert.ok(same(view?.runsIn, prDir));
  assert.equal(fx.workers.list().length, 0);

  // Done: the environment's cleanup runs in the folder (it would fail if it was gone), and then the worktrees and the record go.
  fx.repo.updateTask(id, { status: 'done' });
  await env.lifecycle.reconcile(id);
  assert.ok(rig.seen().some((s) => s.startsWith('cleanup:') && s.endsWith(prDir)), rig.seen().join(' | '));
  assert.ok(!existsSync(wt) && !existsSync(prDir) && !branchLeft(fx, wt));
  assert.ok(!git(fx.dir, 'worktree', 'list').includes('pr-3'));
  assert.equal(readKept(fx.ctx.filesDir, id), undefined);
});

test('a review without a test keeps the reviewer\'s worktree, a Retry takes the earlier one away, and deleting the task removes the last', { skip }, async (t) => {
  const { fx, env } = await office(t, fetched);
  prBranch(fx.dir, 3);
  fx.setRules([MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude' }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  const id = got.taskId;
  const first = path.join(fx.dir, fx.workers.get(got.workerId!)!.worktree!.path);
  const done = await fx.waitTask(id, inReview, 'the review column', 40_000);
  assert.equal(done.workspace, undefined);
  assert.equal(readKept(fx.ctx.filesDir, id)?.kind, 'reviewer');
  assert.ok(existsSync(first), 'the reviewer\'s worktree stays');
  const ws = env.core.browserWorkspace(done);
  assert.ok(typeof ws === 'object' && same(ws.dir, first));
  const view = env.core.view(id);
  assert.equal(view?.runnable, true);
  assert.ok(same(view?.runsIn, first));

  // A Retry reviews again in a new worktree (the task is stopped by hand here: a finished review has no Retry of its own): the earlier one is dropped, and the new one kept when it ends.
  fx.repo.updateTask(id, { status: 'waiting', waitingReason: 'stopped', runState: 'idle' });
  assert.equal(await fx.engine.retry(id, ADA), undefined);
  await until('the first worktree to go', () => !existsSync(first), 30_000);
  await fx.waitTask(id, inReview, 'the review column again', 40_000);
  const second = readKept(fx.ctx.filesDir, id);
  assert.ok(second && !same(path.join(fx.dir, second.worktree.path), first) && existsSync(path.join(fx.dir, second.worktree.path)));

  // Deleting the task: the lifecycle takes the kept worktree away though the task is gone.
  fx.repo.deleteTask(id);
  await env.lifecycle.reconcile(id, true);
  assert.ok(!existsSync(path.join(fx.dir, second.worktree.path)));
  assert.equal(readKept(fx.ctx.filesDir, id), undefined);
});

test('a tester that did not run the environment in a folder of its own is sent home with its worktree removed, as before', { skip }, async (t) => {
  const { fx, env } = await office(t, fetched);
  prBranch(fx.dir, 3);
  fx.setRules([TESTER('Nothing to run.', { delayMs: 1500 }), MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude', uiTest: true }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  const wt = path.join(fx.dir, fx.workers.get(got.workerId!)!.worktree!.path);
  // The tester leaves its pr folder where it is (the prompt says so), without running the environment there: the office removes it with the rest.
  git(wt, 'worktree', 'add', '--detach', path.join(wt, 'pr-3'), 'HEAD');
  assert.equal(env.core.kept.has(got.taskId, 'tester'), false);
  await fx.waitTask(got.taskId, inReview, 'the review column', 40_000);
  await until('the tester\'s worktree to be removed', () => !existsSync(wt) && !branchLeft(fx, wt), 15_000);
  assert.ok(!git(fx.dir, 'worktree', 'list').includes('pr-3'), 'no entry of the pr folder is left in git');
  // No tester's worktree is kept, so the reviewer's is (the review of a project with scripts): it has its own record.
  assert.equal(readKept(fx.ctx.filesDir, got.taskId)?.kind, 'reviewer');
});

test('a run alive in the kept worktree is stopped when a Retry drops it, and the next Run starts in the new folder', { skip }, async (t) => {
  const { fx, env } = await office(t, fetched);
  prBranch(fx.dir, 3);
  fx.setRules([MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude' }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  const id = got.taskId;
  const done = await fx.waitTask(id, inReview, 'the review column', 40_000);
  const first = readKept(fx.ctx.filesDir, id)!;
  const ws = env.core.browserWorkspace(done);
  assert.ok(typeof ws === 'object');
  if (typeof ws === 'string') return;
  assert.ok(typeof env.core.run(done, 'app', ws) !== 'string');
  assert.equal((await env.core.runner.waitFor(id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  const stale = env.core.runner.latestRunId(id, 'app');

  fx.repo.updateTask(id, { status: 'waiting', waitingReason: 'stopped', runState: 'idle' });
  assert.equal(await fx.engine.retry(id, ADA), undefined);
  const again = await fx.waitTask(id, inReview, 'the review column again', 40_000);
  const second = readKept(fx.ctx.filesDir, id)!;
  assert.notEqual(second.worktree.path, first.worktree.path);
  assert.notEqual(env.core.runner.state(id, 'app').status, 'ready', 'the app of the dropped folder was stopped');
  const next = env.core.browserWorkspace(again);
  assert.ok(typeof next === 'object' && same(next.dir, path.join(fx.dir, second.worktree.path)));
  if (typeof next === 'string') return;
  const run = env.core.run(again, 'app', next);
  assert.ok(typeof run !== 'string', String(run));
  if (typeof run !== 'string') assert.notEqual(run.runId, stale, 'a new run, not the stale one joined');
  assert.equal((await env.core.runner.waitFor(id, 'app', ['ready', 'failed'], 30_000)).workspace && same(env.core.runner.state(id, 'app').workspace, next.dir), true);
});

test('a review whose heads were not checked out (a fork\'s pull request) keeps nothing: the worktree is the base branch, never run silently', { skip }, async (t) => {
  const { fx, env } = await office(t, fetched);
  fx.setRules([MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [{ ...(pr(3) as object), fork: true } as never], tool: 'claude' }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  const wt = path.join(fx.dir, fx.workers.get(got.workerId!)!.worktree!.path);
  const done = await fx.waitTask(got.taskId, inReview, 'the review column', 40_000);
  assert.equal(readKept(fx.ctx.filesDir, got.taskId), undefined);
  await until('the worktree to be removed', () => !existsSync(wt), 15_000);
  assert.notEqual(env.core.view(got.taskId)?.runnable, true);
  assert.equal(typeof env.core.browserWorkspace(done), 'string');
});

test('the same in a workspace of two repositories: a pr folder beside the worktrees goes with the tester, and nothing stays registered', { skip }, async (t) => {
  const api = path.join(mkdtempSync(path.join(tmpdir(), 'kept-api-')), 'api');
  makeRepo(api);
  const fx = await engineFixture({ engine: { prGit: fetched, restartStaggerMs: 50 }, repos: [{ id: 'api', name: 'api', kind: 'git', dir: api, remote: 'acme/api', primary: false }] });
  t.after(() => fx.close());
  prBranch(fx.dir, 3);
  fx.setRules([TESTER('Nothing to run.', { delayMs: 1500 }), MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude', uiTest: true }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  const info = fx.workers.get(got.workerId!)!;
  const root = path.dirname(path.join(fx.dir, info.worktree!.path));
  git(path.join(root, path.basename(api)), 'worktree', 'add', '--detach', path.join(root, 'pr-3'), 'HEAD');
  await fx.waitTask(got.taskId, inReview, 'the review column', 40_000);
  await until('the workspace to be gone', () => !existsSync(path.join(root, 'pr-3')), 15_000);
  assert.ok(!git(api, 'worktree', 'list').includes('pr-3'), 'no stale entry in the repository');
});

test('an office restart between the start of a review and its end does not lose that the head was checked out: the reviewer\'s worktree is still kept', { skip }, async (t) => {
  const { fx } = await office(t, fetched);
  prBranch(fx.dir, 3);
  fx.setRules([MAIN(APPROVED, { delayMs: 2500 })]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude' }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  fx.restartEngine();
  await fx.waitTask(got.taskId, inReview, 'the review column', 40_000);
  assert.equal(readKept(fx.ctx.filesDir, got.taskId)?.kind, 'reviewer');
});

test('after a restart a round whose heads were not checked out still keeps nothing', { skip }, async (t) => {
  const { fx } = await office(t, fetched);
  fx.setRules([MAIN(APPROVED, { delayMs: 2500 })]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [{ ...(pr(3) as object), fork: true } as never], tool: 'claude' }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  fx.restartEngine();
  await fx.waitTask(got.taskId, inReview, 'the review column', 40_000);
  assert.equal(readKept(fx.ctx.filesDir, got.taskId), undefined);
});

test('Stop, then Retry: the earlier tester\'s workspace of two repositories goes, its pr folder and git\'s entry too', { skip }, async (t) => {
  const api = path.join(mkdtempSync(path.join(tmpdir(), 'kept-api-')), 'api');
  makeRepo(api);
  const { fx, env } = await office(t, fetched, [{ id: 'api', name: 'api', kind: 'git', dir: api, remote: 'acme/api', primary: false }]);
  prBranch(fx.dir, 3);
  fx.setRules([TESTER('Slow.', { delayMs: 8000 }), MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude', uiTest: true }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  const info = fx.workers.get(got.workerId!)!;
  const root = path.dirname(path.join(fx.dir, info.worktree!.path));
  git(path.join(root, path.basename(api)), 'worktree', 'add', '--detach', path.join(root, 'pr-3'), 'HEAD');
  await until('the tester to work', () => fx.workers.get(got.workerId!)?.status === 'working');
  // As the tester would: its app started from the environment in the pr folder.
  const prDir = path.join(root, 'pr-3');
  const started = env.core.run(fx.task(got.taskId), 'app', { dir: prDir, repos: [{ id: 'proj', dir: prDir, mainDir: fx.dir }] });
  assert.ok(typeof started !== 'string', String(started));
  assert.equal((await env.core.runner.waitFor(got.taskId, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  const stale = env.core.runner.latestRunId(got.taskId, 'app');
  assert.equal(await fx.engine.stop(got.taskId, ADA), undefined);
  await fx.waitTask(got.taskId, (x) => x.status === 'waiting' && x.waitingReason === 'stopped', 'the stop', 20_000);
  fx.setRules([TESTER('Quick.'), MAIN(APPROVED)]);
  assert.equal(await fx.engine.retry(got.taskId, ADA), undefined);
  await until('the earlier workspace to be gone', () => !existsSync(path.join(root, 'pr-3')) && !existsSync(path.join(root, path.basename(api))), 20_000);
  assert.ok(!git(api, 'worktree', 'list').includes('pr-3'), 'no stale entry in the repository');
  assert.notEqual(env.core.runner.state(got.taskId, 'app').status, 'ready', 'the app of the removed folder was stopped');
  const done = await fx.waitTask(got.taskId, inReview, 'the review column', 40_000);
  const ws = env.core.browserWorkspace(done);
  assert.ok(typeof ws === 'object', String(ws));
  if (typeof ws === 'string') return;
  const next = env.core.run(done, 'app', ws);
  assert.ok(typeof next !== 'string', String(next));
  if (typeof next !== 'string') assert.notEqual(next.runId, stale, 'a new run, not the old one joined');
  assert.equal((await env.core.runner.waitFor(got.taskId, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.ok(same(env.core.runner.state(got.taskId, 'app').workspace, ws.dir), 'running in the new folder');
});

/** A review of two repositories whose tester ran the setup in `pr-3` and was stopped; the Retry then replaces it (its environment is dirty in the workspace that goes). */
async function stoppedTester(t: Parameters<typeof envRig>[0], cleanup?: string) {
  const api = path.join(mkdtempSync(path.join(tmpdir(), 'kept-api-')), 'api');
  makeRepo(api);
  const o = await office(t, fetched, [{ id: 'api', name: 'api', kind: 'git', dir: api, remote: 'acme/api', primary: false }], cleanup);
  const { fx, env } = o;
  prBranch(fx.dir, 3);
  fx.setRules([TESTER('Slow.', { delayMs: 8000 }), MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude', uiTest: true }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') throw new Error(got);
  const root = path.dirname(path.join(fx.dir, fx.workers.get(got.workerId!)!.worktree!.path));
  const prDir = path.join(root, 'pr-3');
  git(path.join(root, path.basename(api)), 'worktree', 'add', '--detach', prDir, 'HEAD');
  await until('the tester to work', () => fx.workers.get(got.workerId!)?.status === 'working');
  const ran = env.core.run(fx.task(got.taskId), 'setup', { dir: prDir, repos: [{ id: 'proj', dir: prDir, mainDir: fx.dir }] });
  assert.ok(typeof ran !== 'string', String(ran));
  if (typeof ran !== 'string') assert.equal((await env.core.runner.waitRun(got.taskId, ran.runId, 30_000)).status, 'ok');
  assert.equal(await fx.engine.stop(got.taskId, ADA), undefined);
  await fx.waitTask(got.taskId, (x) => x.status === 'waiting' && x.waitingReason === 'stopped', 'the stop', 20_000);
  fx.setRules([TESTER('Quick.'), MAIN(APPROVED)]);
  return { ...o, id: got.taskId, root, prDir, api };
}

test('Stop, Retry, Done: the environment the stopped tester made is cleaned up in its folder before it goes, and nothing is left at Done', { skip }, async (t) => {
  const { fx, rig, env, id, root, prDir } = await stoppedTester(t);
  assert.equal(await fx.engine.retry(id, ADA), undefined);
  await until('the earlier workspace to be gone', () => !existsSync(prDir), 30_000);
  assert.ok(rig.seen().some((s) => s.startsWith('cleanup:') && s.endsWith(prDir)), `the cleanup ran in the folder: ${rig.seen().join(' | ')}`);
  assert.equal(env.core.runner.state(id, 'cleanup').status, 'ok');
  assert.ok(!existsSync(root));
  await fx.waitTask(id, inReview, 'the review column', 40_000);
  await until('the reviewer to have left', () => readKept(fx.ctx.filesDir, id)?.kind === 'reviewer');
  fx.repo.updateTask(id, { status: 'done' });
  await env.lifecycle.reconcile(id);
  assert.ok(!existsSync(path.join(fx.ctx.filesDir, 'env', 'tasks', `task-${id}`)), 'the environment and its slot are gone');
  assert.equal(readKept(fx.ctx.filesDir, id), undefined);
  assert.equal(git(fx.dir, 'worktree', 'list').split('\n').length, 1, 'no worktree is left');
});

test('Stop, Retry with a failing cleanup: the old workspace stays on disk and on record, prune\'s reader lists it, and it goes once a cleanup succeeds', { skip }, async (t) => {
  const flag = path.join(mkdtempSync(path.join(tmpdir(), 'kept-flag-')), 'ok');
  const { fx, rig, env, id, root, prDir } = await stoppedTester(t, `cd "$OFFICE_WORKSPACE_DIR" || exit 1\n[ -f ${flag} ] || exit 1`);
  assert.equal(await fx.engine.retry(id, ADA), undefined);
  await fx.waitTask(id, inReview, 'the review column', 40_000);
  await until('the new reviewer\'s worktree to be kept', () => readKept(fx.ctx.filesDir, id)?.kind === 'reviewer'); // the card is in Review a moment before the reviewer has left
  assert.ok(existsSync(prDir), 'the folder the environment is in stays');
  const rec = readKept(fx.ctx.filesDir, id);
  assert.ok(rec, 'and is on record');
  // The fixture's data folder is not laid out as an office's: the record is copied into one, as prune finds it.
  const office = mkdtempSync(path.join(tmpdir(), 'kept-office-'));
  mkdirSync(path.join(office, '.agent-office', 'kanban', 'env', 'kept'), { recursive: true });
  copyFileSync(path.join(fx.ctx.filesDir, 'env', 'kept', `${id}.json`), path.join(office, '.agent-office', 'kanban', 'env', 'kept', `${id}.json`));
  const holds = keptHolds([office]);
  assert.ok(holds.some((h) => h.taskId === id && keptTaskOf(holds, prDir) === id), 'prune\'s reader lists it');
  // Nothing but the cleanup starts while it is to be done in the old folder: a setup in another folder is refused, the state is untouched,
  // and a Run never goes to the old folder (the previous round's code) but to the newest review's.
  const task = fx.task(id);
  const newest = readKept(fx.ctx.filesDir, id)!;
  const newDir = path.join(fx.dir, newest.worktree.path);
  const refused = env.core.run(task, 'setup', { dir: newDir, repos: [{ id: 'proj', dir: newDir, mainDir: fx.dir }] });
  assert.match(String(refused), /still has to be cleaned up in .*its cleanup failed there.*run the cleanup first/);
  assert.ok(same(readTaskState(fx.ctx.filesDir, id)?.lastWorkspace?.dir, prDir), 'the state still names the old folder');
  const where = env.core.browserWorkspace(task);
  assert.ok(typeof where === 'object' && same(where.dir, newDir), 'a button never runs in the leftover');
  assert.ok(same(env.core.view(id)?.runsIn, newDir));
  // The cleanup succeeds now: in the OLD folder, with the old variables; then the leftover goes and a Run starts in the newest folder.
  writeFileSync(flag, '');
  const cleaned = env.core.run(task, 'cleanup', env.core.browserWorkspace(task, true) as never);
  assert.ok(typeof cleaned !== 'string', String(cleaned));
  if (typeof cleaned !== 'string') assert.equal((await env.core.runner.waitRun(id, cleaned.runId, 30_000)).status, 'ok');
  assert.ok(rig.seen().filter((m) => m.startsWith('cleanup:') && m.endsWith(prDir)).length >= 2, rig.seen().join(' | '));
  await until('the leftover to go', () => !existsSync(root) && !existsSync(prDir));
  assert.equal(readKept(fx.ctx.filesDir, id)?.kind, 'reviewer');
  assert.equal(readKept(fx.ctx.filesDir, id)?.extra, undefined);
  const next = env.core.run(task, 'app', env.core.browserWorkspace(task) as never);
  assert.ok(typeof next !== 'string', String(next));
  assert.equal((await env.core.runner.waitFor(id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.ok(same(env.core.runner.state(id, 'app').workspace, newDir));
  fx.repo.updateTask(id, { status: 'done' });
  await env.lifecycle.reconcile(id);
  assert.equal(readKept(fx.ctx.filesDir, id), undefined);
});

test('a leftover\'s removal that a succeeding cleanup starts in the background ends last, and the record keep() wrote meanwhile stays', { skip }, async (t) => {
  const { fx, env } = await office(t);
  const task = fx.newTask();
  const tree = (name: string) => {
    const rel = path.join('..', `${path.basename(fx.dir)}.worktrees`, name);
    git(fx.dir, 'worktree', 'add', '-b', `office/${name}`, path.resolve(fx.dir, rel));
    return { worktree: { path: rel, branch: `office/${name}`, base: 'main' } };
  };
  const old = tree('old-tester');
  const fresh = tree('new-reviewer');
  // The environment's cleanup as core.ts has it: failing at first (the Retry), then succeeding, which starts the leftovers' removal
  // beside the change that ran it (EnvCore.changed). That removal's own cleanup call is the slow one, so it ends last.
  let fails = true;
  let calls = 0;
  let background: Promise<void> | undefined;
  const kept: KeptWorkspaces = new KeptWorkspaces(fx.ctx, async () => {
    if (fails) return false;
    if (++calls === 1) background = kept.dropLeftovers(task.id);
    else await sleep(300);
    return true;
  });
  assert.equal(await kept.retire(task.id, old), 'keep');
  assert.equal(readKept(fx.ctx.filesDir, task.id)?.kind, 'leftover');
  fails = false;
  await kept.keep(task.id, fresh, 'reviewer');
  assert.ok(background, 'the removal was started while keep() ran');
  await background;
  const rec = readKept(fx.ctx.filesDir, task.id);
  assert.equal(rec?.kind, 'reviewer', 'the new record is still there');
  assert.equal(rec?.worktree.path, fresh.worktree.path);
  assert.equal(rec?.extra, undefined);
  assert.ok(!existsSync(path.resolve(fx.dir, old.worktree.path)), 'the leftover went');
  // The plugin's own reader finds the new workspace: a Run has a folder.
  const where = env.core.browserWorkspace(fx.task(task.id));
  assert.ok(typeof where === 'object' && same(where.dir, path.resolve(fx.dir, fresh.worktree.path)), JSON.stringify(where));
  await kept.dropKept(task.id);
  assert.equal(readKept(fx.ctx.filesDir, task.id), undefined);
});

test('a release removes the kept worktree while runs are still refused, and the view after it has no folder to run in', { skip }, async (t) => {
  const { fx, env } = await office(t, fetched);
  prBranch(fx.dir, 3);
  fx.setRules([MAIN(APPROVED)]);
  const got = await fx.engine.reviewPrs({ project: 'proj', prs: [pr(3)], tool: 'claude' }, ADA);
  assert.ok(typeof got !== 'string', String(got));
  if (typeof got === 'string') return;
  const id = got.taskId;
  const task = await fx.waitTask(id, inReview, 'the review column', 40_000);
  await until('the reviewer\'s worktree to be kept', () => readKept(fx.ctx.filesDir, id)?.kind === 'reviewer');
  const ws = env.core.browserWorkspace(task);
  assert.ok(typeof ws === 'object');
  const dir = (ws as { dir: string }).dir;
  // What a Run from another window gets while the worktree is being removed.
  const drop = env.core.kept.dropKept.bind(env.core.kept);
  let during: unknown;
  env.core.kept.dropKept = async (taskId, kind) => {
    during = { releasing: env.core.runner.isReleasing(taskId), run: env.core.run(task, 'setup', ws as never) };
    await drop(taskId, kind);
  };
  await env.lifecycle.release(id);
  assert.deepEqual([(during as { releasing: boolean }).releasing, typeof (during as { run: unknown }).run], [true, 'string'], JSON.stringify(during));
  assert.ok(!existsSync(dir), 'the worktree is gone');
  assert.equal(readKept(fx.ctx.filesDir, id), undefined);
  assert.ok(!existsSync(path.join(fx.ctx.filesDir, 'env', 'tasks', `task-${id}`)), 'no run took the slot again');
  const view = env.core.view(id);
  assert.equal(view?.runsIn, undefined);
  assert.ok(!view?.runnable);
});
