// integrations/changes: a task's whole change, its commits and one commit's diff, read from a real
// git repository in a temp folder: a base branch (main), a feature branch with two commits, and an
// uncommitted edit plus a new file in the task's worktree.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createChangesPlugin } from '../src/server/kanban/integrations/changes/index.js';
import { Changes } from '../src/server/changes.js';
import type { ChangesState } from '../src/shared/protocol.js';
import { HASH_RE, parseNameStatus, parseNumstat } from '../src/server/kanban/integrations/changes/git.js';
import type { KanbanBranchList, KanbanChangesList, KanbanCommitChanges, KanbanCommitList, KanbanRepoChanges, KanbanUncommitted } from '../src/shared/kanban/types.js';
import { def, makeCtx, WHO } from './kanban-integrations-ctx.js';
import { liveFits } from '../src/client/kanban/changesmodel.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' } }).trim();

/** The repository of setup(), made once (a dozen git processes) and copied for each test: it holds no path of its own. */
let template: string | undefined;
after(() => template && rmSync(template, { recursive: true, force: true }));
function makeTemplate(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-changes-template-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'feature');
  writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
  git(dir, 'commit', '-q', '-am', 'first change');
  // `other` shares feature's first commit and has one of its own: against it feature is one commit and b.txt.
  git(dir, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(dir, 'c.txt'), 'sea\n');
  git(dir, 'add', 'c.txt');
  git(dir, 'commit', '-q', '-m', 'other change');
  git(dir, 'checkout', '-q', 'feature');
  writeFileSync(path.join(dir, 'b.txt'), 'bee\n');
  git(dir, 'add', 'b.txt');
  git(dir, 'commit', '-q', '-m', 'second change');
  git(dir, 'checkout', '-q', 'main');
  return dir;
}

/** A project checkout on main with a feature branch of two commits, and a worktree of that branch with uncommitted work. */
function setup() {
  const ctx = makeCtx();
  const dir = path.join(ctx.tmp, 'proj');
  cpSync((template ??= makeTemplate()), dir, { recursive: true });
  const floor = def('proj', dir);
  (ctx.projects as () => unknown[]) = () => [floor];
  ctx.project = (id: string) => (id === 'proj' ? floor : undefined);
  ctx.repos = (id: string) => (id === 'proj' ? [{ id: 'proj', name: 'proj', kind: 'git' as const, dir, primary: true }] : []);
  const plugin = createChangesPlugin(ctx, { fetch: false });
  return { ctx, dir, plugin };
}

async function get<T>(plugin: ReturnType<typeof createChangesPlugin>, url: string): Promise<{ status: number; body: T; handled: boolean }> {
  let status = 0;
  let text = '';
  const res = {
    writeHead(s: number) {
      status = s;
      return res;
    },
    end(b?: string) {
      text = b ?? '';
    },
  } as unknown as ServerResponse;
  const u = new URL(url, 'http://x');
  const handled = await plugin.http!['/api/kanban/tasks/']({ method: 'GET' } as IncomingMessage, res, u, WHO);
  return { status, body: (text ? JSON.parse(text) : undefined) as T, handled };
}

