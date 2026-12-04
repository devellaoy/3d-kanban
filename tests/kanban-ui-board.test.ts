import test from 'node:test';
import assert from 'node:assert/strict';
import {
  boardStats,
  cardRepoIds,
  columnsOf,
  countdown,
  deepLink,
  dropTargets,
  dropZones,
  EMPTY_FILTER,
  filterActive,
  filterIssues,
  matchesFilter,
  needsAttention,
  parseDeepLink,
  phaseBadge,
  pickerRows,
  repoIdFrom,
  reviewTaskOf,
  viaAgent,
  sameRepoPick,
  skillUsage,
  sortCards,
  type BoardFilter,
  orderedProjects,
  projectGroups,
} from '../src/client/kanban/model.js';
import { briefPreset, briefRequest, goLabel, goTitle, postLabel, POST_KEY, readFlag, reviewRequest, reviewFailure, reviewToast, REVIEW_WAIT_MS, writeFlag } from '../src/client/kanban/prpickmodel.js';
import { checkMove, moveTargets } from '../src/shared/kanban/moves.js';
import { BOARD_COLUMNS, RUN_STATES, TASK_STATUSES, type KanbanProjectInfo, type KanbanTaskCard, type NormalizedIssue, type ProjectSettings } from '../src/shared/kanban/types.js';

function card(id: number, over: Partial<KanbanTaskCard> = {}): KanbanTaskCard {
  return {
    id,
    project: 'web',
    title: `Task ${id}`,
    type: 'implement',
    status: 'todo',
    repoIds: null,
    runState: 'idle',
    reviewRound: 0,
    reviewRounds: 2,
    useReview: true,
    tool: 'claude',
    prs: [],
    tags: [],
    commentCount: 0,
    pendingCount: 0,
    createdBy: 'Ada',
    createdAt: id * 1000,
    updatedAt: id * 1000,
    ...over,
  };
}

const project: KanbanProjectInfo = {
  id: 'web',
  name: 'Web',
  dir: '/code/web',
  repos: [
    { id: 'web', name: 'web', kind: 'git', dir: '/code/web', primary: true, remote: 'acme/web' },
    { id: 'api', name: 'api', kind: 'git', dir: '/code/api', primary: false, remote: 'acme/api' },
  ],
  open: true,
  settings: { maxConcurrent: 2, planApproval: 'auto', issueSources: 0, promptOverrides: 0, reviewRounds: 2 },
};
const f = (over: Partial<BoardFilter> = {}): BoardFilter => ({ ...EMPTY_FILTER, ...over });

test('the search matches #id exactly, and words anywhere in title, ticket, tags and repository names', () => {
  const c = card(12, { title: 'Fix login redirect', ticket: 'UYT-1415', tags: ['auth'], repoIds: ['api'] });
  assert.equal(matchesFilter(c, f({ q: '#12' }), project), true);
  assert.equal(matchesFilter(c, f({ q: '#1' }), project), false, '#1 is task 1, not a prefix of 12');
  assert.equal(matchesFilter(c, f({ q: 'login uyt-1415' }), project), true);
  assert.equal(matchesFilter(c, f({ q: 'auth api' }), project), true);
  assert.equal(matchesFilter(c, f({ q: 'login logout' }), project), false, 'every word has to match');
  // A task with several issues is found by any of their keys.
  const two = card(13, { title: 'Two issues', ticket: 'UYT-1', tickets: [{ key: 'UYT-1' }, { key: 'gh:acme/api#77' }] });
  assert.equal(matchesFilter(two, f({ q: 'api#77' }), project), true);
  assert.equal(matchesFilter(two, f({ q: 'uyt-1' }), project), true);
  assert.equal(matchesFilter(two, f({ q: 'uyt-2' }), project), false);
});

test('the repository filter: a task with no subset works in all of its project’s repositories', () => {
  assert.equal(matchesFilter(card(1, { repoIds: null }), f({ repos: ['api'] }), project), true);
  assert.equal(matchesFilter(card(2, { repoIds: ['web'] }), f({ repos: ['api'] }), project), false);
  assert.equal(matchesFilter(card(3, { repoIds: ['web', 'api'] }), f({ repos: ['api'] }), project), true);
});

