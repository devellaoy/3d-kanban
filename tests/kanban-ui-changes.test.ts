// The task's Changes view (kanban/changesview.ts) without the DOM (kanban/changesmodel.ts): one row
// shape for upstream's live files and the office's, the modes a repository offers, the repository ↔
// floor id mapping of upstream's Changes messages, when the live data can stand in, the PR badge, and
// the branch picked to compare against (its storage, its query, what it lets through).

import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_CHOICES_MAX, LatestReads, PendingChecks, baseChoice, baseKey, baseQuery, branchLine, branchMoved, liveFits, repoBlocked, withBaseChoice, changesModes, floorOfRepo, httpNeeds, liveFloor, liveRow, prOfRepo, uncommittedNow, repoOfFloor, sortRepos, stepRow, taskRow } from '../src/client/kanban/changesmodel.js';
import { buildTree, treeOrder } from '../src/client/ui/filetree.js';
import { FileListState } from '../src/client/kanban/changeslistmodel.js';
import { parseRepoFloorId, repoFloorId } from '../src/shared/kanban/repofloor.js';
import { repoFloorId as serverRepoFloorId } from '../src/server/kanban/projects.js';
import type { ChangedFile, WorkerRepo } from '../src/shared/protocol.js';

const live = (over: Partial<ChangedFile>): ChangedFile => ({ path: 'a.ts', status: 'M', additions: 1, deletions: 2, binary: false, uncommitted: false, sig: 's1', ...over });
const repo = (floor: string, pr?: number): WorkerRepo => ({ floor, name: floor, dir: '/x', path: 'x', branch: 'b', base: 'c', ...(pr ? { pr: { number: pr, url: 'u' } } : {}) });

test('live and task files become the same row', () => {
  assert.deepEqual(liveRow(live({})), { path: 'a.ts', letter: 'M', tone: 'M', word: 'modified', additions: 1, deletions: 2, binary: false, uncommitted: false, sig: 's1' });
  // An untracked file shows as added, as upstream's window has it.
  const u = liveRow(live({ status: '?', uncommitted: true }));
  assert.equal(u.letter, 'A');
  assert.equal(u.tone, 'A');
  assert.equal(u.word, 'new file');
  assert.equal(u.uncommitted, true);
  assert.equal(liveRow(live({ status: 'R', from: 'old.ts' })).from, 'old.ts');

  assert.deepEqual(taskRow({ path: 'b.ts', status: 'added', additions: 3, deletions: 0 }), { path: 'b.ts', letter: 'A', tone: 'A', word: 'added', additions: 3, deletions: 0, binary: false, uncommitted: false });
  const c = taskRow({ path: 'c.ts', oldPath: 'b.ts', status: 'copied', additions: 0, deletions: 0, binary: true }, true);
  assert.equal(c.letter, 'C');
  assert.equal(c.tone, 'R');
  assert.equal(c.from, 'b.ts');
  assert.equal(c.binary, true);
  assert.equal(c.uncommitted, true);
  assert.equal(taskRow({ path: 'd', status: 'untracked', additions: 0, deletions: 0 }).word, 'new file');
  assert.equal(taskRow({ path: 'd', status: 'unmerged', additions: 0, deletions: 0 }).letter, 'U');
  assert.equal(taskRow({ path: 'd', status: 'typechange', additions: 0, deletions: 0 }).tone, 'T');
});

test('Uncommitted is offered only with a worktree that has some, or while it is on screen', () => {
  assert.deepEqual(changesModes(null, 'all'), ['all', 'commits']);
  assert.deepEqual(changesModes(0, 'all'), ['all', 'commits']);
  assert.deepEqual(changesModes(3, 'commits'), ['all', 'commits', 'uncommitted']);
  assert.deepEqual(changesModes(0, 'uncommitted'), ['all', 'commits', 'uncommitted']);
  // No worktree any more: gone even when it was on screen.
  assert.deepEqual(changesModes(null, 'uncommitted'), ['all', 'commits']);
});

