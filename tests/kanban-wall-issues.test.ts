import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cardId, cardLabel, isPrimaryIssue, labelColor, noteSeed, parseGhKey } from '../src/shared/kanban/issuecard.js';
import { claimGhKey, onWallIssues, refreshWall, toGhIssue, wallChanged, wallIssues, wallSourcesChanged, watchWall } from '../src/server/kanban/integrations/issues/wall.js';
import { createBoardTask } from '../src/server/kanban/create.js';
import { taskUpdateFrom } from '../src/server/kanban/ws.js';
import { createIntegrationTask } from '../src/server/kanban/integrations/util.js';
import { Floor } from '../src/server/floor.js';
import { createIssues } from '../src/server/kanban/integrations/issues/index.js';
import { TaskQueue, type QueueWorkers } from '../src/server/queue.js';
import type { IssueSourceConfig, KanbanTask, NormalizedIssue } from '../src/shared/kanban/types.js';
import type { WorkerInfo } from '../src/shared/protocol.js';
import { client, def, makeCtx, WHO } from './kanban-integrations-ctx.js';

// --- Cards --------------------------------------------------------------------------------------

test('a card is known by its key, else by its number', () => {
  assert.equal(cardId({ number: 12 }), '#12');
  assert.equal(cardId({ number: 12, key: 'gh:o/app#12' }), 'gh:o/app#12');
  assert.equal(cardId({ issue: 0, key: 'UYT-1415' }), 'UYT-1415');
  assert.deepEqual(parseGhKey('gh:o/app#12'), { repo: 'o/app', number: 12 });
  assert.equal(parseGhKey('UYT-1415'), undefined);
  assert.equal(parseGhKey('ghp:o/3#PVTI_1'), undefined);
  assert.equal(parseGhKey('gh:o/app#0'), undefined);
});

test('a card is called #12 on the floor’s repository, api#12 in another, its key otherwise', () => {
  assert.equal(cardLabel({ number: 12 }, 'o/app'), '#12');
  assert.equal(cardLabel({ number: 12, key: 'gh:O/App#12' }, 'o/app'), '#12', 'owner/name in any case');
  assert.equal(cardLabel({ number: 12, key: 'gh:o/api#12' }, 'o/app'), 'api#12');
  assert.equal(cardLabel({ number: 0, key: 'gh:elsewhere/lib#3' }, 'o/app'), 'lib#3');
  assert.equal(cardLabel({ number: 0, key: 'UYT-1415' }, 'o/app'), 'UYT-1415');
  assert.equal(cardLabel({ number: 0, key: 'ghp:o/3#PVTI_lADOABCDEF' }, 'o/app'), 'draft PVTI_lADO…');
  assert.equal(isPrimaryIssue({ number: 12, key: 'gh:o/app#12' }, 'o/app'), true);
  assert.equal(isPrimaryIssue({ number: 0, key: 'UYT-1' }, 'o/app'), false);
  assert.equal(isPrimaryIssue({ number: 7 }, undefined), true, 'upstream’s card: no key, no repository');
});

test('notes keep upstream’s colors for numbers, and steady ones for keys', () => {
  assert.equal(noteSeed({ number: 12, key: 'gh:o/app#12' }), 12);
  assert.equal(noteSeed({ number: 0, key: 'UYT-1' }), noteSeed({ number: 0, key: 'UYT-1' }));
  assert.notEqual(noteSeed({ number: 0, key: 'UYT-1' }), noteSeed({ number: 0, key: 'UYT-2' }));
  assert.equal(labelColor('bug'), labelColor('bug'));
  assert.match(labelColor('bug'), /^hsl\(\d+, 55%, 62%\)$/);
});

// --- Server: the board's cards ------------------------------------------------------------------------

const JIRA_ISSUE: NormalizedIssue = { source: 'jira', key: 'UYT-1415', title: 'Login breaks', url: 'https://x.atlassian.net/browse/UYT-1415', body: 'Steps', assignee: 'Panu', labels: ['backend'], status: 'In Progress', updatedAt: '2026-09-02T10:00:00Z' };

test('a card keeps the source it came through', () => {
  assert.equal(toGhIssue({ ...JIRA_ISSUE, sourceId: 'src-2' }).sourceId, 'src-2');
  assert.ok(!('sourceId' in toGhIssue(JIRA_ISSUE)));
});