test('state, tool and ticket filters', () => {
  const running = card(1, { status: 'in_progress', runState: 'running' });
  const asking = card(2, { status: 'waiting', waitingReason: 'plan_questions' });
  const limited = card(3, { status: 'waiting', waitingReason: 'usage_limit', retryAt: 5000, tool: 'codex' });
  const withPr = card(4, { status: 'review', ticket: 'X-1', prs: [{ repoId: 'web', number: 5, url: 'u', state: 'OPEN' }] });
  const all = [running, asking, limited, withPr];
  const ids = (flt: BoardFilter) => all.filter((c) => matchesFilter(c, flt, project)).map((c) => c.id);
  assert.deepEqual(ids(f({ state: 'running' })), [1]);
  assert.deepEqual(ids(f({ state: 'attention' })), [2], 'a usage-limit wait retries by itself: it doesn’t need you');
  assert.deepEqual(ids(f({ state: 'retrying' })), [3]);
  assert.deepEqual(ids(f({ state: 'has_pr' })), [4]);
  assert.deepEqual(ids(f({ tools: ['codex'] })), [3]);
  assert.deepEqual(ids(f({ ticket: 'with' })), [4]);
  assert.deepEqual(ids(f({ ticket: 'without' })), [1, 2, 3]);
  // The list decides, whatever the legacy field says.
  const listed = card(5, { tickets: [{ key: 'X-2' }, { key: 'X-3' }] });
  assert.equal(matchesFilter(listed, f({ ticket: 'with' }), project), true);
  assert.equal(matchesFilter(listed, f({ ticket: 'without' }), project), false);
  assert.equal(matchesFilter(card(6, { tickets: [] }), f({ ticket: 'without' }), project), true);
  assert.equal(filterActive(f()), false);
  assert.equal(filterActive(f({ q: '  ' })), false);
  assert.equal(filterActive(f({ ticket: 'with' })), true);
});

test('columns: to do oldest first, waiting ones that need you first, the rest latest change first', () => {
  const todo = sortCards([card(3), card(1), card(2)], 'todo').map((c) => c.id);
  assert.deepEqual(todo, [1, 2, 3]);
  const waiting = sortCards(
    [card(1, { status: 'waiting', waitingReason: 'usage_limit', updatedAt: 1 }), card(2, { status: 'waiting', waitingReason: 'failed', updatedAt: 50 }), card(3, { status: 'waiting', waitingReason: 'plan_approval', updatedAt: 10 })],
    'waiting',
  ).map((c) => c.id);
  assert.deepEqual(waiting, [3, 2, 1]);
  const review = sortCards([card(1, { updatedAt: 5 }), card(2, { updatedAt: 9 })], 'review').map((c) => c.id);
  assert.deepEqual(review, [2, 1]);
});

test('columnsOf keeps to the picked project and puts archived cards in their own column', () => {
  const cards = [card(1), card(2, { project: 'other' }), card(3, { status: 'archived' }), card(4, { status: 'done' })];
  const cols = columnsOf(cards, f(), [project], 'web');
  assert.deepEqual(cols.todo.map((c) => c.id), [1]);
  assert.deepEqual(cols.archived.map((c) => c.id), [3]);
  assert.deepEqual(cols.done.map((c) => c.id), [4]);
  assert.equal(columnsOf(cards, f(), [project], null).todo.length, 2, 'all projects');
  const s = boardStats(cards, null);
  assert.equal(s.total, 3, 'the archive is not on the board');
  assert.equal(s.done, 1);
});

test('drop zones come straight from shared/kanban/moves.ts, for every status and run state', () => {
  for (const status of TASK_STATUSES) {
    for (const runState of RUN_STATES) {
      for (const hasWorker of [false, true]) {
        const c = card(1, { status, runState, workerId: hasWorker ? 'w1' : undefined });
        const subject = { status, runState };
        assert.deepEqual(dropTargets(c), moveTargets(subject));
        for (const z of dropZones(c)) {
          const check = checkMove(subject, z.to);
          assert.equal(z.ok, check.ok, `${status}/${runState}/${hasWorker} → ${z.to}`);
          if (!check.ok) assert.equal(z.reason, check.reason);
        }
        // Every board column but its own, and the archive.
        assert.deepEqual(dropZones(c).map((z) => z.to).sort(), [...BOARD_COLUMNS, 'archived' as const].filter((x) => x !== status).sort());
      }
    }
  }
});