test('the primary repository is the floor itself; the others go by <floor>~<repo>, as on the server', () => {
  assert.equal(repoFloorId('web', 'api'), 'web~api');
  assert.equal(serverRepoFloorId('web', 'api'), repoFloorId('web', 'api'));
  assert.deepEqual(parseRepoFloorId('web~api'), { floor: 'web', repo: 'api' });
  assert.equal(parseRepoFloorId('web'), undefined);
  assert.equal(floorOfRepo('web', 'web'), undefined);
  assert.equal(floorOfRepo('web', 'api'), 'web~api');
  assert.equal(repoOfFloor('web'), 'web');
  assert.equal(repoOfFloor('web', 'web'), 'web');
  assert.equal(repoOfFloor('web', 'web~api'), 'api');
  // Another project's floor id isn't one of this task's repositories.
  assert.equal(repoOfFloor('web', 'shop~api'), 'web');
  assert.equal(repoOfFloor('web', 'shop'), 'web');
  for (const id of ['web', 'api']) assert.equal(repoOfFloor('web', floorOfRepo('web', id)), id);
});

test('the primary repository comes first', () => {
  assert.deepEqual(sortRepos([{ id: 'api' }, { id: 'web', primary: true }, { id: 'docs' }]).map((r) => (r as { id: string }).id), ['web', 'api', 'docs']);
});

test('live data stands in only for a worker on this floor with the repository in its workspace', () => {
  assert.equal(liveFloor(undefined, 'web', 'web'), null);
  assert.deepEqual(liveFloor({}, 'web', 'web'), { floor: undefined });
  assert.equal(liveFloor({}, 'web', 'api'), null);
  assert.equal(liveFloor({ repos: [repo('web~docs')] }, 'web', 'api'), null);
  assert.deepEqual(liveFloor({ repos: [repo('web~api')] }, 'web', 'api'), { floor: 'web~api' });
});

test('a repository tab’s PR: the task’s own link first, else the one opened from the desk', () => {
  const w = { pr: { number: 4, url: 'u' }, repos: [repo('web~api', 9)] };
  assert.equal(prOfRepo('web', 'web', [{ repoId: 'web', number: 12 }], w), 12);
  assert.equal(prOfRepo('web', 'web', [], w), 4);
  assert.equal(prOfRepo('web', 'api', undefined, w), 9);
  assert.equal(prOfRepo('web', 'docs', undefined, w), undefined);
  assert.equal(prOfRepo('web', 'api', [{ repoId: 'web', number: 12 }], undefined), undefined);
});

test('j/k move through the files and stop at the ends', () => {
  const rows = [{ path: 'a' }, { path: 'b' }, { path: 'c' }];
  assert.equal(stepRow(rows, 'a', 1), 'b');
  assert.equal(stepRow(rows, 'c', 1), 'c');
  assert.equal(stepRow(rows, 'a', -1), 'a');
  assert.equal(stepRow(rows, null, 1), 'a');
  assert.equal(stepRow([], 'a', 1), null);
});

test('what each mode reads over HTTP, live or not', () => {
  // Live All changes is upstream's list plus a cheap count against HEAD; the worktree's diff only with Uncommitted open.
  assert.deepEqual(httpNeeds('all', true), { whole: false, commits: false, count: true });
  assert.deepEqual(httpNeeds('uncommitted', true), { whole: true, commits: false, count: true });
  assert.deepEqual(httpNeeds('commits', true), { whole: false, commits: true, count: true });
  // Not live, the whole change carries the worktree's work and so its count; Per commit, the commits' own.
  assert.deepEqual(httpNeeds('all', false), { whole: true, commits: false, count: false });
  assert.deepEqual(httpNeeds('commits', false), { whole: false, commits: true, count: false });
});

test('a live state that moved the branch makes the commits stale, an amend included', () => {
  const s = (head: string, ahead = 2, subject = 'fix') => ({ head, ahead, subject });
  assert.equal(branchMoved(null, s('a')), false);
  assert.equal(branchMoved(s('a'), s('a')), false);
  // `git commit --amend --no-edit`: same count, same subject, a new HEAD.
  assert.equal(branchMoved(s('a'), s('b')), true);
  assert.equal(branchMoved(s('a'), s('a', 3)), true);
  assert.equal(branchMoved(s('a'), s('a', 2, 'other')), true);
});