test('an issue of a source becomes a card: a GitHub issue of the project keeps its number', () => {
  const jira = toGhIssue(JIRA_ISSUE, 7, ['o/app']);
  assert.equal(jira.number, 0);
  assert.equal(jira.key, 'UYT-1415');
  assert.equal(jira.state, 'OPEN');
  assert.equal(jira.status, 'In Progress');
  assert.equal(jira.taskId, 7);
  assert.deepEqual(jira.assignees, ['Panu']);
  assert.deepEqual(jira.labels, [{ name: 'backend', color: labelColor('backend') }]);
  assert.equal(jira.repo, undefined);

  const gh: NormalizedIssue = { source: 'github-repo', key: 'gh:o/app#12', title: 'Fix', url: 'u', body: 'b', assignee: 'a, b', labels: [], status: 'OPEN', repo: 'o/app', updatedAt: '' };
  const own = toGhIssue(gh, undefined, ['O/App']);
  assert.equal(own.number, 12);
  assert.equal(own.repo, 'o/app');
  assert.deepEqual(own.assignees, ['a', 'b']);
  assert.equal(own.taskId, undefined);
  assert.equal(toGhIssue({ ...gh, status: 'CLOSED' }).state, 'CLOSED');
  assert.equal(toGhIssue(gh, undefined, []).number, 0, 'a repository outside the project: known by its key only');
  assert.equal(toGhIssue({ ...gh, body: 'x'.repeat(10_000) }).body.length, 2000);
});

test('the board: the sources’ cards while the project has any, upstream’s list without', async (t) => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' }), def('bare', '/tmp/bare')]);
  ctx.settings.setProject('app', { issueSources: [{ id: 's1', kind: 'github-repo', repos: ['o/app', 'o/lib'], filters: {} }] as IssueSourceConfig[] });
  const listed = (repo: string) =>
    JSON.stringify([{ number: 12, title: `Fix ${repo}`, url: `https://github.com/${repo}/issues/12`, body: '', state: 'OPEN', assignees: [], labels: [], updatedAt: repo === 'o/app' ? '2026-09-02T10:00:00Z' : '2026-09-01T10:00:00Z' }]);
  let ghCalls = 0;
  const issues = createIssues(ctx, { gh: async (args) => (ghCalls++, listed(args[args.indexOf('-R') + 1])) });
  issues.plugin.start!();
  t.after(() => issues.plugin.stop!());

  let heard = 0;
  const off = onWallIssues('app', () => heard++);
  assert.equal(wallIssues('bare'), undefined, 'no sources: the floor keeps its own repository’s');
  assert.equal(wallIssues('nope'), undefined);
  assert.deepEqual(wallIssues('app'), { items: [], fetchedAt: 0, loading: true }, 'not fetched yet: loading');

  await issues.refresh('app');
  assert.equal(heard, 1, 'the floor hears once, when the refresh is over');
  const board = wallIssues('app')!;
  assert.deepEqual(board.items.map((i) => [i.key, i.number]), [['gh:o/app#12', 12], ['gh:o/lib#12', 0]], 'o/lib isn’t one of the project’s repositories');
  assert.equal(board.loading, false);

  // A task made from a card shows on it.
  const c = client();
  await issues.plugin.ws!['kanban.issues.createTask']!(c, { t: 'kanban.issues.createTask', project: 'app', issueKey: 'gh:o/lib#12', rid: 'r1' });
  const made = c.got.at(-1) as { taskId: number };
  assert.equal(wallIssues('app')!.items.find((i) => i.key === 'gh:o/lib#12')!.taskId, made.taskId);

  // Someone on the floor keeps it fresh: a watch when it's due fetches again.
  const before = ghCalls;
  watchWall('app');
  assert.equal(ghCalls, before, 'fresh enough');
  watchWall('bare');

  const n = heard;
  off();
  wallChanged('app');
  assert.equal(heard, n, 'stopped listening');
  issues.plugin.stop!();
  assert.equal(wallIssues('app'), undefined, 'no plugin, no sources’ board');
});