test('the rules the board shows: todo ↔ done never, a worker at rest does not stop a reset', () => {
  assert.deepEqual(dropTargets(card(1, { status: 'todo' })), ['in_progress', 'archived']);
  assert.ok(!dropTargets(card(1, { status: 'done' })).includes('todo'));
  assert.ok(dropTargets(card(1, { status: 'review' })).includes('todo'));
  assert.ok(dropTargets(card(1, { status: 'review', reviewerWorkerId: 'r1' })).includes('todo'), 'its workers go home as it resets');
  assert.deepEqual(dropTargets(card(1, { status: 'in_progress', runState: 'running' })), []);
});

test('the phase badge shows the round only for review and fix', () => {
  assert.deepEqual(phaseBadge(card(1, { phase: 'review', reviewRound: 2, reviewRounds: 3 })), { phase: 'review', round: '2/3' });
  assert.deepEqual(phaseBadge(card(1, { phase: 'fix', reviewRound: 1, reviewRounds: 3 })), { phase: 'fix', round: '1/3' });
  assert.deepEqual(phaseBadge(card(1, { phase: 'plan' })), { phase: 'plan' });
  assert.deepEqual(phaseBadge(card(1, { phase: 'review', reviewRound: 4, reviewRounds: 3 })), { phase: 'review', round: '4/4' }, 'a round by hand past the setting');
  assert.equal(phaseBadge(card(1)), null);
});

test('countdown', () => {
  assert.equal(countdown(10_000, 10_000), 'now');
  assert.equal(countdown(55_000, 10_000), '45 s');
  assert.equal(countdown(10_000 + 245_000, 10_000), '4 min 05 s');
  assert.equal(countdown(2 * 3600_000 + 10 * 60_000, 0), '2 h 10 min');
  assert.equal(countdown(1500, 0, { s: 's', min: 'min', h: 'h', now: 'hetken' }), '2 s');
});

test('needsAttention', () => {
  assert.equal(needsAttention(card(1, { status: 'waiting', waitingReason: 'agent_asking' })), true);
  assert.equal(needsAttention(card(1, { status: 'review', waitingReason: 'agent_asking' })), false);
});

test('deep links: ?task opens it, ?project picks it, and the rest of the query stays', () => {
  assert.deepEqual(parseDeepLink('?task=12&project=web'), { task: 12, project: 'web', settings: false });
  assert.deepEqual(parseDeepLink('?task=abc&project=Bad%20Id&settings=1'), { settings: true });
  assert.equal(deepLink('?x=1', { task: 7 }), '?x=1&task=7');
  assert.equal(deepLink('?task=7&project=web', { task: null }), '?project=web');
  assert.equal(deepLink('?task=7&settings=1', { project: 'api' }), '?task=7&project=api');
  assert.equal(deepLink('?task=7', { task: null }), '');
});

test('issues: chips and search narrow the list', () => {
  const issue = (key: string, over: Partial<NormalizedIssue> = {}): NormalizedIssue => ({ source: 'jira', key, title: key, url: '', body: '', labels: [], updatedAt: '', ...over });
  const items = [issue('UYT-1', { status: 'To Do', labels: ['ai'] }), issue('UYT-2', { status: 'Done', assignee: 'me' }), issue('gh:acme/web#3', { source: 'github-repo', title: 'Login bug', repo: 'acme/web' })];
  const keys = (flt: Partial<Parameters<typeof filterIssues>[1]>) => filterIssues(items, { q: '', source: '', status: '', label: '', assignee: '', ...flt }).map((i) => i.key);
  assert.deepEqual(keys({ source: 'jira' }), ['UYT-1', 'UYT-2']);
  assert.deepEqual(keys({ status: 'Done' }), ['UYT-2']);
  assert.deepEqual(keys({ label: 'ai' }), ['UYT-1']);
  assert.deepEqual(keys({ assignee: 'me' }), ['UYT-2']);
  assert.deepEqual(keys({ q: 'login acme' }), ['gh:acme/web#3']);
  const nested = [issue('UYT-5', { issueType: 'Story' }), issue('UYT-6', { issueType: 'Sub-task', subtask: true, parent: { key: 'UYT-5', title: 'Checkout flow' } })];
  const found = (q: string) => filterIssues(nested, { q, source: '', status: '', label: '', assignee: '' }).map((i) => i.key);
  assert.deepEqual(found('uyt-5'), ['UYT-5', 'UYT-6'], 'a story’s key finds its sub-tasks');
  assert.deepEqual(found('checkout'), ['UYT-6'], 'and so does its title');
  assert.deepEqual(found('sub-task'), ['UYT-6'], 'the type is searched');
});