test('live, the uncommitted count is the office’s against HEAD only for the same, fresh checkout', () => {
  const liveState = (files: ChangedFile[], dir = '.agent-office/worktrees/t1') => ({ files, dir });
  // Opened on All changes: a committed file put back as the base had it is in no live list, but differs from HEAD.
  const empty = liveState([]);
  assert.equal(uncommittedNow({ live: empty, sameCheckout: true, againstHead: 1, fresh: true }), 1);
  assert.deepEqual(changesModes(uncommittedNow({ live: empty, sameCheckout: true, againstHead: 1, fresh: true })!, 'all'), ['all', 'commits', 'uncommitted']);
  // A worker in the shared project folder: the office has no worktree (null), so the live flags count.
  const shared = liveState([live({ uncommitted: true }), live({ path: 'b' })], '');
  assert.equal(uncommittedNow({ live: shared, sameCheckout: false, againstHead: null, fresh: true }), 1);
  // Right after a commit or discard, until it's counted again: the live flags, not the old count.
  assert.equal(uncommittedNow({ live: empty, sameCheckout: true, againstHead: 3, fresh: false }), 0);
  // Not read yet: the live flags stand in; nothing known: undefined.
  assert.equal(uncommittedNow({ live: shared, sameCheckout: true, againstHead: undefined, fresh: true }), 1);
  assert.equal(uncommittedNow({ live: null, sameCheckout: false, againstHead: undefined, fresh: true }), undefined);
});

test('an older HTTP answer never overwrites a newer one, nor one forgotten since', () => {
  const r = new LatestReads();
  const before = r.start('whole:api');
  const after = r.start('whole:api');
  assert.equal(r.pending('whole:api'), true);
  // Answers in the reverse order: the newer one is taken, the old one arriving last is dropped.
  assert.equal(r.take('whole:api', after), true);
  assert.equal(r.take('whole:api', before), false);
  assert.equal(r.pending('whole:api'), false);
  // The source changed while a read was on its way.
  const pending = r.start('commits:api');
  r.forget('commits:api');
  assert.equal(r.take('commits:api', pending), false);
  const other = r.start('whole:web');
  r.clear();
  assert.equal(r.take('whole:web', other), false);
});

test('stepRow over the tree order walks the files as the tree shows them', () => {
  const rows = [{ path: 'z.ts' }, { path: 'b/x.ts' }, { path: 'a/y.ts' }];
  const shown = treeOrder(buildTree(rows));
  assert.deepEqual(shown.map((r) => r.path), ['a/y.ts', 'b/x.ts', 'z.ts']);
  assert.equal(stepRow(shown, 'a/y.ts', 1), 'b/x.ts');
  assert.equal(stepRow(shown, 'b/x.ts', 1), 'z.ts');
  assert.equal(stepRow(shown, 'b/x.ts', -1), 'a/y.ts');
  assert.equal(stepRow(rows, 'z.ts', 1), 'b/x.ts');
});

test('a closed folder stays closed over a switch to another repository and back', () => {
  const a = [{ path: 'api/x.ts' }, { path: 'api/y.ts' }, { path: 'web/z.ts' }];
  const b = [{ path: 'api/other.ts' }];
  const s = new FileListState();
  assert.equal(s.first(a, 'A')?.path, 'api/x.ts');
  s.toggle('A', 'api');
  // To B and back: the selection was dropped on the way, and the default one is the first file in sight.
  assert.equal(s.first(b, 'B')?.path, 'api/other.ts');
  assert.equal(s.first(a, 'A')?.path, 'web/z.ts');
  assert.deepEqual([...s.shut('A')], ['api']);
  assert.deepEqual([...s.shut('B')], []);
  // Every file inside a closed folder: the first one, and the folder still stays as it was left.
  s.toggle('A', 'web');
  assert.equal(s.first(a, 'A')?.path, 'api/x.ts');
  assert.deepEqual([...s.shut('A')].sort(), ['api', 'web']);
  // The keys stepping into a closed folder open it, in that repository only.
  s.toggle('B', 'api');
  assert.equal(s.reveal(a, 'A', 'api/y.ts'), true);
  assert.deepEqual([...s.shut('A')], ['web']);
  assert.deepEqual([...s.shut('B')], ['api']);
});

test('a file picked in the list is in sight when the tree comes back', () => {
  const rows = [{ path: 'web/z.ts' }, { path: 'api/src/x.ts' }, { path: 'api/y.ts' }];
  const s = new FileListState();
  s.toggle('A', 'api');
  s.toggle('A', 'api/src');
  s.toggle('A', 'web');
  s.setMode('list', rows, 'A', 'web/z.ts');
  // The list is the rows as given, and nothing opens while it is shown.
  assert.deepEqual(s.order(rows).map((r) => r.path), ['web/z.ts', 'api/src/x.ts', 'api/y.ts']);
  assert.equal(s.first(rows, 'A')?.path, 'web/z.ts');
  assert.equal(s.reveal(rows, 'A', 'api/src/x.ts'), false);
  assert.equal(s.shut('A').size, 3);
  // Picked api/src/x.ts in the list, then back to the tree: the folders above it open, the others stay closed.
  s.setMode('tree', rows, 'A', 'api/src/x.ts');
  assert.deepEqual([...s.shut('A')], ['web']);
  assert.deepEqual(s.order(rows).map((r) => r.path), ['api/src/x.ts', 'api/y.ts', 'web/z.ts']);
});