test('a card as a kanban task: at the desk, with a link and no copy of the text, once per key (archived too)', async () => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  const opts: unknown[] = [];
  const start = ctx.engine.start;
  ctx.engine.start = (async (id: number, who: unknown, o: unknown) => (opts.push(o), start(id, who as never))) as typeof ctx.engine.start;
  ctx.settings.setProject('app', { issueSources: [{ id: 's1', kind: 'github-repo', repos: ['o/lib'], filters: {} }] as IssueSourceConfig[] });
  const long = `${'x'.repeat(5000)}\n\nAcceptance: it works`;
  const issues = createIssues(ctx, { gh: async () => JSON.stringify([{ number: 3, title: 'Long', url: 'https://github.com/o/lib/issues/3', body: long, state: 'OPEN', assignees: [], labels: [], updatedAt: '2026-09-02T10:00:00Z' }]) });
  const c = client();
  await issues.plugin.ws!['kanban.issues.createTask']!(c, { t: 'kanban.issues.createTask', project: 'app', issueKey: 'gh:o/lib#3', start: true, deskId: 'd3', rid: 'r1' });
  const made = c.got.at(-1) as { t: string; taskId: number; existed: boolean };
  assert.equal(made.existed, false);
  assert.deepEqual(opts, [{ deskId: 'd3' }], 'started at the desk');
  assert.equal(ctx.repo.getTask(made.taskId)!.description, 'Source: https://github.com/o/lib/issues/3', 'the agent reads the issue itself');

  ctx.repo.updateTask(made.taskId, { status: 'archived' });
  await issues.plugin.ws!['kanban.issues.createTask']!(c, { t: 'kanban.issues.createTask', project: 'app', issueKey: 'gh:o/lib#3', start: true, deskId: 'd4', rid: 'r2' });
  assert.deepEqual(c.got.at(-1), { t: 'kanban.ok', rid: 'r2', taskId: made.taskId, existed: true });
  assert.equal(ctx.repo.listTasks('app', { includeArchived: true }).length, 1);
  assert.equal(opts.length, 1, 'an archived task isn’t started again');
});

test('a card whose task waits in To do: P starts it at the desk, a failed start says why and can be tried again', async () => {
  let fail = 'No free desk';
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })], { start: () => fail || undefined });
  const opts: unknown[] = [];
  const start = ctx.engine.start;
  ctx.engine.start = (async (id: number, who: unknown, o: unknown) => (opts.push(o), start(id, who as never))) as typeof ctx.engine.start;
  ctx.settings.setProject('app', { issueSources: [{ id: 'j', kind: 'github-repo', repos: ['o/lib'], filters: {} }] as IssueSourceConfig[] });
  const issues = createIssues(ctx, { gh: async () => JSON.stringify([{ number: 4, title: 'Four', url: 'https://github.com/o/lib/issues/4', body: 'b', state: 'OPEN', assignees: [], labels: [], updatedAt: '2026-09-02T10:00:00Z' }]) });
  const c = client();
  const create = async (rid: string, deskId?: string) => {
    await issues.plugin.ws!['kanban.issues.createTask']!(c, { t: 'kanban.issues.createTask', project: 'app', issueKey: 'gh:o/lib#4', rid, ...(deskId ? { start: true, deskId } : {}) });
    return c.got.at(-1) as { t: string; taskId: number; existed: boolean; started?: true; startError?: string };
  };
  // Made on the kanban first: it waits in To do.
  const made = await create('r1');
  assert.equal(ctx.repo.getTask(made.taskId)!.status, 'todo');
  assert.equal(opts.length, 0);

  const failed = await create('r2', 'd1');
  assert.deepEqual(failed, { t: 'kanban.ok', rid: 'r2', taskId: made.taskId, existed: true, startError: 'No free desk' });
  assert.deepEqual(opts, [{ deskId: 'd1' }]);
  assert.equal(ctx.repo.getTask(made.taskId)!.status, 'todo', 'still waiting: it can be tried again');

  fail = '';
  const started = await create('r3', 'd2');
  assert.deepEqual(started, { t: 'kanban.ok', rid: 'r3', taskId: made.taskId, existed: true, started: true });
  assert.deepEqual(opts, [{ deskId: 'd1' }, { deskId: 'd2' }]);
  assert.equal(ctx.repo.getTask(made.taskId)!.status, 'in_progress');

  const again = await create('r4', 'd3');
  assert.deepEqual(again, { t: 'kanban.ok', rid: 'r4', taskId: made.taskId, existed: true }, 'under way: only named');
  assert.equal(opts.length, 2, 'not started twice');
  assert.equal(ctx.repo.listTasks('app').length, 1);
});