test('changes from the branch in the project checkout (no workspace)', async () => {
  const { ctx, plugin } = setup();
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T', branch: 'feature' });
  const list = await get<KanbanChangesList>(plugin, `/api/kanban/tasks/${task.id}/changes`);
  assert.equal(list.status, 200);
  assert.equal(list.body.project, 'proj');
  assert.equal(list.body.repos[0].primary, true);
  assert.equal(list.body.repos[0].source, 'checkout');
  assert.equal(list.body.repos[0].branch, 'feature');
  assert.equal(list.body.repos[0].base, 'main');

  const ch = await get<KanbanRepoChanges>(plugin, `/api/kanban/tasks/${task.id}/changes?repo=proj`);
  assert.equal(ch.status, 200);
  assert.deepEqual(ch.body.files.map((f) => [f.path, f.status, f.additions, f.deletions]), [
    ['a.txt', 'modified', 1, 0],
    ['b.txt', 'added', 1, 0],
  ]);
  assert.match(ch.body.diff, /^\+two$/m);
  assert.equal(ch.body.truncated, false);
  assert.equal(ch.body.workingTree, null);

  const cs = await get<KanbanCommitList>(plugin, `/api/kanban/tasks/${task.id}/commits?repo=proj`);
  assert.deepEqual(cs.body.commits.map((c) => c.subject), ['second change', 'first change']);
  assert.equal(cs.body.uncommitted, null);
  assert.ok(cs.body.commits.every((c) => HASH_RE.test(c.hash) && c.author === 'T' && !Number.isNaN(Date.parse(c.date))));

  const first = cs.body.commits[1];
  const one = await get<KanbanCommitChanges>(plugin, `/api/kanban/tasks/${task.id}/commit?repo=proj&hash=${first.hash.slice(0, 10)}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.commit.hash, first.hash);
  assert.deepEqual(one.body.files.map((f) => f.path), ['a.txt']);
});

test('changes from the task worktree include its uncommitted work', async () => {
  const { ctx, dir, plugin } = setup();
  const wt = path.join(dir, '.agent-office', 'worktrees', 't1');
  git(dir, 'worktree', 'add', '-q', wt, 'feature');
  writeFileSync(path.join(wt, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(path.join(wt, 'new.txt'), 'fresh\n');
  const base = git(dir, 'rev-parse', 'main');
  const task = ctx.repo.createTask({
    project: 'proj',
    title: 'x',
    tool: 'claude',
    usePlan: false,
    planApproval: 'auto',
    useReview: false,
    createdBy: 'T',
    branch: 'feature',
    workspace: { worktree: { path: '.agent-office/worktrees/t1', branch: 'feature', base, from: 'main' } },
  });
  const ch = await get<KanbanRepoChanges>(plugin, `/api/kanban/tasks/${task.id}/changes?repo=proj`);
  assert.equal(ch.body.source, 'worktree');
  assert.equal(ch.body.files.length, 2);
  assert.ok(ch.body.workingTree);
  const wtFiles = ch.body.workingTree!.files.map((f) => [f.path, f.status]);
  assert.deepEqual(wtFiles, [
    ['a.txt', 'modified'],
    ['new.txt', 'untracked'],
  ]);
  assert.match(ch.body.workingTree!.diff, /^\+three$/m);
  assert.match(ch.body.workingTree!.diff, /^\+fresh$/m);
  const cs = await get<KanbanCommitList>(plugin, `/api/kanban/tasks/${task.id}/commits?repo=proj`);
  assert.equal(cs.body.commits.length, 2);
  assert.equal(cs.body.uncommitted, 2);
});

test('a worktree’s uncommitted work is measured against HEAD, not the base', async () => {
  // The view's Uncommitted mode shows this answer, even while it follows the worker live (#316).
  const { ctx, dir, plugin } = setup();
  const wt = path.join(dir, '.agent-office', 'worktrees', 't2');
  git(dir, 'worktree', 'add', '-q', wt, 'feature');
  const base = git(dir, 'rev-parse', 'main');
  const task = ctx.repo.createTask({
    project: 'proj',
    title: 'x',
    tool: 'claude',
    usePlan: false,
    planApproval: 'auto',
    useReview: false,
    createdBy: 'T',
    branch: 'feature',
    workspace: { worktree: { path: '.agent-office/worktrees/t2', branch: 'feature', base, from: 'main' } },
  });
  const url = `/api/kanban/tasks/${task.id}/changes?repo=proj`;
  // a.txt has a committed line ("two"); edited again, only the new line is uncommitted.
  writeFileSync(path.join(wt, 'a.txt'), 'one\ntwo\nthree\n');
  let wtd = (await get<KanbanRepoChanges>(plugin, url)).body.workingTree!;
  assert.deepEqual(wtd.files.map((f) => [f.path, f.additions, f.deletions]), [['a.txt', 1, 0]]);
  assert.match(wtd.diff, /^\+three$/m);
  assert.doesNotMatch(wtd.diff, /^\+two$/m);
  // Put back as the base has it: nothing against the base, but uncommitted against HEAD all the same.
  writeFileSync(path.join(wt, 'a.txt'), 'one\n');
  wtd = (await get<KanbanRepoChanges>(plugin, url)).body.workingTree!;
  assert.deepEqual(wtd.files.map((f) => [f.path, f.status, f.additions, f.deletions]), [['a.txt', 'modified', 0, 1]]);
  assert.match(wtd.diff, /^-two$/m);
  // The cheap count the live view goes by says the same, from git status alone.
  writeFileSync(path.join(wt, 'new.txt'), 'fresh\n');
  const count = await get<KanbanUncommitted>(plugin, `/api/kanban/tasks/${task.id}/uncommitted?repo=proj`);
  assert.deepEqual(count.body, { taskId: task.id, repo: 'proj', uncommitted: 2 });
});

test('the uncommitted count is null without a worktree', async () => {
  const { ctx, plugin } = setup();
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T', branch: 'feature' });
  const count = await get<KanbanUncommitted>(plugin, `/api/kanban/tasks/${task.id}/uncommitted?repo=proj`);
  assert.equal(count.status, 200);
  assert.equal(count.body.uncommitted, null);
});

test('a commit hash is validated and must be one of the task’s own commits', async () => {
  const { ctx, dir, plugin } = setup();
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T', branch: 'feature' });
  for (const bad of ['', 'HEAD', 'abc', 'ABCDEF1', '--output=x', 'a'.repeat(41), 'main..feature']) {
    const r = await get<{ error: string }>(plugin, `/api/kanban/tasks/${task.id}/commit?repo=proj&hash=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400, bad);
  }
  // The base commit is in the repository but not in base..branch.
  const baseSha = git(dir, 'rev-parse', 'main');
  const r = await get<{ error: string }>(plugin, `/api/kanban/tasks/${task.id}/commit?repo=proj&hash=${baseSha}`);
  assert.equal(r.status, 404);
  // Another repository id, and another task.
  assert.equal((await get(plugin, `/api/kanban/tasks/${task.id}/commits?repo=other`)).status, 404);
  assert.equal((await get(plugin, `/api/kanban/tasks/${task.id}/commits?repo=..%2Fx`)).status, 400);
  assert.equal((await get(plugin, `/api/kanban/tasks/999/changes`)).status, 404);
  // Not its path: left to the other plugins.
  assert.equal((await get(plugin, `/api/kanban/tasks/${task.id}/reports`)).handled, false);
});