test('the branch picked to compare against is kept per office, task and repository', () => {
  assert.equal(baseKey(undefined, 7, 'web'), ':7:web');
  assert.equal(baseKey('octo', 7, 'web'), 'octo:7:web');
  let map = withBaseChoice(null, ':7:web', 'release');
  assert.equal(baseChoice(map, ':7:web'), 'release');
  assert.equal(baseChoice(map, ':7:api'), '');
  assert.equal(baseChoice('junk', ':7:web'), '');
  // Picked again, it is the newest; '' takes it out.
  map = withBaseChoice(withBaseChoice(map, ':8:web', 'a'), ':7:web', 'b');
  assert.deepEqual(Object.entries(map), [[':8:web', 'a'], [':7:web', 'b']]);
  assert.deepEqual(withBaseChoice(map, ':8:web', ''), { ':7:web': 'b' });
  // Past the cap the oldest go.
  for (let i = 0; i < BASE_CHOICES_MAX + 5; i++) map = withBaseChoice(map, `:${100 + i}:web`, 'x');
  assert.equal(Object.keys(map).length, BASE_CHOICES_MAX);
  assert.equal(baseChoice(map, ':7:web'), '');
  assert.equal(baseChoice(map, `:${100 + BASE_CHOICES_MAX + 4}:web`), 'x');
});

test('a read names the branch picked, and a picked branch gets past an unknown default base', () => {
  assert.equal(baseQuery('web'), 'repo=web');
  assert.equal(baseQuery('web', ''), 'repo=web');
  assert.equal(baseQuery('web', 'feature/a b'), 'repo=web&base=feature%2Fa%20b');
  assert.equal(repoBlocked(undefined, true), false);
  assert.equal(repoBlocked({}, false), false);
  assert.equal(repoBlocked({ error: 'Its base branch is unknown', headCommit: 'abc' }, false), true);
  assert.equal(repoBlocked({ error: 'Its base branch is unknown', headCommit: 'abc' }, true), false);
  // No branch of the task's to compare: picked or not, nothing to read.
  assert.equal(repoBlocked({ error: 'It has no branch yet' }, true), true);
});

test('the header’s branch line names what the change is measured against', () => {
  // The header's branch line: the live checkout's, else the answer's (none with an error).
  assert.equal(branchLine({ state: { branch: 'b', base: 'main' } }, undefined), 'b · vs main');
  assert.equal(branchLine(null, { branch: 'b', base: 'origin/release' }), 'b · vs origin/release');
  assert.equal(branchLine(null, { branch: 'b', error: 'gone' }), '');
});