test('claiming a card: a GitHub issue of any repository by its key, nothing else', async () => {
  const calls: { args: string[]; env?: Record<string, string> }[] = [];
  const run = (async (args: string[], _cwd: string, _t?: number, env?: Record<string, string>) => (calls.push({ args, env }), '')) as Parameters<typeof claimGhKey>[3];
  assert.equal(await claimGhKey('gh:o/lib#12', '/tmp', { GH_TOKEN: 'x' }, run), undefined);
  assert.deepEqual(calls[0], { args: ['issue', 'edit', '12', '-R', 'o/lib', '--add-assignee', '@me'], env: { GH_TOKEN: 'x' } });
  assert.equal(await claimGhKey('UYT-1415', '/tmp', undefined, run), undefined);
  assert.equal(calls.length, 1, 'Jira isn’t assigned');
  const failing = (async () => Promise.reject(new Error('no access'))) as unknown as Parameters<typeof claimGhKey>[3];
  assert.equal(await claimGhKey('gh:o/lib#12', '/tmp', undefined, failing), 'no access');
});

// --- The queue ------------------------------------------------------------------------------------

function queueFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-wall-queue-'));
  const workers: WorkerInfo[] = [];
  const claims: [number, string | undefined][] = [];
  const manager: QueueWorkers = {
    defaultProvider: 'claude',
    list: () => workers,
    deskOccupied: (desk) => workers.some((w) => w.deskId === desk),
    spawn(deskId, by, prompt, worktree, kind, provider) {
      const w = { id: `w${workers.length}`, deskId, kind, provider, prompt, name: 'Test', color: '#fff', status: 'working', acked: false, createdBy: by, createdAt: Date.now(), cols: 80, rows: 24, viewers: [], viewerIds: [] } as WorkerInfo;
      workers.push(w);
      return w;
    },
    kill: () => Promise.resolve({}),
  };
  const queues: TaskQueue[] = [];
  const open = () => {
    const q = new TaskQueue(dir, manager, false, {
      update() {}, toast() {}, claimIssue: async (issue, _owner, key) => (claims.push([issue, key]), undefined),
      refreshGitHub() {}, hiringPaused: () => undefined, emptied() {},
    });
    queues.push(q);
    return q;
  };
  return { dir, workers, claims, open, close: () => (queues.forEach((q) => q.shutdown()), rmSync(dir, { recursive: true, force: true })) };
}

test('queue: a card from the issue sources is queued, deduplicated, dropped and claimed by its key', async (t) => {
  const f = queueFixture();
  t.after(() => f.close());
  const q = f.open();
  q.setLimit(0);
  assert.equal(q.add('Work on UYT-1415', 'Tester', 'UYT-1415 Login', undefined, undefined, undefined, undefined, undefined, 'UYT-1415'), undefined);
  assert.equal(q.add('Again', 'Tester', undefined, undefined, undefined, undefined, undefined, undefined, 'UYT-1415'), 'UYT-1415 is already on the queue');
  assert.equal(q.add('Another', 'Tester', undefined, undefined, undefined, undefined, undefined, undefined, 'UYT-2'), undefined);
  assert.equal(q.dropIssue(undefined, 'UYT-2'), true);
  assert.deepEqual(q.state().tasks.map((x) => x.issueKey), ['UYT-1415']);
  q.shutdown();

  const again = f.open();
  assert.equal(again.state().tasks[0].issueKey, 'UYT-1415', 'kept across a restart');
  again.setLimit(1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(f.claims, [[0, 'UYT-1415']]);
});

test('queue: a saved queue from before keys loads as it was', (t) => {
  const f = queueFixture();
  t.after(() => f.close());
  writeFileSync(path.join(f.dir, 'queue.json'), JSON.stringify({ maxWorkers: 0, tasks: [{ id: 'old', title: '#5 Old', prompt: 'Old', issue: 5, status: 'queued' }] }));
  const q = f.open();
  assert.equal(q.state().tasks[0].issue, 5);
  assert.equal(q.state().tasks[0].issueKey, undefined);
  assert.equal(q.dropIssue(5), true);
});

// --- Review fixes ---------------------------------------------------------------------------------

const ghList = (repo: string, n: number) => JSON.stringify([{ number: n, title: `${repo} ${n}`, url: `https://github.com/${repo}/issues/${n}`, body: '', state: 'OPEN', assignees: [], labels: [], updatedAt: '2026-09-02T10:00:00Z' }]);

test('only a card on the floor’s board is taken from a client, and a claim goes by the key’s own number', async (t) => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  ctx.settings.setProject('app', { issueSources: [{ id: 's', kind: 'github-repo', repos: ['o/app'], filters: {} }] as IssueSourceConfig[] });
  const issues = createIssues(ctx, { gh: async () => ghList('o/app', 12) });
  issues.plugin.start!();
  t.after(() => issues.plugin.stop!());
  await issues.refresh('app');

  const claimed: number[] = [];
  const floor = { id: 'app', dir: '/tmp/app', def: { repo: 'o/app' }, cardRef: Floor.prototype.cardRef, github: { claim: async (n: number) => (claimed.push(n), undefined) } };
  const cardKey = (v: unknown) => Floor.prototype.cardKey.call(floor as never, v);
  assert.equal(cardKey('gh:o/app#12'), 'gh:o/app#12');
  assert.equal(cardKey('gh:victim/repo#1'), undefined, 'not on the board: dropped');
  assert.equal(cardKey(42), undefined);
  assert.equal(Floor.prototype.cardKey.call({ id: 'other' } as never, 'gh:o/app#12'), undefined, 'another floor’s card');

  assert.equal(await Floor.prototype.claimCard.call(floor as never, 999, 'gh:o/app#12'), undefined);
  assert.deepEqual(claimed, [12], 'the key’s number, not the one sent with it');
  assert.equal(await Floor.prototype.claimCard.call(floor as never, 5, 'UYT-1'), undefined);
  assert.deepEqual(claimed, [12], 'a Jira card is never claimed');
});

