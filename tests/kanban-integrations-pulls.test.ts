import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { MergeWatch } from '../src/server/github.js';
import { branchOwners, branchPrs, findBundle, findTaskPrs, mentionsTicket, prState, sharedBranch, ticketToken, type RepoPulls } from '../src/server/kanban/integrations/pulls/bundle.js';
import { createPullsParts } from '../src/server/kanban/integrations/pulls/index.js';
import { floorPulled } from '../src/server/kanban/integrations/pulls/board.js';
import { staleLookups } from '../src/server/kanban/integrations/pulls/stale.js';
import { PR_REVIEW_MAX } from '../src/shared/kanban/types.js';
import { parseKanbanClientMsg } from '../src/shared/kanban/protocol.js';
import type { Floor } from '../src/server/floor.js';
import type { GhPull, MeetingRequest } from '../src/shared/protocol.js';
import { WHO, client, def, makeCtx } from './kanban-integrations-ctx.js';

const pr = (number: number, headRefName: string, title = `PR ${number}`, state = 'OPEN', isDraft = false) => ({ number, title, url: `https://github.com/x/y/pull/${number}`, state, isDraft, headRefName });
const LISTS: RepoPulls[] = [
  { repo: 'o/web', repoId: 'web', pulls: [pr(10, 'feat/UYT-1415-login', 'UYT-1415: login'), pr(11, 'fix/other'), pr(12, 'feat/UYT-14150', 'unrelated UYT-14150')] },
  { repo: 'o/api', repoId: 'api', pulls: [pr(10, 'feat/UYT-1415-login', 'Login API', 'MERGED'), pr(3, 'office/bolt-1a2b', 'Refactor', 'OPEN', true)] },
];

test('a bundle: the same branch, or the same ticket, across the repositories', () => {
  assert.deepEqual(findBundle(LISTS, { branch: 'feat/UYT-1415-login' }).map((p) => `${p.repo}#${p.number}:${p.state}`), ['o/api#10:MERGED', 'o/web#10:OPEN']);
  assert.deepEqual(findBundle(LISTS, { ticket: 'UYT-1415' }).map((p) => `${p.repo}#${p.number}`), ['o/api#10', 'o/web#10'], 'UYT-14150 is another ticket');
  assert.equal(mentionsTicket('fix UYT-1415.', 'uyt-1415'), true);
  assert.equal(mentionsTicket('xUYT-1415', 'UYT-1415'), false, 'a word of its own');
  assert.equal(mentionsTicket('feat/uyt-1415-login', 'UYT-1415'), true);
  assert.equal(mentionsTicket('UYT-14150', 'UYT-1415'), false);
  assert.equal(ticketToken('gh:o/web#12'), undefined, "a GitHub issue's number is too common to match by");
  assert.equal(prState({ state: 'OPEN', isDraft: true }), 'DRAFT');
});

test("a PR naming any of a task's Jira keys is offered", () => {
  const task = { id: 7, ticket: 'UYT-1', tickets: [{ key: 'UYT-1' }, { key: 'gh:o/web#5' }, { key: 'UYT-14150' }], branches: {}, prs: [] };
  assert.deepEqual(findBundle(LISTS, { taskId: 7 }, task).map((p) => `${p.repo}#${p.number}`), ['o/web#12']);
  assert.deepEqual(findBundle(LISTS, { taskId: 7 }, { ...task, tickets: [{ key: 'UYT-1' }, { key: 'UYT-1415' }] }).map((p) => `${p.repo}#${p.number}`), ['o/api#10', 'o/web#10']);
});

test("a task's bundle: its linked PRs, its branches in any repository, its ticket", () => {
  const task = {
    id: 7,
    branch: 'office/bolt-1a2b',
    ticket: 'UYT-1415',
    branches: {},
    prs: [{ repoId: 'web', repo: 'o/web', number: 11, url: 'https://github.com/o/web/pull/11', state: 'OPEN' as const, createdAt: 0, updatedAt: 0 }, { repoId: 'lib', repo: 'o/lib', number: 2, url: 'https://github.com/o/lib/pull/2', state: 'MERGED' as const, createdAt: 0, updatedAt: 0 }],
  };
  const got = findBundle(LISTS, { taskId: 7 }, task, (repo, n) => (repo === 'o/web' && n === 11 ? 7 : undefined));
  assert.deepEqual(got.map((p) => `${p.repo}#${p.number}`), ['o/api#3', 'o/api#10', 'o/lib#2', 'o/web#10', 'o/web#11']);
  assert.equal(got.find((p) => p.repo === 'o/web' && p.number === 11)?.taskId, 7);
  assert.equal(got.find((p) => p.repo === 'o/lib')?.title, 'PR #2', 'a linked PR no list has is still there');
  assert.deepEqual(findBundle(LISTS, { taskId: 7 }), [], 'no such task: nothing');
});

test('MergeWatch keys by repository and number: two repositories’ #10 are two PRs', () => {
  const w = new MergeWatch();
  const p = (number: number, state: string, repo?: string) => ({ number, state, ...(repo ? { repo } : {}) }) as GhPull;
  w.look([p(10, 'OPEN'), p(10, 'OPEN', 'o/api')]);
  assert.deepEqual(w.look([p(10, 'OPEN'), p(10, 'MERGED', 'o/api')]).map((x) => x.repo), ['o/api']);
  assert.equal(w.ring(10), true, "the floor's own #10 hasn't rung");
  assert.equal(w.ring(10, 'o/api'), true);
  assert.equal(w.ring(10, 'O/API'), false, 'the repository in any case');
});

/** gh for a repository's PRs: none of them from a fork, or none asked. */
const notFork = async (args: string[]) => (args[0] === 'repo' ? 'main\n' : '{"isCrossRepository":false}');
/** A PR created after the tasks of a test were. */
const LATER = new Date(Date.now() + 60_000).toISOString();
/** gh that is not needed: the review marks' GraphQL gets an empty answer, anything else is refused. */
const noGh = async (args: string[]) => (args[0] === 'api' ? '{"data":{"repository":{}}}' : Promise.reject(new Error('gh not needed')));

function project() {
  const base = path.join(makeCtx().tmp, 'repos');
  const web = path.join(base, 'web');
  const api = path.join(base, 'api');
  for (const d of [web, api]) mkdirSync(path.join(d, '.git'), { recursive: true });
  const ctx = makeCtx([def('web', web, { repo: 'o/web', repos: [{ id: 'web', name: 'web', kind: 'git', dir: web, remote: 'o/web', primary: true }, { id: 'api', name: 'api', kind: 'git', dir: api, remote: 'o/api', primary: false }] })]);
  return { ctx, web, api };
}

test('a review of several PRs: each must be one of the project’s repositories’, and there', async () => {
  const { ctx } = project();
  const ghCalls: string[][] = [];
  const parts = createPullsParts(ctx, {
    gh: async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(args[3] === 'o/web' ? LISTS[0].pulls : LISTS[1].pulls);
      if (args[0] === 'pr' && args[1] === 'view' && args[2] === '77') return JSON.stringify(pr(77, 'late'));
      throw new Error('GraphQL: Could not resolve to a PullRequest with the number of 404.');
    },
  });
  assert.match(String(await parts.checkReview({ project: 'web', prs: [{ repo: 'o/other', number: 1 }] })), /o\/other isn't one of the project's repositories \(o\/web, o\/api\)/);
  assert.match(String(await parts.checkReview({ project: 'web', prs: [{ repo: 'o/api', number: 404 }] })), /o\/api has no pull request #404/);
  assert.match(String(await parts.checkReview({ project: 'nope', prs: [{ repo: 'o/api', number: 1 }] })), /no project nope/);
  assert.match(String(await parts.api.brief!({ project: 'web', prs: [{ repo: 'o/web', number: 10 }], taskId: 99 })), /no task #99/);
  const ok = await parts.checkReview({ project: 'web', prs: [{ repo: 'O/Web', number: 10 }, { repo: 'o/api', number: 77 }] });
  assert.ok(typeof ok === 'object');
  assert.deepEqual(ok.prs.map((p) => `${p.repo}#${p.number}:${p.title}`), ['o/web#10:UYT-1415: login', 'o/api#77:PR 77'], 'the repository as the project names it; one not in the list asked of gh');
});

test('a review request that cannot be looked up in time is refused with nothing started, so it can be sent again', async () => {
  const { ctx } = project();
  ctx.engine = { ...ctx.engine, reviewPrs: async () => assert.fail('nothing may be started') } as typeof ctx.engine;
  const parts = createPullsParts(ctx, { checkMs: 50, gh: () => new Promise(() => undefined) });
  assert.match(String(await parts.api.review({ project: 'web', prs: [{ repo: 'o/web', number: 10 }] }, WHO)), /could not be looked up in time, so nothing was started: try again/);
});

test('kanban.pr.review hands post and uiTest on to the engine, and leaves them out when they are not asked for', async () => {
  const { ctx } = project();
  const asked: Record<string, unknown>[] = [];
  ctx.engine = { ...ctx.engine, reviewPrs: async (req: Record<string, unknown>) => (asked.push(req), { taskId: 5 }) } as typeof ctx.engine;
  ctx.floors.set('web', { githubFor: () => ({ pulls: { items: LISTS[0].pulls, fetchedAt: 1, loading: false } }) } as unknown as Floor);
  const parts = createPullsParts(ctx, { gh: async () => Promise.reject(new Error('gh not needed')) });
  const c = client();
  await parts.plugin.ws!['kanban.pr.review']!(c, { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'o/web', number: 10 }], post: true, uiTest: true, rid: 'a' });
  await parts.plugin.ws!['kanban.pr.review']!(c, { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'o/web', number: 10 }], rid: 'b' });
  assert.equal(asked[0].post, true);
  assert.equal(asked[0].uiTest, true);
  assert.ok(!('post' in asked[1]) && !('uiTest' in asked[1]));
});