test('the live view stands in for All changes only when it measures from the default base’s fork commit', () => {
  const fork = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const info = { base: 'origin/main', headCommit: head, forkCommit: fork };
  assert.equal(liveFits({ head, baseCommit: fork }, info), 'fits');
  // Another commit: the base branch is another branch, the local branch is ahead of origin's, or a rebase left the worktree's cut commit behind.
  assert.equal(liveFits({ head, baseCommit: 'c'.repeat(40) }, info), 'differs');
  // Not shown to be the same: no merge base on the office's side, or a live state that names no commit.
  assert.equal(liveFits({ head, baseCommit: fork }, { base: 'origin/main', headCommit: head }), 'differs');
  assert.equal(liveFits({ head }, info), 'differs');
  // The list was read for another HEAD (a commit or a rebase since): its fork commit says nothing of this one yet.
  assert.equal(liveFits({ head: 'd'.repeat(40), baseCommit: fork }, info), 'unknown');
  // Two branches on one commit: the same files, but the header would name main and Open PR… would target it under Default (origin/release).
  const release = { base: 'origin/release', headCommit: head, forkCommit: fork };
  assert.equal(liveFits({ head, baseCommit: fork, base: 'main', prBase: 'main' }, release), 'differs');
  assert.equal(liveFits({ head, baseCommit: fork, base: 'a1b2c3d', prBase: 'main' }, release), 'differs');
  assert.equal(liveFits({ head, baseCommit: fork, base: 'origin/main' }, release), 'differs');
  assert.equal(liveFits({ head, baseCommit: fork, base: 'release', prBase: 'release' }, release), 'fits');
  // Said before the list is read again for a moved HEAD: no read would change it.
  assert.equal(liveFits({ head: 'd'.repeat(40), baseCommit: fork, base: 'main', prBase: 'main' }, release), 'differs');
  // No branch named on the live side (a worktree measured from its cut commit, or HEAD itself): the commit decides.
  assert.equal(liveFits({ head, baseCommit: fork, base: 'a1b2c3d' }, release), 'fits');
  assert.equal(liveFits({ head: fork, baseCommit: fork, base: 'HEAD' }, { base: 'origin/release', headCommit: fork, forkCommit: fork }), 'fits');
  // A named live branch against a default that is only a commit: not shown to be the same.
  assert.equal(liveFits({ head, baseCommit: fork, base: 'main', prBase: 'main' }, { base: 'a1b2c3d4e5f6', headCommit: head, forkCommit: fork }), 'differs');
  // Nothing to disagree with: a default the office couldn't work out, no state yet, or a checkout git can't read.
  assert.equal(liveFits({ head, baseCommit: head }, {}), 'fits');
  assert.equal(liveFits({ head, baseCommit: head }, undefined), 'fits');
  assert.equal(liveFits(null, info), 'fits');
  assert.equal(liveFits({ error: 'not a git repository' }, info), 'fits');
});

test('a read still on its way when everything is forgotten never comes back as the fresh answer', () => {
  // The branch picker's Refresh: the old read answers while nothing new has started yet, then the new one.
  const r = new LatestReads();
  const old = r.start('api');
  r.clear();
  assert.equal(r.pending('api'), false);
  assert.equal(r.take('api', old), false);
  const fresh = r.start('api');
  assert.equal(r.take('api', fresh), true);
  // And the other order: the new read starts first, the old answer arrives after it.
  const a = r.start('api');
  r.clear();
  const b = r.start('api');
  assert.equal(r.take('api', a), false);
  assert.equal(r.take('api', b), true);
});

test('a state waiting on its read is served even when the read in flight was another repository’s', async () => {
  type Watch = { name: string; pending?: string };
  const a: Watch = { name: 'a', pending: 'a1' };
  const b: Watch = { name: 'b' };
  let current: Watch | null = a;
  let fresh = true;
  const reads: (() => void)[] = [];
  const taken: string[] = [];
  const checks = new PendingChecks<Watch, string>(
    () => current,
    () => new Promise<boolean>((done) => reads.push(() => done(fresh))),
    (w, s) => void taken.push(`${w.name}:${s}`),
  );
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const answer = async () => {
    reads.shift()!();
    await tick();
  };
  // A's read starts; the view switches to B; B's state arrives while A's read is still on its way (no second read starts).
  void checks.run();
  current = b;
  b.pending = 'b1';
  void checks.run();
  assert.equal(reads.length, 1);
  // A's answer: nothing of A is taken, and B's waiting state gets a read of its own, then is taken.
  await answer();
  assert.deepEqual(taken, []);
  assert.equal(reads.length, 1);
  await answer();
  assert.deepEqual(taken, ['b:b1']);
  assert.equal(b.pending, undefined);
  assert.equal(a.pending, 'a1');
  // A newer state while its read is on its way: read again for that one, the older never taken.
  b.pending = 'b2';
  void checks.run();
  b.pending = 'b3';
  await answer();
  assert.deepEqual(taken, ['b:b1']);
  await answer();
  assert.deepEqual(taken, ['b:b1', 'b:b3']);
  // A newer state was taken directly meanwhile (it clears the waiting one): the read's answer brings nothing back.
  b.pending = 'b4';
  void checks.run();
  b.pending = undefined;
  await answer();
  assert.deepEqual(taken, ['b:b1', 'b:b3']);
  assert.equal(reads.length, 0);
  // A superseded read (a Refresh meanwhile) is read again; and nothing runs once the view is gone.
  b.pending = 'b5';
  fresh = false;
  void checks.run();
  await answer();
  assert.deepEqual(taken, ['b:b1', 'b:b3']);
  fresh = true;
  await answer();
  assert.deepEqual(taken, ['b:b1', 'b:b3', 'b:b5']);
  b.pending = 'b6';
  current = null;
  await checks.run();
  assert.equal(reads.length, 0);
});