test('base= measures the change against another branch', async () => {
  const { ctx, dir, plugin } = setup();
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T', branch: 'feature' });
  const q = `/api/kanban/tasks/${task.id}`;
  const ch = await get<KanbanRepoChanges>(plugin, `${q}/changes?repo=proj&base=other`);
  assert.equal(ch.status, 200);
  assert.equal(ch.body.base, 'other');
  assert.equal(ch.body.baseChosen, 'other');
  assert.equal(ch.body.baseCommit, git(dir, 'rev-parse', 'other'));
  // Where feature left `other` (its first commit), not other's tip: what the change is measured from.
  assert.equal(ch.body.forkCommit, git(dir, 'merge-base', 'other', 'feature'));
  assert.notEqual(ch.body.forkCommit, ch.body.baseCommit);
  // The list names the default base's: the view matches a live checkout's base against it.
  const listed = await get<KanbanChangesList>(plugin, `${q}/changes`);
  assert.equal(listed.body.repos[0].forkCommit, git(dir, 'rev-parse', 'main'));
  assert.deepEqual(ch.body.files.map((f) => f.path), ['b.txt']);
  const cs = await get<KanbanCommitList>(plugin, `${q}/commits?repo=proj&base=other`);
  assert.deepEqual(cs.body.commits.map((c) => c.subject), ['second change']);
  assert.equal(cs.body.baseChosen, 'other');
  // Only a commit of the new range; the default list is untouched.
  const firstSha = git(dir, 'rev-parse', 'feature~1');
  assert.equal((await get(plugin, `${q}/commit?repo=proj&hash=${firstSha}&base=other`)).status, 404);
  assert.equal((await get(plugin, `${q}/commit?repo=proj&hash=${cs.body.commits[0].hash}&base=other`)).status, 200);
  const dflt = await get<KanbanRepoChanges>(plugin, `${q}/changes?repo=proj`);
  assert.equal(dflt.body.base, 'main');
  assert.equal(dflt.body.baseChosen, undefined);
  // An unknown branch answers with an error but still names the head.
  const un = await get<KanbanRepoChanges>(plugin, `${q}/changes?repo=proj&base=nope`);
  assert.equal(un.status, 200);
  assert.match(un.body.error ?? '', /nope/);
  assert.equal(un.body.headCommit, git(dir, 'rev-parse', 'feature'));
  assert.equal(un.body.baseChosen, 'nope');
  // A branch of unrelated history has nothing to measure from: said so, rather than git's own error or the whole history as commits.
  git(dir, 'checkout', '-q', '--orphan', 'pages');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'pages');
  git(dir, 'checkout', '-q', '-f', 'main');
  const orphan = await get<KanbanCommitList>(plugin, `${q}/commits?repo=proj&base=pages`);
  assert.match(orphan.body.error ?? '', /shares no history/);
  assert.deepEqual(orphan.body.commits, []);
  for (const bad of ['-x', 'a..b', 'a b', '']) {
    for (const kind of ['changes', 'commits', 'commit']) assert.equal((await get(plugin, `${q}/${kind}?repo=proj&base=${encodeURIComponent(bad)}&hash=abcdef1`)).status, 400, `${kind} ${bad}`);
  }
});