test('the PR picker lists this PR once, then its bundle, then the others, without repeats', () => {
  const self = { repo: 'acme/web', number: 5, title: 'Web', url: 'u' };
  const bundle = [
    { repo: 'ACME/web', number: 5, url: 'u', title: 'Web', state: 'OPEN' as const },
    { repo: 'acme/api', number: 9, url: 'u', title: 'Api', state: 'OPEN' as const, taskId: 3 },
  ];
  const others = [
    { repo: 'acme/api', number: 9, title: 'Api', url: 'u' },
    { repo: 'acme/docs', number: 1, title: 'Docs', url: 'u' },
  ];
  const rows = pickerRows(self, bundle, others);
  assert.deepEqual(rows.related.map((r) => `${r.repo}#${r.number}`), ['acme/api#9']);
  assert.deepEqual(rows.rest.map((r) => `${r.repo}#${r.number}`), ['acme/docs#1']);
});

test("the PR picker's review is always a new kanban task request with no task id, with the two ticks", () => {
  const item = (repo: string, number: number, taskId?: number) => ({ repo, number, url: 'u', title: 't', state: 'OPEN' as const, ...(taskId !== undefined ? { taskId } : {}) });
  const bundle = [item('acme/web', 5, 3), item('Acme/Api', 9, 3)];
  const all = [...bundle, item('acme/docs', 1)];
  const off = { post: false, uiTest: false };
  assert.deepEqual(reviewRequest('p1', ['acme/web#5'], all, off), { t: 'kanban.pr.review', project: 'p1', prs: [{ repo: 'acme/web', number: 5 }], post: false, uiTest: false }, 'just this PR is a kanban review too');
  assert.deepEqual(reviewRequest('p1', ['acme/web#5', 'acme/api#9'], all, { post: true, uiTest: false }), {
    t: 'kanban.pr.review',
    project: 'p1',
    prs: [
      { repo: 'acme/web', number: 5 },
      { repo: 'Acme/Api', number: 9 },
    ],
    post: true,
    uiTest: false,
  });
  const ui = reviewRequest('p1', ['acme/web#5', 'acme/api#9'], all, { post: false, uiTest: true });
  assert.equal('taskId' in ui, false);
  assert.equal(ui.uiTest, true);
  assert.equal('taskId' in reviewRequest('p1', ['acme/web#5', 'acme/docs#1'], all, off), false, 'a mix of tasks sends no task either');
  assert.deepEqual(reviewRequest('p1', ['acme/web#5', 'acme/gone#2'], all, off).prs, [{ repo: 'acme/web', number: 5 }], 'a key nothing answers to is left out');
  assert.deepEqual(briefRequest('p1', ['acme/web#5', 'acme/api#9'], all, bundle), {
    t: 'kanban.pr.brief',
    project: 'p1',
    prs: [
      { repo: 'acme/web', number: 5 },
      { repo: 'Acme/Api', number: 9 },
    ],
    taskId: 3,
  });
  assert.equal('taskId' in briefRequest('p1', ['acme/web#5', 'acme/docs#1'], all, bundle), false);
  assert.deepEqual(briefPreset({ prompt: 'Review these', title: 'Review of 2 PRs', pr: 5 }), { pattern: 'review', pr: 5, title: 'Review of 2 PRs', prompt: 'Review these' });
});

test("the PR picker's words: its button, its tick and its toast follow the number of PRs", () => {
  assert.equal(goLabel('review', 1, true), 'Review this PR');
  assert.equal(goLabel('review', 1, false), 'Review this PR');
  assert.equal(goLabel('review', 3, false), 'Review 3 PRs together');
  assert.equal(goLabel('panel', 1, true), 'Call the panel for this PR');
  assert.equal(goLabel('panel', 2, false), 'Call the panel for 2 PRs');
  assert.match(goTitle('review', 2), /kanban task.*review settings/);
  assert.match(goTitle('panel', 2), /meeting room/);
  assert.equal(goTitle('review', 0), 'Tick at least one pull request first');
  assert.equal(postLabel(1), 'Post the review on the pull request when it is done');
  assert.equal(postLabel(0), 'Post the review on the pull request when it is done');
  assert.equal(postLabel(2), 'Post the review on the pull requests when it is done');
  assert.match(reviewFailure('The office didn’t answer'), /may still be starting\. Look at the board before you try again/);
  assert.equal(reviewFailure('No desk is free'), 'No desk is free');
  assert.ok(REVIEW_WAIT_MS > 30_000, 'longer than the office’s ordinary wait');
  assert.equal(reviewToast(1, { taskId: 7, workerId: 'w1' }), 'The review of the PR is kanban task #7');
  assert.equal(reviewToast(3, { taskId: 7, workerId: 'w1' }), 'The review of the 3 PRs is kanban task #7');
  assert.equal(reviewToast(2, { taskId: 7 }), 'The review of the 2 PRs is queued: task #7 starts when the office has room');
});