test('a checked review carries each PR’s base branch and whether it is a fork’s: from the list when it has them, else asked of gh, else left out', async () => {
  const { ctx } = project();
  const views: string[][] = [];
  const parts = createPullsParts(ctx, {
    gh: async (args) => {
      if (args[1] === 'list') return JSON.stringify(args[3] === 'o/web' ? [{ ...pr(10, 'feat/a'), baseRefName: 'develop', isCrossRepository: false }, pr(11, 'feat/b')] : [pr(5, 'feat/c')]);
      if (args[1] === 'view') {
        views.push(args);
        if (args[2] === '11') return JSON.stringify({ baseRefName: 'main', isCrossRepository: true });
        throw new Error('gh failed');
      }
      throw new Error('GraphQL: nothing');
    },
  });
  const ok = await parts.checkReview({ project: 'web', prs: [{ repo: 'o/web', number: 10 }, { repo: 'o/web', number: 11 }, { repo: 'o/api', number: 5 }] });
  assert.ok(typeof ok === 'object');
  assert.deepEqual(ok.prs.map((p) => [p.number, p.base, p.fork]), [[10, 'develop', false], [11, 'main', true], [5, undefined, undefined]]);
  assert.deepEqual(views.map((v) => v[2]), ['11', '5'], 'the list that has them is not asked again; a failed question leaves them out and fails nothing');
  assert.ok(views[0].includes('baseRefName,isCrossRepository'));
});

test('a review of several PRs is checked here and run by the engine; the answer names its task and reviewer', async () => {
  const { ctx } = project();
  const asked: { req: unknown; who: string }[] = [];
  ctx.engine = { ...ctx.engine, reviewPrs: async (req: unknown, who: { name: string }) => (asked.push({ req, who: who.name }), { taskId: 42, workerId: 'w9' }) } as typeof ctx.engine;
  const floor = { githubFor: (repo?: string) => ({ pulls: { items: (repo === 'o/api' ? LISTS[1] : LISTS[0]).pulls, fetchedAt: 1, loading: false } }) } as unknown as Floor;
  ctx.floors.set('web', floor);
  const parts = createPullsParts(ctx, { gh: async () => Promise.reject(new Error('gh not needed')) });
  const t = ctx.repo.createTask({ project: 'web', title: 'Login', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  const c = client();
  await parts.plugin.ws!['kanban.pr.review']!(c, { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'O/Web', number: 10 }, { repo: 'o/api', number: 10 }], taskId: t.id, tool: 'codex', rid: 'r' });
  assert.deepEqual(c.got.at(-1), { t: 'kanban.ok', rid: 'r', taskId: 42, workerId: 'w9' });
  assert.equal(asked.length, 1);
  assert.ok(!('taskId' in (asked[0].req as object)), 'a review names no task: an old browser tab\'s taskId is not passed on');
  assert.equal(asked[0].who, 'Tester');
  assert.deepEqual(asked[0].req, {
    project: 'web',
    prs: [
      { repo: 'o/web', number: 10, title: 'UYT-1415: login', url: 'https://github.com/x/y/pull/10', branch: 'feat/UYT-1415-login' },
      { repo: 'o/api', number: 10, title: 'Login API', url: 'https://github.com/x/y/pull/10', branch: 'feat/UYT-1415-login' },
    ],
    tool: 'codex',
  }, 'the PRs as the project names them, with what their lists say');
  // Refused before the engine hears of it: a stranger's repository, a PR twice, too many, the engine's own no.
  await parts.plugin.ws!['kanban.pr.review']!(c, { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'o/other', number: 1 }], rid: 'x' });
  assert.match((c.got.at(-1) as { message: string }).message, /o\/other isn't one of the project's repositories/);
  assert.match(String(await parts.api.review({ project: 'web', prs: [{ repo: 'o/web', number: 10 }, { repo: 'O/WEB', number: 10 }] }, WHO)), /o\/web#10 is picked twice/);
  const many = Array.from({ length: PR_REVIEW_MAX + 1 }, (_, i) => ({ repo: 'o/web', number: i + 1 }));
  assert.match(String(await parts.api.review({ project: 'web', prs: many }, WHO)), new RegExp(`at most ${PR_REVIEW_MAX}`));
  assert.equal(asked.length, 1, 'none of those reached the engine');
  ctx.engine = { ...ctx.engine, reviewPrs: async () => 'No desk is free' } as typeof ctx.engine;
  await parts.plugin.ws!['kanban.pr.review']!(c, { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'o/web', number: 10 }], rid: 'y' });
  assert.deepEqual(c.got.at(-1), { t: 'kanban.error', rid: 'y', message: 'No desk is free' });
  // The bundle over WS, from the floor's lists: open ones only, unless asked for all.
  await parts.plugin.ws!['kanban.pr.bundle']!(c, { t: 'kanban.pr.bundle', project: 'web', branch: 'feat/UYT-1415-login', rid: 'b' });
  const b = c.got.at(-1) as { t: string; prs: { repo: string; repoId?: string }[]; key: unknown };
  assert.equal(b.t, 'kanban.pr.bundle');
  assert.deepEqual(b.key, { branch: 'feat/UYT-1415-login' });
  assert.deepEqual(b.prs.map((p) => `${p.repo}:${p.repoId}`), ['o/web:web'], 'o/api#10 is merged');
  await parts.plugin.ws!['kanban.pr.bundle']!(c, { t: 'kanban.pr.bundle', project: 'web', branch: 'feat/UYT-1415-login', includeClosed: true, rid: 'b2' });
  assert.deepEqual((c.got.at(-1) as { prs: { repo: string }[] }).prs.map((p) => p.repo), ['o/api', 'o/web']);
  const api = await parts.api.bundle('web', { ticket: 'UYT-1415' });
  assert.equal(Array.isArray(api) && api.length, 1);
  const all = await parts.api.bundle('web', { ticket: 'UYT-1415' }, { includeClosed: true });
  assert.equal(Array.isArray(all) && all.length, 2);
});