test('sources saved while a fetch runs: the old sources’ cards go, and the new ones are fetched after it', async (t) => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  ctx.settings.setProject('app', { issueSources: [{ id: 'a', kind: 'github-repo', repos: ['o/old'], filters: {} }] as IssueSourceConfig[] });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const asked: string[] = [];
  const issues = createIssues(ctx, {
    gh: async (args) => {
      const repo = args[args.indexOf('-R') + 1];
      asked.push(repo);
      if (repo === 'o/old') await gate;
      return ghList(repo, 1);
    },
  });
  issues.plugin.start!();
  t.after(() => issues.plugin.stop!());
  const first = issues.refresh('app');
  ctx.settings.setProject('app', { issueSources: [{ id: 'b', kind: 'github-repo', repos: ['o/new'], filters: {} }] as IssueSourceConfig[] });
  wallSourcesChanged('app');
  assert.deepEqual(wallIssues('app')!.items, [], 'the old cards are gone at once');
  release();
  await first;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(asked, ['o/old', 'o/new'], 'fetched again, after the one under way');
  assert.deepEqual(wallIssues('app')!.items.map((i) => i.key), ['gh:o/new#1'], 'the old fetch’s cards never come back');

  ctx.settings.setProject('app', { issueSources: [] });
  wallSourcesChanged('app');
  assert.equal(wallIssues('app'), undefined, 'no sources: the floor’s own list');
});

test('refreshWall waits a moment, so a run of claims fetches once; a project without sources is never fetched', async (t) => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' }), def('bare', '/tmp/bare')]);
  ctx.settings.setProject('app', { issueSources: [{ id: 's', kind: 'github-repo', repos: ['o/app'], filters: {} }] as IssueSourceConfig[] });
  let calls = 0;
  const issues = createIssues(ctx, { gh: async () => (calls++, ghList('o/app', 1)) });
  issues.plugin.start!();
  t.after(() => issues.plugin.stop!());
  refreshWall('app', 30);
  refreshWall('app', 30);
  refreshWall('app', 30);
  refreshWall('bare', 0);
  assert.equal(calls, 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls, 1);
});