test("the PR picker's ticks are off until saved, and a storage that throws or is missing changes nothing", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  assert.equal(readFlag(POST_KEY, store), false, 'off by default');
  writeFlag(POST_KEY, true, store);
  assert.equal(readFlag(POST_KEY, store), true);
  writeFlag(POST_KEY, false, store);
  assert.equal(readFlag(POST_KEY, store), false);
  const broken = {
    getItem: (): string => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(readFlag(POST_KEY, broken), false);
  assert.doesNotThrow(() => writeFlag(POST_KEY, true, broken));
  assert.equal(readFlag(POST_KEY, undefined), false);
  assert.doesNotThrow(() => writeFlag(POST_KEY, true, undefined));
});

test("the PR picker's review goes into a task only when every picked PR is that one task's bundle item", () => {
  const item = (repo: string, number: number, taskId?: number) => ({ repo, number, url: 'u', title: `${repo}#${number}`, state: 'OPEN' as const, ...(taskId !== undefined ? { taskId } : {}) });
  const bundle = [item('acme/web', 5, 3), item('ACME/api', 9, 3), item('acme/api', 11, 4), item('acme/docs', 1)];
  assert.equal(reviewTaskOf(['acme/web#5', 'acme/api#9'], bundle), 3, 'all the same task (any way of writing the repository)');
  assert.equal(reviewTaskOf(['acme/web#5'], bundle), 3);
  assert.equal(reviewTaskOf(['acme/web#5', 'acme/api#11'], bundle), undefined, 'two tasks: a review task of its own');
  assert.equal(reviewTaskOf(['acme/web#5', 'acme/docs#1'], bundle), undefined, 'a bundle item of no task');
  assert.equal(reviewTaskOf(['acme/web#5', 'acme/other#2'], bundle), undefined, 'one of the other open PRs');
  assert.equal(reviewTaskOf([], bundle), undefined);
});

test('repository ids for the settings editor are short, valid and unique', () => {
  assert.equal(repoIdFrom('My API', new Set()), 'my-api');
  assert.equal(repoIdFrom('api', new Set(['api'])), 'api-2');
  assert.equal(repoIdFrom('___', new Set()), 'repo');
  assert.match(repoIdFrom('a-really-long-repository-name-here', new Set()), /^[a-z0-9][a-z0-9-]{0,19}$/);
});

test('skill usage lists the projects that pick a skill for a tool', () => {
  const p = (skills: ProjectSettings['skills']): ProjectSettings => ({ branchInstructions: '', generalInstructions: '', testingInstructions: '', maxConcurrent: 2, issueSources: [], prompts: {}, skills });
  const settings = { projects: { web: p({ pr: { claude: ['jopox-pr'] } }), api: p({ review: { codex: ['jopox-pr'] } }), none: p({}) } };
  assert.deepEqual(skillUsage(settings, 'jopox-pr', 'claude'), ['web']);
  assert.deepEqual(skillUsage(settings, 'jopox-pr', 'codex'), ['api']);
});

test("a task's repositories always have the primary one in them, as the engine has it", () => {
  assert.deepEqual(cardRepoIds({ repoIds: null }, project), ['web', 'api']);
  assert.deepEqual(cardRepoIds({ repoIds: ['api'] }, project), ['web', 'api']);
  assert.deepEqual(cardRepoIds({ repoIds: ['web'] }, project), ['web']);
  assert.deepEqual(cardRepoIds({ repoIds: ['api'] }), ['api'], 'without the project there is no primary to add');
});