test('branches lists the names without HEAD and office-pr ones', async () => {
  const { ctx, dir, plugin } = setup();
  git(dir, 'branch', 'office-pr/1', 'main');
  git(dir, 'branch', 'office/t-1', 'main');
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T', branch: 'feature' });
  const r = await get<KanbanBranchList>(plugin, `/api/kanban/tasks/${task.id}/branches?repo=proj`);
  assert.equal(r.status, 200);
  assert.deepEqual([...r.body.branches].sort(), ['feature', 'main', 'office/t-1', 'other']);
  assert.equal(r.body.branches[r.body.branches.length - 1], 'office/t-1');
  assert.equal(r.body.truncated, false);
  assert.equal(r.body.repo, 'proj');
  assert.equal((await get(plugin, `/api/kanban/tasks/${task.id}/branches?repo=nope`)).status, 404);
});

test('a task without a branch says so rather than failing', async () => {
  const { ctx, plugin } = setup();
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T' });
  const ch = await get<KanbanRepoChanges>(plugin, `/api/kanban/tasks/${task.id}/changes?repo=proj`);
  assert.equal(ch.status, 200);
  assert.ok(ch.body.error);
  assert.deepEqual(ch.body.files, []);
});

test('git -z output parsing: renames and binary files', () => {
  assert.deepEqual(parseNameStatus('M\0a.txt\0R100\0old.txt\0new.txt\0A\0b.bin\0'), [
    { path: 'a.txt', status: 'modified' },
    { path: 'new.txt', oldPath: 'old.txt', status: 'renamed' },
    { path: 'b.bin', status: 'added' },
  ]);
  const nums = parseNumstat('3\t1\ta.txt\0' + '0\t0\t\0old.txt\0new.txt\0' + '-\t-\tb.bin\0');
  assert.deepEqual(nums.get('a.txt'), { additions: 3, deletions: 1, binary: false });
  assert.deepEqual(nums.get('new.txt'), { additions: 0, deletions: 0, binary: false });
  assert.deepEqual(nums.get('b.bin'), { additions: 0, deletions: 0, binary: true });
});

test('the live Changes state names its HEAD, so an amend is noticed', async () => {
  const { dir } = setup();
  git(dir, 'checkout', '-q', 'feature');
  const states: ChangesState[] = [];
  const changes = new Changes(dir, 'main', (id) => (id === 'w1' ? { name: 'W', cwd: dir, rel: '' } : undefined), () => undefined, {
    state: (st) => void states.push(st),
    toast() {},
    refreshGitHub() {},
  });
  try {
    const next = async (n: number) => {
      for (let i = 0; i < 750 && states.length < n; i++) await new Promise((r) => setTimeout(r, 20));
      return states[n - 1];
    };
    changes.watch('w1', 'c1');
    const before = await next(1);
    assert.equal(before.head, git(dir, 'rev-parse', 'HEAD'));
    // Same count and subject, another commit.
    git(dir, 'commit', '-q', '--amend', '--no-edit', '--date', '2001-01-01T00:00:00');
    changes.watch('w1', 'c2');
    const after = await next(3);
    assert.equal(after.ahead, before.ahead);
    assert.equal(after.subject, before.subject);
    assert.notEqual(after.head, before.head);
    assert.equal(after.head, git(dir, 'rev-parse', 'HEAD'));
  } finally {
    changes.stop();
  }
});

/** The live state of `target`, once (the worker `w1`). */
async function liveState(dir: string, base: string | undefined, target: { cwd: string; rel: string; worktreeBase?: string; baseBranch?: string | null }): Promise<ChangesState> {
  const states: ChangesState[] = [];
  const changes = new Changes(dir, base, (id) => (id === 'w1' ? { name: 'W', ...target } : undefined), () => undefined, { state: (st) => void states.push(st), toast() {}, refreshGitHub() {} });
  try {
    changes.watch('w1', 'c1');
    for (let i = 0; i < 750 && !states.length; i++) await new Promise((r) => setTimeout(r, 20));
    return states[0];
  } finally {
    changes.stop();
  }
}