test('an issue that is a task’s second issue already has that task, and a new task may link several', async () => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  const made = await createIntegrationTask(ctx, { project: 'app', title: 'Two', description: '', ticket: 'gh:o/app#1', tickets: [{ key: 'gh:o/app#2' }] }, WHO);
  assert.deepEqual(made.task.tickets, [{ key: 'gh:o/app#1' }, { key: 'gh:o/app#2' }]);
  assert.deepEqual(ctx.repo.ticketTaskIds('app'), new Map([['GH:O/APP#1', made.task.id], ['GH:O/APP#2', made.task.id]]));
  const again = await createIntegrationTask(ctx, { project: 'app', title: 'Other', description: '', ticket: 'GH:O/APP#2' }, WHO);
  assert.equal(again.existed, true);
  assert.equal(again.task.id, made.task.id);
  const either = await createIntegrationTask(ctx, { project: 'app', title: 'Other', description: '', ticket: 'gh:o/app#9', tickets: [{ key: 'gh:o/app#2' }] }, WHO);
  assert.equal(either.task.id, made.task.id, 'any requested key finds its task');
  assert.equal(either.existed, true);
  assert.equal(either.started, undefined, 'a hit on an additional key never starts it');
  assert.equal(ctx.repo.listTasks('app').length, 1);
  const fresh = await createIntegrationTask(ctx, { project: 'app', title: 'Other', description: '', ticket: 'gh:o/app#9', tickets: [{ key: 'gh:o/app#8' }] }, WHO);
  assert.equal(fresh.existed, false);
  assert.deepEqual(fresh.task.tickets, [{ key: 'gh:o/app#9' }, { key: 'gh:o/app#8' }]);
});

test('the issue lists and the board find a task by the key in any letter case', async (t) => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  ctx.settings.setProject('app', { issueSources: [{ id: 's', kind: 'github-repo', repos: ['o/app'], filters: {} }] as IssueSourceConfig[] });
  const issues = createIssues(ctx, { gh: async () => ghList('o/app', 7) });
  issues.plugin.start!();
  t.after(() => issues.plugin.stop!());
  await issues.refresh('app');
  const made = await createIntegrationTask(ctx, { project: 'app', title: 'Typed', description: '', ticket: 'GH:O/APP#7' }, WHO);
  assert.equal(ctx.repo.ticketTaskIds('app').get('GH:O/APP#7'), made.task.id);
  assert.equal(wallIssues('app')!.items[0].taskId, made.task.id, 'the card of the issue gh:o/app#7 shows the task typed as GH:O/APP#7');
});

test('a task made or edited to link more than 20 distinct issues is refused', async () => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  const keys = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `K-${i}` }));
  assert.equal(await createBoardTask(ctx, { project: 'app', title: 'T', ticket: 'A-1', tickets: keys(20) }, WHO), 'A task links to 20 issues at most');
  const ok = await createBoardTask(ctx, { project: 'app', title: 'T', ticket: 'k-0', tickets: keys(20) }, WHO);
  assert.equal(typeof ok, 'object');
  const task = (ok as { task: KanbanTask }).task;
  assert.equal(task.tickets!.length, 20);
  // A new primary replaces the old one, so a full list stays at 20: the new key in front, the other 19 kept.
  const up = taskUpdateFrom(ctx, task, { ticket: 'NEW-1' });
  assert.equal(typeof up, 'object');
  const stored = ctx.repo.updateTask(task.id, up as never)!.tickets!.map((x) => x.key);
  assert.equal(stored.length, 20);
  assert.equal(stored[0], 'NEW-1');
  assert.ok(stored.slice(1).every((k, i) => k === `K-${i + 1}`), 'the other 19 stay');
  assert.equal(typeof taskUpdateFrom(ctx, task, { ticket: 'K-3' }), 'object', 'a key it has already is no new issue');
});

test('creating a task from an issue answers the task that has it as its second issue, and links the extra issues of a new task', async () => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  ctx.settings.setProject('app', { issueSources: [{ id: 's', kind: 'github-repo', repos: ['o/app'], filters: {} }] as IssueSourceConfig[] });
  const issues = createIssues(ctx, { gh: async () => ghList('o/app', 1) });
  await issues.refresh('app');
  const c = client();
  const create = issues.plugin.ws!['kanban.issues.createTask']!;
  await create(c, { t: 'kanban.issues.createTask', project: 'app', issueKey: 'gh:o/app#1', task: { tickets: [{ key: 'gh:o/app#2' }, { key: 'gh:o/app#1' }] } } as never);
  const id = (c.got.at(-1) as { taskId: number }).taskId;
  assert.deepEqual(ctx.repo.getTask(id)!.tickets!.map((x) => x.key), ['gh:o/app#1', 'gh:o/app#2']);
  // #2 is not among the listed issues, yet it has a task.
  await create(c, { t: 'kanban.issues.createTask', project: 'app', issueKey: 'gh:o/app#2' } as never);
  assert.deepEqual(c.got.at(-1), { t: 'kanban.ok', taskId: id, existed: true });
  assert.equal(ctx.repo.listTasks('app').length, 1);
});