test('two repository picks that come to the same repositories are no change', () => {
  assert.equal(sameRepoPick(['web', 'api'], ['api'], project), true, 'an old pick without the primary one');
  assert.equal(sameRepoPick(['web', 'api'], null, project), true);
  assert.equal(sameRepoPick(['api', 'web'], ['web', 'api'], project), true);
  assert.equal(sameRepoPick(['web'], null, project), false);
  assert.equal(sameRepoPick(['web'], ['web', 'api'], project), false);
});

test('On hold: the longest-held card first, and the column takes the cards of its status', () => {
  const held = (id: number, at: number) => card(id, { status: 'on_hold', updatedAt: 9000 - id, hold: { at, by: 'Ada', from: 'review' } });
  const cards = [held(1, 300), held(2, 100), held(3, 200), card(4, { status: 'review' })];
  assert.deepEqual(sortCards(cards.slice(0, 3), 'on_hold').map((c) => c.id), [2, 3, 1]);
  const cols = columnsOf(cards, f(), [project], 'web');
  assert.deepEqual(cols.on_hold.map((c) => c.id), [2, 3, 1]);
  assert.equal(cols.review.length, 1);
});

test('dropZones: a waiting or review card may go on hold, an on hold card back where it came from (not to work)', () => {
  for (const status of ['waiting', 'review'] as const) {
    const z = dropZones({ status, runState: 'idle' }).find((x) => x.to === 'on_hold');
    assert.deepEqual([z?.ok, z?.action], [true, 'hold']);
    assert.equal(dropZones({ status, runState: 'running' }).find((x) => x.to === 'on_hold')?.ok, false);
  }
  const held = dropZones({ status: 'on_hold', runState: 'idle', hold: { at: 1, by: 'Ada', from: 'waiting' } });
  assert.equal(held.some((x) => x.to === 'on_hold'), false);
  assert.equal(held.find((x) => x.to === 'waiting')?.action, 'unhold');
  assert.equal(held.find((x) => x.to === 'in_progress')?.ok, false);
  assert.deepEqual(dropTargets({ status: 'on_hold', runState: 'idle', hold: { at: 1, by: 'Ada', from: 'waiting' } }).sort(), ['archived', 'done', 'review', 'todo', 'waiting']);
  assert.deepEqual(dropTargets({ status: 'on_hold', runState: 'idle', hold: { at: 1, by: 'Ada', from: 'review' } }).sort(), ['archived', 'done', 'review', 'todo']);
});

test('boardStats counts a held task in the total only', () => {
  const s = boardStats([card(1, { status: 'on_hold' })], null);
  assert.deepEqual([s.total, s.running, s.attention, s.review, s.done], [1, 0, 0, 0, 0]);
});

test('the task view names the agent that created a task (the created event\'s via), and nothing for a person\'s own', () => {
  const ev = (kind: string, data?: unknown) => ({ id: 1, taskId: 1, kind, at: 1, data }) as Parameters<typeof viaAgent>[0][number];
  assert.equal(viaAgent([ev('moved'), ev('created', { by: 'Panu', via: 'Ada', viaWorker: 'w1' })]), 'Ada');
  assert.equal(viaAgent([ev('created', { by: 'Panu' })]), undefined);
  assert.equal(viaAgent([ev('created', { via: 5 })]), undefined);
  assert.equal(viaAgent([]), undefined);
});

test('projectGroups lists the elevator order: top group first, top floor first', () => {
  const list = [{ id: 'web', repo: 'acme/web' }, { id: 'api', repo: 'acme/api' }, { id: 'notes' }, { id: 'shop', repo: 'Globex/shop' }];
  const copy = list.map((p) => ({ ...p }));
  const groups = projectGroups(list);
  assert.deepEqual(groups.map((g) => [g.label, g.projects.map((p) => p.id)]), [['Globex', ['shop']], ['Local', ['notes']], ['acme', ['api', 'web']]]);
  assert.deepEqual(list, copy);
  assert.deepEqual(orderedProjects(list).map((p) => p.id), ['shop', 'notes', 'api', 'web']);
  assert.deepEqual(orderedProjects(list), groups.flatMap((g) => g.projects));
});

test('projectGroups joins owners that differ only in case and handles one owner or none', () => {
  const groups = projectGroups([{ id: 'a', repo: 'Acme/a' }, { id: 'b', repo: 'acme/b' }]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].label, 'Acme');
  assert.deepEqual(groups[0].projects.map((p) => p.id), ['b', 'a']);
  assert.deepEqual(projectGroups([]), []);
  assert.deepEqual(orderedProjects([]), []);
});