test('the live list is Default’s only when it measures from the same commit: a local base ahead of origin’s isn’t', async () => {
  const { ctx, dir, plugin } = setup();
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T', branch: 'feature' });
  const info = async () => (await get<KanbanChangesList>(plugin, `/api/kanban/tasks/${task.id}/changes`)).body.repos[0];
  // The checkout is on the task's branch here (the live side reads it), so the base branch is named.
  ctx.repos = (id: string) => (id === 'proj' ? [{ id: 'proj', name: 'proj', kind: 'git' as const, dir, primary: true, baseBranch: 'main' }] : []);
  git(dir, 'checkout', '-q', 'feature');
  // No origin: both measure from where feature left the local main.
  const same = await liveState(dir, 'main', { cwd: dir, rel: '' });
  assert.equal(same.baseCommit, git(dir, 'rev-parse', 'main'));
  assert.equal(liveFits(same, await info()), 'fits');
  // Origin's main stays where it was; the local one gets feature's first commit (merged, not pushed).
  git(dir, 'update-ref', 'refs/remotes/origin/main', git(dir, 'rev-parse', 'main'));
  git(dir, 'update-ref', 'refs/heads/main', git(dir, 'rev-parse', 'feature~1'));
  const ahead = await liveState(dir, 'main', { cwd: dir, rel: '' });
  const listed = await info();
  assert.equal(listed.base, 'origin/main');
  // The office's answer has both of feature's files; the live list, from the local main's tip, only the second commit's.
  const whole = await get<KanbanRepoChanges>(plugin, `/api/kanban/tasks/${task.id}/changes?repo=proj`);
  assert.deepEqual(whole.body.files.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
  assert.deepEqual(ahead.files.map((f) => f.path), ['b.txt']);
  assert.equal(liveFits(ahead, listed), 'differs');
});

test('a rebase while the view is open: the list read before it says nothing, the one read after it decides', async () => {
  const { ctx, dir, plugin } = setup();
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T', branch: 'feature' });
  const info = async () => (await get<KanbanChangesList>(plugin, `/api/kanban/tasks/${task.id}/changes`)).body.repos[0];
  // The checkout is on the task's branch here (the live side reads it), so the base branch is named.
  ctx.repos = (id: string) => (id === 'proj' ? [{ id: 'proj', name: 'proj', kind: 'git' as const, dir, primary: true, baseBranch: 'main' }] : []);
  git(dir, 'checkout', '-q', 'feature');
  // A side repository's worktree: measured live from the commit it was cut from, with no base branch of its own.
  const cut = git(dir, 'rev-parse', 'main');
  const target = { cwd: dir, rel: '', worktreeBase: cut, baseBranch: null };
  const before = await info();
  assert.equal(liveFits(await liveState(dir, 'main', target), before), 'fits');
  // main moves on, and feature is rebased onto it.
  git(dir, 'checkout', '-q', 'main');
  writeFileSync(path.join(dir, 'm.txt'), 'main\n');
  git(dir, 'add', 'm.txt');
  git(dir, 'commit', '-q', '-m', 'main moves');
  git(dir, 'checkout', '-q', 'feature');
  git(dir, 'rebase', '-q', 'main');
  const rebased = await liveState(dir, 'main', target);
  // Still from the old cut commit: main's own m.txt is in the live list.
  assert.ok(rebased.files.some((f) => f.path === 'm.txt'));
  assert.equal(liveFits(rebased, before), 'unknown');
  const fresh = await info();
  assert.equal(fresh.forkCommit, git(dir, 'rev-parse', 'main'));
  assert.equal(liveFits(rebased, fresh), 'differs');
  assert.ok(!(await get<KanbanRepoChanges>(plugin, `/api/kanban/tasks/${task.id}/changes?repo=proj`)).body.files.some((f) => f.path === 'm.txt'));
});

test('two branches on one commit: the live list has Default’s files but another branch’s name and pull-request target', async () => {
  const { ctx, dir, plugin } = setup();
  const task = ctx.repo.createTask({ project: 'proj', title: 'x', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'T', branch: 'feature' });
  // The base branch is release, which sits on main's commit; the office was opened on main.
  git(dir, 'branch', 'release', 'main');
  ctx.repos = (id: string) => (id === 'proj' ? [{ id: 'proj', name: 'proj', kind: 'git' as const, dir, primary: true, baseBranch: 'release' }] : []);
  git(dir, 'checkout', '-q', 'feature');
  const listed = (await get<KanbanChangesList>(plugin, `/api/kanban/tasks/${task.id}/changes`)).body.repos[0];
  const live = await liveState(dir, 'main', { cwd: dir, rel: '' });
  assert.equal(listed.base, 'release');
  assert.equal(live.baseCommit, listed.forkCommit);
  assert.equal(live.base, 'main');
  assert.equal(live.prBase, 'main');
  assert.equal(liveFits(live, listed), 'differs');
  // Measured against release itself, it is Default's.
  assert.equal(liveFits(await liveState(dir, 'release', { cwd: dir, rel: '' }), listed), 'fits');
});