test('🤝 a review panel of several PRs: kanban.pr.brief answers the meeting form’s preset (prompt, title, the floor’s own repository’s PR) and starts no meeting', async () => {
  const { ctx } = project();
  const started: MeetingRequest[] = [];
  const floor = {
    githubFor: (repo?: string) => ({ pulls: { items: (repo === 'o/api' ? LISTS[1] : LISTS[0]).pulls, fetchedAt: 1, loading: false } }),
    project: { agentProviders: ['claude'] },
    meetings: { start: (req: MeetingRequest) => void started.push(req) },
  } as unknown as Floor;
  ctx.floors.set('web', floor);
  ctx.engine = { ...ctx.engine, reviewPrs: async () => assert.fail('a brief is not the engine’s') } as typeof ctx.engine;
  const parts = createPullsParts(ctx, { gh: async () => Promise.reject(new Error('gh not needed')) });
  const t = ctx.repo.createTask({ project: 'web', title: 'Login', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't', ticket: 'UYT-1415' });
  const c = client();
  const commentsBefore = ctx.repo.listComments(t.id).comments.length;
  await parts.plugin.ws!['kanban.pr.brief']!(c, { t: 'kanban.pr.brief', project: 'web', prs: [{ repo: 'o/api', number: 3 }, { repo: 'o/web', number: 10 }], taskId: t.id, rid: 'p' });
  const got = c.got.at(-1) as { t: string; rid: string; prompt: string; title: string; pr: number };
  assert.equal(got.t, 'kanban.pr.brief');
  assert.equal(got.rid, 'p');
  assert.equal(got.pr, 10, "the floor's own repository's PR: its review is posted there");
  assert.equal(got.title, 'Review of o/api#3, o/web#10');
  assert.match(got.prompt, /- o\/api#3 “Refactor” \(branch office\/bolt-1a2b\) https:\/\/github\.com\/x\/y\/pull\/3/);
  assert.match(got.prompt, /- o\/web#10 “UYT-1415: login”/);
  assert.match(got.prompt, /#10 of o\/web\) is only where the combined review is posted: review every one of them/);
  assert.match(got.prompt, new RegExp(`kanban task #${t.id}'s: Login \\(UYT-1415\\)`));
  assert.deepEqual(started, [], 'no meeting is started');
  assert.equal(ctx.repo.listComments(t.id).comments.length, commentsBefore, 'no task comment');
  // Only other repositories' PRs: there's nowhere for upstream's panel to post, so no.
  await parts.plugin.ws!['kanban.pr.brief']!(c, { t: 'kanban.pr.brief', project: 'web', prs: [{ repo: 'o/api', number: 3 }, { repo: 'o/api', number: 10 }], rid: 'q' });
  assert.match((c.got.at(-1) as { message: string }).message, /posts its review on a pull request of the project's own repository \(o\/web\): pick one there too/);
  assert.match(String(await parts.api.brief!({ project: 'nope', prs: [{ repo: 'o/web', number: 10 }] })), /no project nope/);
  // The brief still checks the task it is opened from.
  assert.match(String(await parts.api.brief!({ project: 'web', prs: [{ repo: 'o/web', number: 10 }], taskId: 999 })), /There's no task #999 in this project/);
  ctx.repo.updateTask(t.id, { status: 'on_hold' });
  assert.match(String(await parts.api.brief!({ project: 'web', prs: [{ repo: 'o/web', number: 10 }], taskId: t.id })), new RegExp(`Task #${t.id} is on hold: resume it first`));
});

test('a review of the pull requests of a task on hold is not refused: it names no task', async () => {
  const { ctx } = project();
  const asked: Record<string, unknown>[] = [];
  ctx.engine = { ...ctx.engine, reviewPrs: async (req: Record<string, unknown>) => (asked.push(req), { taskId: 5 }) } as typeof ctx.engine;
  ctx.floors.set('web', { githubFor: () => ({ pulls: { items: LISTS[0].pulls, fetchedAt: 1, loading: false } }) } as unknown as Floor);
  const parts = createPullsParts(ctx, { gh: async () => Promise.reject(new Error('gh not needed')) });
  const t = ctx.repo.createTask({ project: 'web', title: 'Login', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  ctx.repo.updateTask(t.id, { status: 'on_hold' });
  const c = client();
  await parts.plugin.ws!['kanban.pr.review']!(c, { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'o/web', number: 10 }], taskId: t.id, rid: 'h' });
  assert.deepEqual(c.got.at(-1), { t: 'kanban.ok', rid: 'h', taskId: 5 });
  assert.equal(asked.length, 1);
});

test('the brief of PR_REVIEW_MAX pull requests with long titles fits the 20,000 characters a meeting keeps of a prompt', async () => {
  const { ctx } = project();
  const long = (n: number): GhPull => ({ number: n, title: `${'x'.repeat(250)} ${n}`, url: `https://github.com/o/web/pull/${n}`, state: 'OPEN', isDraft: false, headRefName: `feat/${'b'.repeat(200)}-${n}`, repo: 'o/web', createdAt: LATER } as GhPull);
  const numbers = Array.from({ length: PR_REVIEW_MAX }, (_, i) => 100 + i);
  const floor = { githubFor: () => ({ pulls: { items: numbers.map(long), fetchedAt: 1, loading: false } }), project: { agentProviders: ['claude'] } } as unknown as Floor;
  ctx.floors.set('web', floor);
  const parts = createPullsParts(ctx, { gh: async () => Promise.reject(new Error('gh not needed')) });
  const got = await parts.api.brief!({ project: 'web', prs: numbers.map((n) => ({ repo: 'o/web', number: n })) });
  assert.equal(typeof got, 'object');
  const brief = got as { prompt: string; title: string; pr: number };
  assert.ok(brief.prompt.length <= 20000, `the prompt is ${brief.prompt.length} characters`);
  assert.ok(brief.title.length <= 100);
});

test("a task's linked PRs take the board's states when its floor's PRs come back", async () => {
  const { ctx } = project();
  const changed: number[] = [];
  ctx.taskChanged = (id: number) => void changed.push(id);
  const mk = (title: string) => ctx.repo.createTask({ project: 'web', title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  const a = mk('A');
  const b = mk('B');
  ctx.repo.upsertPrLink(a.id, { repoId: 'web', number: 10, url: 'https://github.com/o/web/pull/10', state: 'OPEN' });
  ctx.repo.upsertPrLink(a.id, { repoId: 'api', repo: 'o/api', number: 10, url: 'https://github.com/o/api/pull/10', state: 'OPEN' });
  ctx.repo.upsertPrLink(b.id, { repoId: 'api', repo: 'o/api', number: 3, url: 'https://github.com/o/api/pull/3', state: 'DRAFT' });
  assert.deepEqual(ctx.repo.prLinksOfProject('web').map((l) => `${l.taskId}:${l.repoId}#${l.number}:${l.state}`), [`${a.id}:api#10:OPEN`, `${a.id}:web#10:OPEN`, `${b.id}:api#3:DRAFT`]);
  assert.deepEqual(ctx.repo.prLinksOfProject('nope'), []);
  assert.equal(ctx.repo.setPrLinkState(b.id, 'api', 3, 'DRAFT'), false, 'the same state is no change');
  const plugin = createPullsParts(ctx, { gh: noGh }).plugin;
  plugin.start!();
  try {
    // As Floor.pullsState has them: the floor's own marked with its repository, the others with theirs.
    const items = [
      { number: 10, title: 'Web', url: 'https://github.com/o/web/pull/10', state: 'MERGED', isDraft: false, repo: 'o/web' },
      { number: 10, title: 'Api', url: 'https://github.com/o/api/pull/10', state: 'OPEN', isDraft: false, repo: 'O/Api' },
      { number: 3, title: 'Api', url: 'https://github.com/o/api/pull/3', state: 'OPEN', isDraft: false, repo: 'o/api' },
    ] as GhPull[];
    floorPulled({ id: 'web', pullsState: () => ({ items, fetchedAt: 1, loading: false }) });
    await new Promise((r) => setImmediate(r));
  } finally {
    plugin.stop!();
  }
  // Sorted: links come in the order they were made, and both may or may not share a millisecond.
  assert.deepEqual(ctx.repo.listPrLinks(a.id).map((l) => `${l.repoId}#${l.number}:${l.state}`).sort(), ['api#10:OPEN', 'web#10:MERGED'], 'matched by repository and number: o/web#10 merged, o/api#10 is still open');
  assert.deepEqual(ctx.repo.listPrLinks(b.id).map((l) => l.state), ['OPEN'], 'a draft made ready');
  assert.deepEqual(changed.sort(), [a.id, b.id].sort());
  // Without a repository on the link or the list: the URL still matches; and nothing is heard after stop.
  const parts = createPullsParts(ctx, { gh: noGh });
  assert.deepEqual(await parts.syncPrStates('web', [{ number: 3, url: 'https://github.com/o/api/pull/3', state: 'CLOSED', isDraft: false }]), [b.id]);
  changed.length = 0;
  floorPulled({ id: 'web', pullsState: () => ({ items: [{ number: 3, url: 'https://github.com/o/api/pull/3', state: 'OPEN', isDraft: false, repo: 'o/api' } as GhPull], fetchedAt: 1, loading: false }) });
  assert.deepEqual(changed, [], 'the plugin stopped listening');
});

test("a PR from a task's branch is linked to it when the floor's PRs come back: any repository, not closed, not shared, not taken", async () => {
  const { ctx } = project();
  const changed: number[] = [];
  ctx.taskChanged = (id: number) => void changed.push(id);
  const mk = (title: string, branch?: string) => {
    const t = ctx.repo.createTask({ project: 'web', title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
    if (branch) ctx.repo.updateTask(t.id, { branch });
    return t;
  };
  const a = mk('A', 'kanban/a');
  ctx.repo.setRepoBranch(a.id, 'api', 'kanban/a');
  const s1 = mk('S1', 'kanban/shared');
  const s2 = mk('S2', 'kanban/shared');
  const other = mk('Other', 'kanban/other');
  ctx.repo.upsertPrLink(other.id, { repoId: 'web', repo: 'o/web', number: 20, url: 'https://github.com/o/web/pull/20', state: 'OPEN' });
  const gone = mk('Gone', 'kanban/gone');
  ctx.repo.updateTask(gone.id, { status: 'archived' });
  const pull = (n: number, branch: string, repo: string, state = 'OPEN') => ({ number: n, title: `PR ${n}`, url: `https://github.com/${repo}/pull/${n}`, state, isDraft: false, headRefName: branch, repo, createdAt: LATER }) as GhPull;
  const parts = createPullsParts(ctx, { gh: notFork });
  const got = await parts.syncPrStates('web', [
    pull(10, 'kanban/a', 'o/web'),
    pull(4, 'kanban/a', 'O/Api'),
    pull(11, 'kanban/x', 'o/web'),
    pull(12, 'kanban/a', 'o/web', 'CLOSED'),
    pull(13, 'kanban/shared', 'o/web'),
    pull(20, 'kanban/a', 'o/web'),
    pull(14, 'kanban/gone', 'o/web'),
  ]);
  assert.deepEqual(got, [a.id]);
  assert.deepEqual(changed, [a.id]);
  assert.deepEqual(ctx.repo.listPrLinks(a.id).map((l) => `${l.repoId}#${l.number}:${l.state}:${l.branch}`).sort(), ['api#4:OPEN:kanban/a', 'web#10:OPEN:kanban/a']);
  assert.equal(ctx.repo.listPrLinks(s1.id).length + ctx.repo.listPrLinks(s2.id).length, 0, 'a branch two tasks share is nobody’s');
  assert.deepEqual(ctx.repo.listPrLinks(other.id).map((l) => l.number), [20], 'a PR another task has stays with it');
  assert.equal(ctx.repo.listPrLinks(gone.id).length, 0, 'an archived task is left alone');
  assert.deepEqual(await parts.syncPrStates('web', [pull(10, 'kanban/a', 'o/web')]), [], 'nothing new, nothing changed');
});

test('branch linking: a done task does not own its branch, integration branches link to nothing', async () => {
  const { ctx } = project();
  const mk = (title: string, branch: string, status?: 'done') => {
    const t = ctx.repo.createTask({ project: 'web', title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
    ctx.repo.updateTask(t.id, { branch, ...(status ? { status } : {}) });
    return t;
  };
  const old = mk('Old', 'kanban/re', 'done');
  const fresh = mk('Fresh', 'kanban/re');
  const dev = mk('Dev', 'kanban/dev-task');
  ctx.repo.setRepoBranch(dev.id, 'api', 'develop');
  const pull = (n: number, head: string, base: string, repo: string) => ({ number: n, title: `PR ${n}`, url: `https://github.com/${repo}/pull/${n}`, state: 'OPEN', isDraft: false, headRefName: head, baseRefName: base, repo, createdAt: LATER }) as GhPull;
  const parts = createPullsParts(ctx, { gh: notFork });
  await parts.syncPrStates('web', [pull(1, 'kanban/re', 'main', 'o/web'), pull(2, 'develop', 'main', 'o/api'), pull(3, 'kanban/dev-task', 'develop', 'o/api'), pull(4, 'main', 'main', 'o/web')]);
  assert.deepEqual(ctx.repo.listPrLinks(fresh.id).map((l) => l.number), [1], 'the done task with the same branch name does not block it');
  assert.equal(ctx.repo.listPrLinks(old.id).length, 0, 'and gets nothing');
  assert.equal(ctx.repo.listPrLinks(dev.id).length, 0, 'develop→main is a release, not the task’s; main is nobody’s');
});

test('branch linking: stacked PRs each link to their own task', async () => {
  const { ctx } = project();
  const mk = (title: string, branch: string) => {
    const t = ctx.repo.createTask({ project: 'web', title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
    ctx.repo.updateTask(t.id, { branch });
    return t;
  };
  const a = mk('A', 'office/a');
  const b = mk('B', 'office/b');
  const pull = (n: number, head: string, base: string) => ({ number: n, title: `PR ${n}`, url: `https://github.com/o/web/pull/${n}`, state: 'OPEN', isDraft: false, headRefName: head, baseRefName: base, repo: 'o/web', createdAt: LATER }) as GhPull;
  await createPullsParts(ctx, { gh: notFork }).syncPrStates('web', [pull(1, 'office/a', 'main'), pull(2, 'office/b', 'office/a')]);
  assert.deepEqual(ctx.repo.listPrLinks(a.id).map((l) => l.number), [1], 'A is the base of B, and still A’s');
  assert.deepEqual(ctx.repo.listPrLinks(b.id).map((l) => l.number), [2]);
});

test('branch linking: a PR linked without its repository is still that task’s', async () => {
  const { ctx } = project();
  const mk = (title: string, branch: string) => {
    const t = ctx.repo.createTask({ project: 'web', title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
    ctx.repo.updateTask(t.id, { branch });
    return t;
  };
  const a = mk('A', 'office/a');
  const b = mk('B', 'office/b');
  // A's links have no repository: #7 resolves through its repoId, #8's repoId is no repository of the project any more.
  ctx.repo.upsertPrLink(a.id, { repoId: 'web', number: 7, url: 'https://github.com/o/web/pull/7', state: 'OPEN' });
  ctx.repo.upsertPrLink(a.id, { repoId: 'gone', number: 8, url: 'https://github.com/o/web/pull/8', state: 'OPEN' });
  const pull = (n: number, head: string, url = `https://github.com/o/web/pull/${n}`) => ({ number: n, title: `PR ${n}`, url, state: 'OPEN', isDraft: false, headRefName: head, baseRefName: 'main', repo: 'o/web', createdAt: LATER }) as GhPull;
  // #7 matched by repoId and number, #8 by its URL alone.
  await createPullsParts(ctx, { gh: notFork }).syncPrStates('web', [pull(7, 'office/b'), pull(8, 'office/b')]);
  assert.deepEqual(ctx.repo.listPrLinks(b.id), [], 'not linked to B as well');
  assert.deepEqual(ctx.repo.listPrLinks(a.id).map((l) => l.number).sort(), [7, 8]);
});

test('branch linking: a fork’s PR with the task’s branch name is not linked, and gh is asked about it once', async () => {
  const { ctx } = project();
  const a = ctx.repo.createTask({ project: 'web', title: 'A', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  ctx.repo.updateTask(a.id, { branch: 'office/a' });
  const asked: string[] = [];
  const parts = createPullsParts(ctx, { gh: async (args) => (asked.push(args.slice(0, 3).join(' ')), args[0] === 'repo' ? 'main' : `{"isCrossRepository":${args[2] === '5'}}`) });
  const pull = (n: number) => ({ number: n, title: `PR ${n}`, url: `https://github.com/o/web/pull/${n}`, state: 'OPEN', isDraft: false, headRefName: 'office/a', repo: 'o/web', createdAt: LATER }) as GhPull;
  assert.deepEqual(await parts.syncPrStates('web', [pull(5)]), []);
  assert.deepEqual(await parts.syncPrStates('web', [pull(5)]), []);
  assert.deepEqual(asked.filter((x) => x.startsWith('pr view')), ['pr view 5'], 'a fork stays a fork: asked once');
  assert.deepEqual(await parts.syncPrStates('web', [pull(6)]), [a.id]);
});

test('branch linking: a PR another project’s task has, linked by repoId only, is not taken', async () => {
  const { ctx } = project();
  const mk = (project: string, title: string) => ctx.repo.createTask({ project, title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  const mine = mk('web', 'Mine');
  ctx.repo.updateTask(mine.id, { branch: 'office/a' });
  const theirs = mk('web2', 'Theirs');
  // Another project over the same repository: its link has only a repoId, which its own repositories resolve to o/web.
  const repos = ctx.repos;
  ctx.repos = (id: string) => (id === 'web2' ? [{ id: 'w2', name: 'w2', kind: 'git', dir: '/x', remote: 'o/web', primary: true }] : repos(id));
  ctx.repo.upsertPrLink(theirs.id, { repoId: 'w2', number: 7, url: 'https://github.com/o/web/pull/7?x', state: 'OPEN' });
  await createPullsParts(ctx, { gh: notFork }).syncPrStates('web', [{ number: 7, title: 'PR', url: 'https://github.com/o/web/pull/7', state: 'OPEN', isDraft: false, headRefName: 'office/a', repo: 'o/web', createdAt: LATER } as GhPull]);
  assert.deepEqual(ctx.repo.listPrLinks(mine.id), [], 'the other project’s task has #7');
});

test('branchPrs: by repository and branch, the primary repository falls back to the task’s own branch, open PRs created after the task', () => {
  const repos = [{ id: 'web', kind: 'git' as const, remote: 'o/web', primary: true }, { id: 'api', kind: 'git' as const, remote: 'o/api', primary: false }];
  const p = (number: number, headRefName: string | undefined, repo?: string, state = 'OPEN', createdAt = LATER) => ({ number, url: `u${number}`, state, isDraft: false, headRefName, createdAt, ...(repo ? { repo } : {}) });
  const tasks = [{ id: 1, project: 'web', createdAt: Date.now(), branch: 'b1', branches: { api: 'b1-api' } }];
  const got = branchPrs('web', () => tasks, [p(1, 'b1'), p(2, 'b1', 'o/api'), p(3, 'b1-api', 'O/API'), p(4, undefined), p(5, 'b1', 'o/web', 'MERGED'), p(6, 'b1', 'o/lib'), p(7, 'b1', 'o/web', 'OPEN', '2001-01-01T00:00:00Z'), p(8, 'b1', 'o/web', 'OPEN', 'soon')], () => repos, 'o/web', () => false);
  assert.deepEqual(got.map((g) => `${g.taskId}:${g.repoId}#${g.pull.number}`), ['1:web#1', '1:api#3'], 'merged, older than the task or undated: no');
  assert.deepEqual(branchPrs('web', () => tasks, [p(1, 'b1')], () => repos, 'o/web', () => true), []);
  assert.deepEqual(branchPrs('other', () => tasks, [p(1, 'b1')], () => repos, 'o/web', () => false), [], 'a task of another project');
  assert.deepEqual(branchPrs('web', () => assert.fail('no head to look up'), [p(1, 'main'), p(2, undefined)], () => repos, 'o/web', () => false), [], 'the tasks are not even read');
});

test('branch linking: a PR needs gh to say it is no fork’s, and the head is not the default branch; each link is an event', async () => {
  const { ctx } = project();
  const mk = (title: string, branch: string) => {
    const t = ctx.repo.createTask({ project: 'web', title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
    ctx.repo.updateTask(t.id, { branch });
    return t;
  };
  const a = mk('A', 'office/a');
  const b = mk('B', 'trunky');
  const asked: string[] = [];
  let now = 1_000_000;
  let fail = true;
  const parts = createPullsParts(ctx, {
    now: () => now,
    gh: async (args) => {
      asked.push(args.slice(0, 3).join(' '));
      if (fail) throw new Error('gh failed');
      return args[0] === 'repo' ? 'trunky\n' : '{"isCrossRepository":false}';
    },
  });
  const pull = (n: number, head: string) => ({ number: n, title: `PR ${n}`, url: `https://github.com/o/web/pull/${n}`, state: 'OPEN', isDraft: false, headRefName: head, repo: 'o/web', createdAt: LATER }) as GhPull;
  assert.deepEqual(await parts.syncPrStates('web', [pull(1, 'office/a')]), [], 'gh failed: no link');
  const before = asked.length;
  await parts.syncPrStates('web', [pull(1, 'office/a')]);
  assert.equal(asked.length, before, 'not asked again within five minutes');
  now += 5 * 60_000;
  fail = false;
  assert.deepEqual(await parts.syncPrStates('web', [pull(1, 'office/a'), pull(2, 'trunky')]), [a.id], 'the default branch (trunky here) is nobody’s');
  assert.equal(ctx.repo.listPrLinks(b.id).length, 0);
  assert.deepEqual(ctx.repo.listEvents(a.id).filter((e) => e.kind === 'pr.linked').map((e) => e.data), [{ repo: 'o/web', number: 1, by: 'branch' }]);
});

test('branch linking: one in-flight gh question per PR, and nothing is written once the plugin stopped', async () => {
  const { ctx } = project();
  const t = ctx.repo.createTask({ project: 'web', title: 'A', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  ctx.repo.updateTask(t.id, { branch: 'office/a' });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const parts = createPullsParts(ctx, { gh: async (args) => (calls++, await gate, args[0] === 'repo' ? 'main' : '{"isCrossRepository":false}') });
  const pull = { number: 1, title: 'PR', url: 'https://github.com/o/web/pull/1', state: 'OPEN', isDraft: false, headRefName: 'office/a', repo: 'o/web', createdAt: LATER } as GhPull;
  parts.plugin.start!();
  const one = parts.syncPrStates('web', [pull]);
  const two = parts.syncPrStates('web', [pull]);
  parts.plugin.stop!();
  release();
  await Promise.all([one, two]);
  assert.equal(calls, 2, 'fork and default branch, once each');
  assert.deepEqual(ctx.repo.listPrLinks(t.id), [], 'stopped meanwhile: nothing written');
});

test('branch linking: two projects with an active task on the same repository and branch own it jointly, so nobody', async () => {
  const { ctx } = project();
  const repos = ctx.repos;
  ctx.repos = (id: string) => (id === 'web2' ? [{ id: 'w2', name: 'w2', kind: 'git', dir: '/x', remote: 'o/web', primary: true }] : repos(id));
  const mk = (project: string) => {
    const t = ctx.repo.createTask({ project, title: project, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
    ctx.repo.updateTask(t.id, { branch: 'office/same' });
    return t;
  };
  const a = mk('web');
  const b = mk('web2');
  const pull = { number: 1, title: 'PR', url: 'https://github.com/o/web/pull/1', state: 'OPEN', isDraft: false, headRefName: 'office/same', repo: 'o/web', createdAt: LATER } as GhPull;
  await createPullsParts(ctx, { gh: notFork }).syncPrStates('web', [pull]);
  assert.deepEqual([ctx.repo.listPrLinks(a.id), ctx.repo.listPrLinks(b.id)], [[], []]);
});

test('kanban.pr.review takes post and uiTest, kanban.pr.bundle takes includeClosed: true or false, nothing else', () => {
  const prs = [{ repo: 'o/web', number: 10 }];
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.pr.review', project: 'web', prs, post: true, uiTest: true }), { t: 'kanban.pr.review', project: 'web', prs, post: true, uiTest: true });
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.pr.review', project: 'web', prs, post: false, uiTest: false }), { t: 'kanban.pr.review', project: 'web', prs });
  assert.match(String(parseKanbanClientMsg({ t: 'kanban.pr.review', project: 'web', prs, post: 'yes' })), /post must be true or false/);
  assert.match(String(parseKanbanClientMsg({ t: 'kanban.pr.review', project: 'web', prs, uiTest: 1 })), /uiTest must be true or false/);
  assert.equal((parseKanbanClientMsg({ t: 'kanban.pr.review', project: 'web', prs, panel: true }) as { panel?: boolean }).panel, undefined, 'panel is no longer known');
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.pr.brief', project: 'web', prs, taskId: 4 }), { t: 'kanban.pr.brief', project: 'web', prs, taskId: 4 });
  assert.match(String(parseKanbanClientMsg({ t: 'kanban.pr.brief', project: 'web', prs: [] })), /at least one/);
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.pr.bundle', project: 'web', branch: 'b', includeClosed: true }), { t: 'kanban.pr.bundle', project: 'web', branch: 'b', includeClosed: true });
  assert.match(String(parseKanbanClientMsg({ t: 'kanban.pr.bundle', project: 'web', branch: 'b', includeClosed: 1 })), /includeClosed must be true or false/);
});

test('branchPrs: a PR the board says is from a fork is never linked by its branch name', () => {
  const repos = [{ id: 'web', kind: 'git' as const, remote: 'o/web', primary: true }];
  const tasks = [{ id: 1, project: 'web', createdAt: Date.now(), branch: 'b1', branches: {} }];
  const p = (number: number, isCrossRepository?: boolean) => ({ number, url: `u${number}`, state: 'OPEN', isDraft: false, headRefName: 'b1', createdAt: LATER, repo: 'o/web', ...(isCrossRepository === undefined ? {} : { isCrossRepository }) });
  const got = branchPrs('web', () => tasks, [p(1, true), p(2, false), p(3)], () => repos, 'o/web', () => false);
  assert.deepEqual(got.map((g) => g.pull.number), [2, 3], 'the fork is out; one the board has no word on is left to gh');
});

// --- Find PRs ---------------------------------------------------------------------------------------

const fpull = (number: number, head: string, title = `PR ${number}`, state = 'OPEN', extra: Record<string, unknown> = {}) => ({ ...pr(number, head, title, state), url: `https://github.com/o/web/pull/${number}`, createdAt: '2020-01-01T00:00:00Z', ...extra });
const FTASK = { id: 7, branch: 'kanban/a', ticket: 'UYT-1', branches: { api: 'kanban/a-api' } };
const flist = (repo: string, repoId: string, pulls: ReturnType<typeof fpull>[], primary = false) => ({ repo, repoId, primary, pulls });

test('findTaskPrs: the task’s branch per repository in any state, the ticket only as a candidate, nothing taken over', () => {
  const lists = [
    flist('o/web', 'web', [
      fpull(1, 'kanban/a'),
      fpull(2, 'kanban/a', 'Done long ago', 'MERGED'),
      fpull(3, 'other', 'UYT-1 follow-up', 'MERGED'),
      fpull(4, 'kanban/a-api', 'wrong repository for this branch'),
      fpull(5, 'kanban/a', 'theirs'),
      fpull(6, 'kanban/a', 'from a fork', 'OPEN', { isCrossRepository: true }),
      fpull(7, 'feat/UYT-1-x', 'by branch name'),
      fpull(8, 'kanban/a', 'mine already'),
      fpull(9, 'other', 'UYT-12 is another ticket'),
    ], true),
    flist('o/api', 'api', [fpull(1, 'kanban/a-api', 'api side', 'CLOSED'), fpull(2, 'kanban/a', 'primary branch, but not this repository’s')]),
  ];
  const owners = (n: number, repo: string) => (repo === 'o/web' && n === 5 ? [3] : repo === 'o/web' && n === 8 ? [7] : []);
  const got = findTaskPrs(lists, FTASK, (p) => owners(p.number, p.repo));
  assert.deepEqual(got.byBranch.map((b) => `${b.repo}#${b.pull.number}`), ['o/web#1', 'o/web#2', 'o/api#1']);
  assert.deepEqual(got.byTicket.map((b) => `${b.repo}#${b.pull.number}`), ['o/web#3', 'o/web#7']);
  assert.deepEqual(got.skipped, [
    { repo: 'o/web', number: 5, reason: 'already linked to task #3' },
    { repo: 'o/web', number: 6, reason: 'it comes from a fork' },
  ]);
  const main = findTaskPrs([flist('o/web', 'web', [fpull(1, 'main')], true)], { ...FTASK, branch: 'main' }, () => []);
  assert.deepEqual([main.byBranch.length, main.skipped.map((x) => x.reason)], [0, ['its branch main is an integration branch']]);
  assert.deepEqual(findTaskPrs(lists, { ...FTASK, ticket: undefined as never }, () => []).byTicket, [], 'no ticket: no candidates');
});

/** A project with two repositories and a gh that lists the given pulls per repository (`--head` filters). */
function findSetup(listed: Record<string, ReturnType<typeof fpull>[] | Error>, opts: { fork?: boolean; base?: string; fail?: 'head' | 'plain' } = {}) {
  const { ctx } = project();
  const calls: string[][] = [];
  const timeouts: (number | undefined)[] = [];
  const parts = createPullsParts(ctx, {
    gh: async (args, _cwd, timeout) => {
      calls.push(args);
      timeouts.push(timeout);
      if (args[0] === 'repo') return `${opts.base ?? 'main'}\n`;
      if (args[1] === 'view') {
        const found = (listed[args[4]] instanceof Error ? [] : (listed[args[4]] ?? [])).find((p) => String(p.number) === args[2]);
        if (!found) throw new Error('GraphQL: Could not resolve to a PullRequest with the number of 404.');
        return JSON.stringify({ isCrossRepository: opts.fork ?? false, ...found });
      }
      const l = listed[args[3]];
      if (l instanceof Error) throw l;
      const head = args.indexOf('--head');
      if (opts.fail && (opts.fail === 'head') === (head >= 0)) throw new Error('boom');
      return JSON.stringify((l ?? []).filter((p) => head < 0 || p.headRefName === args[head + 1]));
    },
  });
  const mk = (title: string, ticket?: string, branch?: string) => {
    const t = ctx.repo.createTask({ project: 'web', title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't', ...(ticket ? { ticket } : {}) });
    if (branch) ctx.repo.updateTask(t.id, { branch });
    return t;
  };
  const changed: number[] = [];
  ctx.taskChanged = (id: number) => void changed.push(id);
  return { ctx, calls, timeouts, parts, mk, changed, ws: parts.plugin.ws! };
}
const lastOf = <T extends KanbanServerMsg['t']>(c: { got: KanbanServerMsg[] }, t: T) => c.got.at(-1) as Extract<KanbanServerMsg, { t: T }>;

test('kanban.pr.find links the task’s branch PRs (even merged, even for a done task) and refreshes states', async () => {
  const { ctx, calls, timeouts, mk, changed, ws } = findSetup({
    'o/web': [fpull(1, 'kanban/a'), fpull(2, 'kanban/a', 'Merged one', 'MERGED', { createdAt: LATER }), fpull(30, 'kanban/old', 'Old state', 'MERGED')],
    'o/api': [fpull(4, 'kanban/a-api', 'api', 'CLOSED', { createdAt: LATER })],
  });
  const t = mk('A', undefined, 'kanban/a');
  ctx.repo.setRepoBranch(t.id, 'api', 'kanban/a-api');
  ctx.repo.upsertPrLink(t.id, { repoId: 'web', repo: 'o/web', number: 30, url: 'https://github.com/o/web/pull/30', state: 'OPEN', branch: 'kanban/old' });
  ctx.repo.updateTask(t.id, { status: 'done' });
  const c = client();
  await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: t.id, rid: 'f' });
  const got = lastOf(c, 'kanban.prFound');
  assert.deepEqual(got, { t: 'kanban.prFound', rid: 'f', taskId: t.id, linked: [{ repo: 'o/web', number: 1 }, { repo: 'o/web', number: 2 }, { repo: 'o/api', number: 4 }], candidates: [], skipped: [], notes: [] });
  assert.deepEqual(ctx.repo.listPrLinks(t.id).map((l) => `${l.repoId}#${l.number}:${l.state}`).sort(), ['api#4:CLOSED', 'web#1:OPEN', 'web#2:MERGED', 'web#30:MERGED']);
  const ev = ctx.repo.listEvents(t.id).filter((e) => e.kind === 'pr.linked');
  assert.equal(ev.length, 3);
  assert.deepEqual(ev.map((e) => (e.data as any).by), ['find', 'find', 'find']);
  assert.equal((ev[0].data as any).who, 'Tester');
  assert.deepEqual(changed, [t.id]);
  assert.ok(calls.some((a) => a[1] === 'list' && a.includes('--head') && a.includes('kanban/a-api')), 'a targeted list for the branch of each repository');
  assert.ok(timeouts.length && timeouts.every((t) => typeof t === 'number' && t <= 10_000), 'every gh call is bounded');
  assert.ok(calls.filter((a) => a[1] === 'list').every((a) => a.includes('--state') && a[a.indexOf('--state') + 1] === 'all'));
  changed.length = 0;
  await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: t.id });
  assert.deepEqual(lastOf(c, 'kanban.prFound').linked, [], 'a second search finds nothing new');
  assert.deepEqual(changed, [], 'and changes nothing');
});

test('kanban.pr.find: an old closed PR of a reused branch is only offered; an open old one and a newer closed one are linked', async () => {
  const old = Array.from({ length: 30 }, (_, i) => fpull(100 + i, 'staging', `Release ${i}`, i % 2 ? 'MERGED' : 'CLOSED'));
  const { ctx, mk, ws } = findSetup({ 'o/web': [...old, fpull(1, 'staging', 'Open but old'), fpull(2, 'staging', 'Merged after', 'MERGED', { createdAt: LATER }), fpull(3, 'staging', 'No date', 'MERGED', { createdAt: undefined })], 'o/api': [] });
  const t = mk('A', undefined, 'staging');
  const c = client();
  await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: t.id });
  const got = lastOf(c, 'kanban.prFound');
  assert.deepEqual(got.linked, [{ repo: 'o/web', number: 1 }, { repo: 'o/web', number: 2 }]);
  assert.deepEqual(got.candidates.map((x) => x.number).sort((a, b) => a - b), [3, ...old.map((p) => p.number)]);
  assert.deepEqual(ctx.repo.listPrLinks(t.id).map((l) => l.number).sort(), [1, 2]);
});

test('kanban.pr.find uses the list’s own fork flag instead of asking again, and bounds the questions it does ask', async () => {
  const a = findSetup({ 'o/web': [fpull(1, 'kanban/a', 'p', 'OPEN', { isCrossRepository: false })], 'o/api': [] });
  const ta = a.mk('A', undefined, 'kanban/a');
  await a.ws['kanban.pr.find']!(client(), { t: 'kanban.pr.find', project: 'web', taskId: ta.id });
  assert.equal(a.calls.filter((x) => x[0] === 'pr' && x[1] === 'view').length, 0, 'no per-PR fork question');
  assert.equal(a.ctx.repo.listPrLinks(ta.id).length, 1);
  const b = findSetup({ 'o/web': [fpull(1, 'kanban/a')], 'o/api': [] });
  const tb = b.mk('A', undefined, 'kanban/a');
  await b.ws['kanban.pr.find']!(client(), { t: 'kanban.pr.find', project: 'web', taskId: tb.id });
  const asked = b.calls.map((x, i) => [x, b.timeouts[i]] as const).filter(([x]) => x[0] === 'repo' || x[1] === 'view');
  assert.equal(asked.length, 2, 'the fork flag was missing, so it was asked, and the default branch');
  assert.ok(asked.every(([, t]) => typeof t === 'number' && t <= 10_000));
});

test('kanban.pr.link: checks in parallel, tells "not found" from "couldn’t be read", all or nothing', async () => {
  const s = findSetup({ 'o/web': [fpull(5, 'x'), fpull(6, 'y')], 'o/api': [] });
  const a = s.mk('A');
  const ws = s.ws;
  const c = client();
  await ws['kanban.pr.link']!(c, { t: 'kanban.pr.link', project: 'web', taskId: a.id, prs: [{ repo: 'o/web', number: 5 }, { repo: 'o/web', number: 404 }] });
  assert.match(lastOf(c, 'kanban.error').message, /has no pull request #404/);
  assert.equal(s.ctx.repo.listPrLinks(a.id).length, 0);
  assert.ok(s.timeouts.length === 2 && s.timeouts.every((t) => typeof t === 'number' && t <= 10_000), 'both read, each bounded');
  // gh failing for another reason is not "no such PR".
  const f = createPullsParts(s.ctx, { gh: async () => Promise.reject(new Error('Command failed\nHTTP 502: Bad Gateway')) });
  await f.plugin.ws!['kanban.pr.link']!(c, { t: 'kanban.pr.link', project: 'web', taskId: a.id, prs: [{ repo: 'o/web', number: 5 }] });
  assert.match(lastOf(c, 'kanban.error').message, /o\/web#5 couldn't be read \(HTTP 502: Bad Gateway\)/);
  // Two reads in flight at once.
  let live = 0;
  let peak = 0;
  const p = createPullsParts(s.ctx, { gh: async (args) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 10)); live--; return JSON.stringify(fpull(Number(args[2]), 'x')); } });
  await p.plugin.ws!['kanban.pr.link']!(c, { t: 'kanban.pr.link', project: 'web', taskId: a.id, prs: [{ repo: 'o/web', number: 5 }, { repo: 'o/web', number: 6 }, { repo: 'o/web', number: 5 }] });
  assert.equal(peak, 3);
  assert.deepEqual(s.ctx.repo.listPrLinks(a.id).map((l) => l.number), [5, 6], 'a PR named twice is linked once');
});

test('kanban.pr.link: two concurrent requests sharing a PR cannot both link it, and the loser writes nothing', async () => {
  const { ctx } = project();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const parts = createPullsParts(ctx, {
    gh: async (args) => {
      if (args[1] === 'view' && args[2] === '6') await gate;
      return JSON.stringify(fpull(Number(args[2]), 'x'));
    },
  });
  const mk = (title: string) => ctx.repo.createTask({ project: 'web', title, tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  const a = mk('A');
  const b = mk('B');
  const ca = client();
  const cb = client();
  const ws = parts.plugin.ws!;
  // A checks #5 (free) and waits for the slow #6; B takes #5 meanwhile.
  const ra = ws['kanban.pr.link']!(ca, { t: 'kanban.pr.link', project: 'web', taskId: a.id, prs: [{ repo: 'o/web', number: 5 }, { repo: 'o/web', number: 6 }] });
  await ws['kanban.pr.link']!(cb, { t: 'kanban.pr.link', project: 'web', taskId: b.id, prs: [{ repo: 'o/web', number: 5 }] });
  release();
  await ra;
  assert.equal(cb.got.at(-1)?.t, 'kanban.ok');
  assert.match(String((ca.got.at(-1) as { message?: string }).message), new RegExp(`o/web#5 is linked to task #${b.id} already`));
  assert.deepEqual(ctx.repo.listPrLinks(b.id).map((l) => l.number), [5]);
  assert.deepEqual(ctx.repo.listPrLinks(a.id), [], 'the loser wrote nothing, not even #6');
});

test('an unlinked PR is not linked again by the branch sync; Find or Link selected brings it back', async () => {
  const { ctx, mk, parts, ws } = findSetup({ 'o/web': [fpull(10, 'office/a', 'mine', 'OPEN', { createdAt: LATER })], 'o/api': [] });
  const t = mk('A', undefined, 'office/a');
  const board = [{ ...fpull(10, 'office/a', 'mine', 'OPEN', { createdAt: LATER }), repo: 'o/web' }] as unknown as GhPull[];
  const c = client();
  const unlink = () => ws['kanban.pr.unlink']!(c, { t: 'kanban.pr.unlink', project: 'web', taskId: t.id, repo: 'o/web', number: 10 });
  assert.deepEqual(await parts.syncPrStates('web', board), [t.id]);
  await unlink();
  assert.deepEqual(await parts.syncPrStates('web', board), [], 'the sync leaves it unlinked');
  assert.equal(ctx.repo.listPrLinks(t.id).length, 0);
  await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: t.id });
  assert.deepEqual(lastOf(c, 'kanban.prFound').linked, [{ repo: 'o/web', number: 10 }]);
  await unlink();
  assert.deepEqual(await parts.syncPrStates('web', board), [], 'unlinked again: still not relinked');
  await ws['kanban.pr.link']!(c, { t: 'kanban.pr.link', project: 'web', taskId: t.id, prs: [{ repo: 'o/web', number: 10 }] });
  assert.equal(ctx.repo.listPrLinks(t.id).length, 1);
  await unlink();
  assert.deepEqual(await parts.syncPrStates('web', board), []);
  assert.equal(ctx.repo.listPrLinks(t.id).length, 0);
});

test('findTaskPrs: a branch another task is on too goes to sharedBranch, not byBranch; sharedBranch ignores the task itself', () => {
  const t = (id: number, branch: string) => ({ id, project: 'web', createdAt: 0, branch, branches: {} });
  const repos = () => [{ id: 'web', kind: 'git' as const, remote: 'o/web', primary: true }];
  const owners = branchOwners([t(1, 'kanban/a'), t(2, 'kanban/a'), t(3, 'kanban/c')], repos);
  assert.deepEqual([sharedBranch(owners, 1, 'O/Web', 'kanban/a'), sharedBranch(owners, 3, 'o/web', 'kanban/c'), sharedBranch(owners, 3, 'o/web', 'kanban/a')], [true, false, true]);
  const got = findTaskPrs([flist('o/web', 'web', [fpull(1, 'kanban/a'), fpull(2, 'kanban/a2')], true)], { id: 7, branch: 'kanban/a', ticket: undefined, branches: {} }, () => [], (repo, branch) => branch === 'kanban/a' && repo === 'o/web');
  assert.deepEqual([got.byBranch.length, got.sharedBranch.map((b) => b.pull.number)], [0, [1]]);
});

test('kanban.pr.find: a branch two tasks share is only offered; a task alone on its branch gets its open PR linked', async () => {
  const { ctx, mk, ws } = findSetup({ 'o/web': [fpull(1, 'kanban/shared'), fpull(2, 'kanban/solo')], 'o/api': [] });
  const a = mk('A', undefined, 'kanban/shared');
  const b = mk('B', undefined, 'kanban/shared');
  const solo = mk('C', undefined, 'kanban/solo');
  const c = client();
  for (const t of [a, b]) {
    await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: t.id });
    const got = lastOf(c, 'kanban.prFound');
    assert.deepEqual(got.linked, []);
    assert.deepEqual(got.candidates.map((x) => x.number), [1]);
    assert.equal(ctx.repo.listPrLinks(t.id).length, 0);
  }
  await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: solo.id });
  assert.deepEqual(lastOf(c, 'kanban.prFound').linked, [{ repo: 'o/web', number: 2 }]);
});

test('kanban.pr.unlink by repoId takes off an old link stored without repo, and the sync does not relink it', async () => {
  const { ctx, mk, parts, ws } = findSetup({ 'o/web': [], 'o/api': [] });
  const t = mk('A', undefined, 'office/a');
  const p = fpull(10, 'office/a', 'mine', 'OPEN', { createdAt: LATER });
  ctx.repo.upsertPrLink(t.id, { repoId: 'web', number: 10, url: p.url, state: 'OPEN' });
  const c = client();
  await ws['kanban.pr.unlink']!(c, { t: 'kanban.pr.unlink', project: 'web', taskId: t.id, repoId: 'web', number: 10 });
  assert.equal(lastOf(c, 'kanban.ok').t, 'kanban.ok');
  assert.equal(ctx.repo.listPrLinks(t.id).length, 0);
  assert.deepEqual(ctx.repo.listEvents(t.id, 5).filter((e) => e.kind === 'pr.unlinked').map((e) => (e.data as { repo?: string }).repo), ['o/web']);
  assert.deepEqual(await parts.syncPrStates('web', [{ ...p, repo: 'o/web' }] as unknown as GhPull[]), [], 'the sync leaves it unlinked');
  assert.equal(ctx.repo.listPrLinks(t.id).length, 0);
});

test('kanban.pr.find does not link a ticket match: the PR comes back as a candidate, even with two tasks on the ticket', async () => {
  const { ctx, mk, ws } = findSetup({ 'o/web': [fpull(5, 'somewhere/else', 'UYT-1 cleanup', 'MERGED')], 'o/api': [] });
  const a = mk('A', 'UYT-1', 'kanban/a');
  const b = mk('B', 'UYT-1', 'kanban/b');
  const c = client();
  for (const t of [a, b]) {
    await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: t.id });
    const got = lastOf(c, 'kanban.prFound');
    assert.deepEqual(got.linked, []);
    assert.deepEqual(got.candidates, [{ repo: 'o/web', number: 5, url: 'https://github.com/o/web/pull/5', title: 'UYT-1 cleanup', state: 'MERGED', branch: 'somewhere/else', repoId: 'web' }]);
    assert.equal(ctx.repo.listPrLinks(t.id).length, 0);
  }
});

test('kanban.pr.find: skips another task’s PR, a fork, and what gh can’t vouch for; one repository failing is a note', async () => {
  const { ctx, mk, ws } = findSetup({ 'o/web': [fpull(1, 'kanban/a'), fpull(2, 'kanban/a')], 'o/api': new Error('rate limited') });
  const a = mk('A', undefined, 'kanban/a');
  const other = mk('Other');
  ctx.repo.upsertPrLink(other.id, { repoId: 'web', repo: 'o/web', number: 2, url: 'https://github.com/o/web/pull/2', state: 'OPEN' });
  const c = client();
  await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: a.id });
  let got = lastOf(c, 'kanban.prFound');
  assert.deepEqual(got.linked, [{ repo: 'o/web', number: 1 }]);
  assert.deepEqual(got.skipped, [{ repo: 'o/web', number: 2, reason: `already linked to task #${other.id}` }]);
  assert.deepEqual(got.notes, ['o/api: rate limited']);
  // A fork, or a branch that is the default one, is not linked.
  for (const o of [{ fork: true }, { base: 'kanban/a' }]) {
    const s = findSetup({ 'o/web': [fpull(1, 'kanban/a')], 'o/api': [] }, o);
    const t = s.mk('A', undefined, 'kanban/a');
    const cc = client();
    await s.ws['kanban.pr.find']!(cc, { t: 'kanban.pr.find', project: 'web', taskId: t.id });
    got = lastOf(cc, 'kanban.prFound');
    assert.deepEqual(got.linked, []);
    assert.equal(got.skipped.length, 1);
    assert.equal(s.ctx.repo.listPrLinks(t.id).length, 0);
  }
  await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: 999, rid: 'n' });
  assert.match(lastOf(c, 'kanban.error').message, /no task #999/);
});

test('kanban.pr.find: a link is refreshed only from the repository it names (the project’s remote may have changed since)', async () => {
  for (const [stored, state] of [['acme/old', 'OPEN'], ['o/web', 'MERGED']]) {
    const { ctx, mk, ws } = findSetup({ 'o/web': [fpull(7, 'x', 'Seven', 'MERGED')], 'o/api': [] });
    const t = mk('A');
    ctx.repo.upsertPrLink(t.id, { repoId: 'web', repo: stored, number: 7, url: `https://github.com/${stored}/pull/7`, state: 'OPEN' });
    await ws['kanban.pr.find']!(client(), { t: 'kanban.pr.find', project: 'web', taskId: t.id });
    assert.equal(ctx.repo.listPrLinks(t.id)[0].state, state, stored);
  }
});

test('a link from before the remote changed is never overwritten by the new repository’s PR of the same number (find and link)', async () => {
  const { ctx, mk, ws } = findSetup({ 'o/web': [fpull(7, 'kanban/a'), fpull(8, 'kanban/a')], 'o/api': [] });
  const t = mk('A', undefined, 'kanban/a');
  const old = { repoId: 'web', repo: 'acme/old', number: 7, url: 'https://github.com/acme/old/pull/7', state: 'MERGED' as const };
  ctx.repo.upsertPrLink(t.id, old);
  const kept = () => ctx.repo.listPrLinks(t.id).find((l) => l.number === 7)!;
  const c = client();
  await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: t.id });
  const got = lastOf(c, 'kanban.prFound');
  assert.deepEqual(got.linked, [{ repo: 'o/web', number: 8 }], 'the one that overwrites nothing is linked');
  assert.equal(got.skipped.length, 1);
  assert.match(got.skipped[0].reason, /acme\/old#7 from before the repository's remote changed: unlink that one first/);
  assert.deepEqual([kept().repo, kept().url, kept().state], [old.repo, old.url, old.state]);
  // By hand it is refused as well, and nothing of the request is written.
  const d = client();
  await ws['kanban.pr.link']!(d, { t: 'kanban.pr.link', project: 'web', taskId: t.id, prs: [{ repo: 'o/web', number: 7 }], rid: 'l' });
  assert.match(lastOf(d, 'kanban.error').message, /o\/web#7 can't be linked: .*acme\/old#7/);
  assert.deepEqual([kept().repo, kept().url], [old.repo, old.url]);
});

test('kanban.pr.find: when only the branch list or only the newest-100 list fails, the other’s PRs count and a note says what is missing', async () => {
  const lists = { 'o/web': [fpull(1, 'kanban/a'), fpull(3, 'other', 'UYT-1 follow-up', 'MERGED')], 'o/api': [] };
  for (const fail of ['head', 'plain'] as const) {
    const { ctx, mk, ws } = findSetup(lists, { fail });
    const t = mk('A', 'UYT-1', 'kanban/a');
    const c = client();
    await ws['kanban.pr.find']!(c, { t: 'kanban.pr.find', project: 'web', taskId: t.id });
    const got = lastOf(c, 'kanban.prFound');
    assert.deepEqual(got.linked, [{ repo: 'o/web', number: 1 }], fail);
    assert.deepEqual(got.candidates.map((x) => x.number), fail === 'head' ? [3] : [], fail);
    const web = got.notes.filter((n) => n.startsWith('o/web'));
    assert.equal(web.length, 1);
    assert.match(web[0], fail === 'head' ? /pull requests of branch kanban\/a couldn't be listed \(boom\), so one outside the newest 100 may be missing/ : /newest pull requests couldn't be listed \(boom\), so ones that only mention the ticket may be missing/);
  }
});

test('kanban.pr.link: checks the PR exists in a project repository, refuses another task’s, links with by: manual', async () => {
  const { ctx, mk, changed, ws } = findSetup({ 'o/web': [fpull(5, 'x', 'UYT-1 cleanup', 'MERGED'), fpull(6, 'y')], 'o/api': [] });
  const a = mk('A', 'UYT-1');
  const other = mk('Other');
  ctx.repo.upsertPrLink(other.id, { repoId: 'web', repo: 'o/web', number: 6, url: 'https://github.com/o/web/pull/6', state: 'OPEN' });
  const c = client();
  await ws['kanban.pr.link']!(c, { t: 'kanban.pr.link', project: 'web', taskId: a.id, prs: [{ repo: 'o/web', number: 6 }], rid: 'l' });
  assert.match(lastOf(c, 'kanban.error').message, new RegExp(`o/web#6 is linked to task #${other.id}`));
  await ws['kanban.pr.link']!(c, { t: 'kanban.pr.link', project: 'web', taskId: a.id, prs: [{ repo: 'elsewhere/repo', number: 5 }] });
  assert.match(lastOf(c, 'kanban.error').message, /isn't one of the project's repositories/);
  await ws['kanban.pr.link']!(c, { t: 'kanban.pr.link', project: 'web', taskId: a.id, prs: [{ repo: 'o/web', number: 404 }] });
  assert.match(lastOf(c, 'kanban.error').message, /has no pull request #404/);
  assert.equal(ctx.repo.listPrLinks(a.id).length, 0, 'nothing was linked by the refused ones');
  await ws['kanban.pr.link']!(c, { t: 'kanban.pr.link', project: 'web', taskId: a.id, prs: [{ repo: 'O/Web', number: 5 }], rid: 'ok' });
  assert.deepEqual(lastOf(c, 'kanban.ok'), { t: 'kanban.ok', rid: 'ok', taskId: a.id });
  assert.deepEqual(ctx.repo.listPrLinks(a.id).map((l) => `${l.repoId}#${l.number}:${l.state}:${l.repo}`), ['web#5:MERGED:o/web']);
  const ev = ctx.repo.listEvents(a.id).filter((e) => e.kind === 'pr.linked');
  assert.deepEqual(ev.map((e) => ({ ...(e.data as object) })), [{ repo: 'o/web', number: 5, by: 'manual', who: 'Tester' }]);
  assert.deepEqual(changed, [a.id]);
});

test('kanban.pr.unlink works in a project that has no repository with a remote any more', async () => {
  const { ctx, mk, ws } = findSetup({});
  const t = mk('A');
  ctx.repo.upsertPrLink(t.id, { repoId: 'gone', repo: 'o/gone', number: 4, url: 'https://github.com/o/gone/pull/4', state: 'OPEN' });
  ctx.repos = () => [];
  const c = client();
  await ws['kanban.pr.unlink']!(c, { t: 'kanban.pr.unlink', project: 'web', taskId: t.id, repoId: 'gone', number: 4, rid: 'u' });
  assert.deepEqual(lastOf(c, 'kanban.ok'), { t: 'kanban.ok', rid: 'u', taskId: t.id });
  assert.equal(ctx.repo.listPrLinks(t.id).length, 0);
  assert.deepEqual(ctx.repo.listEvents(t.id).filter((e) => e.kind === 'pr.unlinked').map((e) => (e.data as { repo?: string }).repo), ['o/gone']);
  await ws['kanban.pr.unlink']!(c, { t: 'kanban.pr.unlink', project: 'web', taskId: 999, repoId: 'gone', number: 4 });
  assert.match(lastOf(c, 'kanban.error').message, /no task #999/);
});

test('kanban.pr.unlink takes the link off, says so on the task, and refuses a PR the task has no link to', async () => {
  const { ctx, mk, changed, ws } = findSetup({});
  const a = mk('A');
  ctx.repo.upsertPrLink(a.id, { repoId: 'web', repo: 'o/web', number: 5, url: 'https://github.com/o/web/pull/5', state: 'OPEN' });
  ctx.repo.upsertPrLink(a.id, { repoId: 'api', number: 6, url: 'https://github.com/o/api/pull/6', state: 'OPEN' });
  const c = client();
  await ws['kanban.pr.unlink']!(c, { t: 'kanban.pr.unlink', project: 'web', taskId: a.id, repo: 'o/web', number: 7, rid: 'u' });
  assert.match(lastOf(c, 'kanban.error').message, /has no link to o\/web#7/);
  await ws['kanban.pr.unlink']!(c, { t: 'kanban.pr.unlink', project: 'web', taskId: a.id, repo: 'O/Web', number: 5, rid: 'u' });
  assert.deepEqual(lastOf(c, 'kanban.ok'), { t: 'kanban.ok', rid: 'u', taskId: a.id });
  await ws['kanban.pr.unlink']!(c, { t: 'kanban.pr.unlink', project: 'web', taskId: a.id, repo: 'o/api', number: 6 });
  assert.equal(lastOf(c, 'kanban.ok').t, 'kanban.ok', 'a link made without a repository is found through its repo id');
  assert.equal(ctx.repo.listPrLinks(a.id).length, 0);
  assert.deepEqual(ctx.repo.listEvents(a.id).filter((e) => e.kind === 'pr.unlinked').map((e) => (e.data as any).number), [5, 6]);
  assert.deepEqual(changed, [a.id, a.id]);
});

test('a linked PR missing from the lists is asked for on its own, once per back-off', async () => {
  const { ctx } = project();
  const changed: number[] = [];
  ctx.taskChanged = (id: number) => void changed.push(id);
  const a = ctx.repo.createTask({ project: 'web', title: 'A', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  ctx.repo.upsertPrLink(a.id, { repoId: 'web', repo: 'o/web', number: 231, url: 'https://github.com/o/web/pull/231', state: 'OPEN' });
  const asked: string[] = [];
  let clock = 0;
  const view = async (args: string[]) => {
    asked.push(args.join(' '));
    return JSON.stringify({ number: 231, state: 'MERGED', isDraft: false });
  };
  const parts = createPullsParts(ctx, { gh: view, now: () => clock });
  const lists = [{ number: 330, url: 'https://github.com/o/web/pull/330', state: 'MERGED', isDraft: false, repo: 'o/web' }] as GhPull[];
  await parts.syncPrStates('web', lists);
  await parts.staleSettled();
  assert.equal(ctx.repo.listPrLinks(a.id)[0].state, 'MERGED');
  assert.deepEqual(changed, [a.id]);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^pr view 231 -R o\/web/);
  ctx.repo.setPrLinkState(a.id, 'web', 231, 'OPEN');
  clock += 60_000;
  await parts.syncPrStates('web', lists);
  await parts.staleSettled();
  assert.equal(asked.length, 1, 'not asked again within the back-off');
  clock += 31 * 60_000;
  await parts.syncPrStates('web', lists);
  await parts.staleSettled();
  assert.equal(asked.length, 2);
});

test('a link without a stored repo is never asked for in the remote the project has now', async () => {
  const { ctx } = project();
  const a = ctx.repo.createTask({ project: 'web', title: 'A', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  ctx.repo.upsertPrLink(a.id, { repoId: 'web', number: 7, url: 'https://github.com/o/old/pull/7', state: 'OPEN' });
  const asked: string[] = [];
  const parts = createPullsParts(ctx, { gh: async (args) => (asked.push(args.join(' ')), JSON.stringify({ number: 7, state: 'OPEN', isDraft: false })) });
  await parts.syncPrStates('web', [{ number: 8, url: 'https://github.com/o/web/pull/8', state: 'MERGED', isDraft: false, repo: 'o/web' }] as GhPull[]);
  await parts.staleSettled();
  assert.ok(asked.every((x) => !x.includes('-R o/web')), 'never asked in the new remote');
  assert.equal(asked.length, 0, "o/old's list isn't loaded, so nothing is asked");
  assert.equal(ctx.repo.listPrLinks(a.id)[0].state, 'OPEN');
});

test('stale lookups reach every link in turn, even when the first ones keep failing', async () => {
  const { ctx } = project();
  const a = ctx.repo.createTask({ project: 'web', title: 'A', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  for (let n = 1; n <= 14; n++) ctx.repo.upsertPrLink(a.id, { repoId: 'web', repo: 'o/web', number: n, url: `https://github.com/o/web/pull/${n}`, state: 'OPEN' });
  const asked = new Set<number>();
  let clock = 0;
  const parts = createPullsParts(ctx, { now: () => clock, gh: async (args) => { if (args[0] === 'pr') { asked.add(Number(args[2])); throw new Error('down'); } return '{}'; } });
  const lists = [{ number: 330, url: 'https://github.com/o/web/pull/330', state: 'MERGED', isDraft: false, repo: 'o/web' }] as GhPull[];
  for (let i = 0; i < 3; i++) {
    await parts.syncPrStates('web', lists);
    await parts.staleSettled();
    clock += 31 * 60_000;
  }
  assert.equal(asked.size, 14);
});

test('a lookup answer older than a newer sync of the link is dropped', async () => {
  const { ctx } = project();
  const a = ctx.repo.createTask({ project: 'web', title: 'A', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  ctx.repo.upsertPrLink(a.id, { repoId: 'web', repo: 'o/web', number: 231, url: 'https://github.com/o/web/pull/231', state: 'OPEN' });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const parts = createPullsParts(ctx, { gh: async (args) => { if (args[0] === 'pr') await held; return JSON.stringify({ number: 231, state: 'OPEN', isDraft: false }); } });
  await parts.syncPrStates('web', [{ number: 330, url: 'https://github.com/o/web/pull/330', state: 'MERGED', isDraft: false, repo: 'o/web' }] as GhPull[]);
  ctx.repo.setPrLinkState(a.id, 'web', 231, 'MERGED');
  release();
  await parts.staleSettled();
  assert.equal(ctx.repo.listPrLinks(a.id)[0].state, 'MERGED');
});

test('a lost link whose repoId the project no longer has is still asked for in the repository its URL names', async () => {
  const { ctx } = project();
  const a = ctx.repo.createTask({ project: 'web', title: 'A', tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, createdBy: 't' });
  ctx.repo.upsertPrLink(a.id, { repoId: 'gone', number: 7, url: 'https://github.com/o/web/pull/7', state: 'OPEN' });
  const asked: string[] = [];
  const parts = createPullsParts(ctx, { gh: async (args) => (asked.push(args.join(' ')), JSON.stringify({ number: 7, state: 'MERGED', isDraft: false })) });
  await parts.syncPrStates('web', [{ number: 8, url: 'https://github.com/o/web/pull/8', state: 'MERGED', isDraft: false, repo: 'o/web' }] as GhPull[]);
  await parts.staleSettled();
  assert.match(asked.join('\n'), /^pr view 7 -R o\/web/m);
  assert.equal(ctx.repo.listPrLinks(a.id)[0].state, 'MERGED');
});

test('stale lookups keep moving through more than 2000 failing links', async () => {
  let clock = 0;
  const asked = new Set<number>();
  const stale = staleLookups({ now: () => clock, stopped: () => false, ask: async (_r, n) => { asked.add(n); throw new Error('down'); }, apply: () => {} });
  const links = Array.from({ length: 2011 }, (_, i) => ({ taskId: 1, repoId: 'web', repo: 'o/web', number: i + 1, url: '', state: 'OPEN', updatedAt: 0 }));
  for (let i = 0; i < 202; i++) {
    stale.check('web', links);
    await stale.settled();
    clock += 31 * 60_000;
  }
  assert.equal(asked.size, 2011);
});