test('a request that awaits the issue answers the task another request made for its additional issue meanwhile', async () => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  ctx.settings.setProject('app', { issueSources: [{ id: 's', kind: 'github-repo', repos: ['o/app'], filters: {} }] as IssueSourceConfig[] });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const issues = createIssues(ctx, { gh: async (args) => (await gate, ghList('o/app', Number(/#?(\d+)$/.exec(args.join(' '))?.[1] ?? 1))) });
  const c = client();
  const first = issues.plugin.ws!['kanban.issues.createTask']!(c, { t: 'kanban.issues.createTask', project: 'app', issueKey: 'gh:o/app#1', task: { tickets: [{ key: 'gh:o/app#2' }] } } as never);
  // While the first awaits its fetch, another request makes the task of its additional issue.
  const other = await createIntegrationTask(ctx, { project: 'app', title: 'B', description: '', ticket: 'gh:o/app#2' }, WHO);
  release();
  await first;
  assert.deepEqual(c.got.at(-1), { t: 'kanban.ok', taskId: other.task.id, existed: true });
  assert.equal(ctx.repo.listTasks('app').length, 1, 'no second task for the issue');
});

test('a key the source answers with instead of the requested one: the task of the answered key is the one answered', async () => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  ctx.settings.setProject('app', { issueSources: [{ id: 's', kind: 'github-repo', repos: ['o/app'], filters: {} }] as IssueSourceConfig[] });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  // Asked for #1, the source answers with #2 (a moved issue).
  const issues = createIssues(ctx, { gh: async () => (await gate, ghList('o/app', 2).slice(1, -1)) });
  const c = client();
  const first = issues.plugin.ws!['kanban.issues.createTask']!(c, { t: 'kanban.issues.createTask', project: 'app', issueKey: 'gh:o/app#1', task: { title: 'A' } } as never);
  const other = await createIntegrationTask(ctx, { project: 'app', title: 'B', description: '', ticket: 'gh:o/app#2' }, WHO);
  release();
  await first;
  assert.deepEqual(c.got.at(-1), { t: 'kanban.ok', taskId: other.task.id, existed: true });
  assert.equal(ctx.repo.listTasks('app').length, 1, 'no second task for the answered key');
});

test('the board is built once until its cards may change, and follows tasks made, retitled or deleted', async (t) => {
  const ctx = makeCtx([def('app', '/tmp/app', { repo: 'o/app' })]);
  ctx.settings.setProject('app', { issueSources: [{ id: 's', kind: 'github-repo', repos: ['o/app'], filters: {} }] as IssueSourceConfig[] });
  const issues = createIssues(ctx, { gh: async () => ghList('o/app', 7) });
  issues.plugin.start!();
  t.after(() => issues.plugin.stop!());
  await issues.refresh('app');
  const board = wallIssues('app');
  assert.equal(wallIssues('app'), board, 'the same board until something changes');

  const made = await createIntegrationTask(ctx, { project: 'app', title: 'Seven', description: '', ticket: 'gh:o/app#7' }, WHO, true);
  assert.equal(made.started, true);
  assert.equal(wallIssues('app')!.items[0].taskId, made.task.id, 'a task made with the card’s ticket shows on it');
  assert.deepEqual(ctx.repo.ticketTaskIds('app'), new Map([['GH:O/APP#7', made.task.id]]));

  // Someone made it a moment earlier: an existing task in To do is started, and says so.
  ctx.repo.updateTask(made.task.id, { status: 'todo' });
  const again = await createIntegrationTask(ctx, { project: 'app', title: 'Seven', description: '', ticket: 'gh:o/app#7' }, WHO, true);
  assert.equal(again.existed, true);
  assert.equal(again.started, true);

  ctx.repo.deleteTask(made.task.id);
  wallChanged('app');
  assert.equal(wallIssues('app')!.items[0].taskId, undefined, 'a deleted task leaves the card');
});
