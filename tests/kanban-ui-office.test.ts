// The kanban in the 3D office and the 2D view, without the DOM (src/client/kanban/office.ts): a task
// worker's card and name tag, who waits on you, the send-home Done default, where J goes, the
// kanban's 📍 Show in 3D link, the kanban.task.create a hire sends, the worker window's tabs, and
// what a prompt to a task worker does.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canRetry,
  cardIsTasks,
  countdown,
  doneDefault,
  hireTaskMsg,
  issueDescription,
  issueTicket,
  kanbanCard,
  kanbanStarter,
  kanbanUrl,
  shortTicket,
  officeLink,
  parseOfficeLink,
  promptKind,
  queuedKanbanTasks,
  readsGitHubIssue,
  TabMemory,
  tabLabel,
  titleFrom,
  withoutOfficeLink,
  workerLabel,
  workerTabs,
  type HireTaskForm,
} from '../src/client/kanban/office.js';
import { taskWaiting } from '../src/shared/kanban/waiting.js';
import type { WorkerInfo } from '../src/shared/protocol.js';
import type { KanbanTaskCard, KanbanWorkerSummary } from '../src/shared/kanban/types.js';
import { showIn3dLink } from '../src/client/kanban/model.js';

const NOW = 1_000_000;
const k = (s: Partial<KanbanWorkerSummary> = {}): Pick<WorkerInfo, 'kanban'> => ({ kanban: { taskId: 14, role: 'implementer', ...s } });

test('the desk card: task, title, phase and round, what it waits on', () => {
  assert.deepEqual(kanbanCard(k({ title: 'Fix the login', status: 'in_progress', phase: 'review', runState: 'running', round: 2, rounds: 3 }), NOW), {
    name: '🗂️ #14 · Fix the login',
    summary: 'review 2/3',
  });
  assert.deepEqual(kanbanCard(k({ status: 'waiting', phase: 'plan', runState: 'idle', waitingReason: 'plan_approval' }), NOW), {
    name: '🗂️ #14',
    summary: 'waiting · ✅ the plan waits for your approval',
  });
  // The primary issue, and how many more the task links to.
  assert.equal(kanbanCard(k({ title: 'Fix', ticket: 'gh:acme/api#12' }), NOW)!.name, '🗂️ #14 · api#12 · Fix');
  assert.equal(kanbanCard(k({ title: 'Fix', ticket: 'UYT-9', ticketCount: 3 }), NOW)!.name, '🗂️ #14 · UYT-9 +2 · Fix');
  assert.equal(kanbanCard(k({ ticket: 'UYT-9', ticketCount: 1 }), NOW)!.name, '🗂️ #14 · UYT-9');
  // The last phase isn't shown once its run is over: the column is.
  assert.equal(kanbanCard(k({ status: 'review', phase: 'review', runState: 'idle', round: 3, rounds: 3 }), NOW)!.summary, 'in review 3/3 · 👀 ready for your review');
  assert.equal(kanbanCard(k({ status: 'waiting', runState: 'idle', waitingReason: 'usage_limit', retryAt: NOW + 65_000 }), NOW)!.summary, 'waiting · ⏳ retries in 1 min 05 s');
  assert.equal(kanbanCard(k({ status: 'in_progress', phase: 'implement', runState: 'queued' }), NOW)!.summary, '⏳ queued for a desk');
  assert.equal(kanbanCard(k({ role: 'reviewer', title: 'Fix the login' }), NOW)!.name, '🔍 reviewing #14 · Fix the login');
  assert.equal(kanbanCard(k({ title: 'x'.repeat(60) }), NOW)!.name.length, '🗂️ #14 · '.length + 40);
  assert.equal(kanbanCard({ kanban: undefined }, NOW), undefined);
  // Its ticket goes before the title, as short as it can be.
  assert.equal(kanbanCard(k({ title: 'Fix the login', ticket: 'UYT-12' }), NOW)!.name, '🗂️ #14 · UYT-12 · Fix the login');
  assert.equal(kanbanCard(k({ role: 'reviewer', ticket: 'gh:acme/api#5' }), NOW)!.name, '🔍 reviewing #14 · api#5');
  assert.equal(shortTicket('ghp:acme/1#PVTI_abc'), '');
  assert.equal(workerLabel({ name: 'Ada', ...k() }), 'Ada · #14');
  assert.equal(workerLabel({ name: 'Ada', kanban: undefined }), 'Ada');
  assert.equal(countdown(NOW + 3_600_000 + 120_000, NOW), '1 h 02 min');
  assert.equal(countdown(NOW - 1, NOW), 'any moment');
});

test('who waits on you: a task waiting on a person, or an unseen review; not one the engine carries on', () => {
  const w = (status: WorkerInfo['status'], acked: boolean, s: Partial<KanbanWorkerSummary>) => ({ status, acked, ...k(s) });
  assert.equal(taskWaiting(w('done', true, { status: 'waiting', waitingReason: 'plan_questions' })), true);
  assert.equal(taskWaiting(w('done', false, { status: 'waiting', waitingReason: 'usage_limit' })), false);
  assert.equal(taskWaiting(w('done', false, { status: 'review' })), true);
  assert.equal(taskWaiting(w('done', true, { status: 'review' })), false);
  assert.equal(taskWaiting(w('done', false, { status: 'in_progress' })), false);
  // No run under way (idle, or the card doesn't say): a needs-input worker waits; a done one never does.
  assert.equal(taskWaiting(w('needs_input', true, { status: 'in_progress' })), true);
  assert.equal(taskWaiting(w('needs_input', true, { status: 'in_progress', runState: 'idle' })), true);
  assert.equal(taskWaiting(w('done', false, { status: 'in_progress', runState: 'idle' })), false);
  // The engine hands the task on by itself while a run is under way: a plan's ExitPlanMode prompt, a finished step.
  for (const runState of ['running', 'starting', 'queued', 'stopping'] as const) {
    assert.equal(taskWaiting(w('needs_input', false, { status: 'in_progress', phase: 'plan', planMode: true, runState })), false);
  }
  for (const phase of ['implement', 'review', 'fix'] as const) {
    // Outside a plan, a prompt mid-run is a permission or a question: it waits, before the engine says so too.
    assert.equal(taskWaiting(w('needs_input', false, { status: 'in_progress', phase, runState: 'running', role: phase === 'review' ? 'reviewer' : 'implementer' })), true);
    assert.equal(taskWaiting(w('done', false, { status: 'in_progress', phase, runState: 'running' })), false);
    assert.equal(taskWaiting(w('done', false, { status: 'in_progress', phase, runState: 'running', role: 'reviewer' })), false);
  }
  for (const waitingReason of ['agent_asking', 'plan_approval', 'plan_questions'] as const) {
    assert.equal(taskWaiting(w('needs_input', false, { status: 'waiting', waitingReason })), true);
  }
  assert.equal(taskWaiting(w('needs_input', false, { status: 'waiting', waitingReason: 'usage_limit' })), false);
  // Review: the implementer's unseen finish waits, the reviewer's never does; a prompt always does.
  assert.equal(taskWaiting(w('done', false, { status: 'review', role: 'implementer' })), true);
  assert.equal(taskWaiting(w('done', false, { status: 'review', role: 'reviewer' })), false);
  assert.equal(taskWaiting(w('needs_input', true, { status: 'review' })), true);
  // Working, or not a task worker: upstream's rule.
  assert.equal(taskWaiting(w('working', false, { status: 'waiting', waitingReason: 'failed' })), undefined);
  assert.equal(taskWaiting({ status: 'done', acked: false, kanban: undefined }), undefined);
});

test('sending home: Done is ticked in review, not while it runs, and absent when there is nothing to move', () => {
  assert.equal(doneDefault('review'), true);
  for (const s of ['todo', 'in_progress', 'waiting', 'on_hold'] as const) assert.equal(doneDefault(s), false);
  assert.equal(doneDefault('done'), null);
  assert.equal(doneDefault('archived'), null);
  assert.equal(doneDefault(undefined), null);
});

test('J: the task you face on its conversation, else the floor’s board', () => {
  assert.equal(kanbanUrl('api', k()), '/kanban?project=api&task=14&tab=conversation');
  assert.equal(kanbanUrl('api', { kanban: undefined }), '/kanban?project=api');
  assert.equal(kanbanUrl('api'), '/kanban?project=api');
  assert.equal(kanbanUrl(null), '/kanban');
});

test('the office deep link: floor, worker and desk, and nothing unsafe', () => {
  assert.deepEqual(parseOfficeLink('?floor=api&worker=w-1&desk=d3'), { floor: 'api', worker: 'w-1', desk: 'd3' });
  assert.deepEqual(parseOfficeLink('?floor=api'), { floor: 'api' });
  assert.deepEqual(parseOfficeLink('?floor=api&worker=../x&desk=<b>'), { floor: 'api' });
  assert.equal(parseOfficeLink('?worker=w-1'), null);
  assert.equal(parseOfficeLink('?floor=Not%20A%20Floor'), null);
  // What the kanban's 📍 Show in 3D makes is what the office reads.
  assert.deepEqual(parseOfficeLink(showIn3dLink('api', 'w-1', 'd3').slice(1)), { floor: 'api', worker: 'w-1', desk: 'd3' });
  assert.equal(officeLink({ floor: 'api', worker: 'w-1', desk: 'd3' }), '/?floor=api&worker=w-1&desk=d3');
  assert.equal(withoutOfficeLink('?floor=api&worker=w-1&desk=d3&3d'), '?3d=');
  assert.equal(withoutOfficeLink('?floor=api'), '');
});

const form = (f: Partial<HireTaskForm> = {}): HireTaskForm => ({
  project: 'api',
  deskId: 'd3',
  text: 'Fix the login\n\nIt loops on Safari.',
  type: 'implement',
  usePlan: true,
  useReview: true,
  rounds: 2,
  repoIds: [],
  allRepoIds: [],
  provider: 'claude',
  ...f,
});

test('the hire messages carry once when given and are unchanged without it', () => {
  const plain = hireTaskMsg(form());
  const keyed = hireTaskMsg(form({ once: 'try-1-abcdefgh' }));
  assert.ok('msg' in plain && 'msg' in keyed);
  assert.equal('once' in plain.msg, false);
  assert.deepEqual(keyed.msg, { ...plain.msg, once: 'try-1-abcdefgh' });
  const issueKeyed = hireTaskMsg(form({ issueKey: 'gh:o/r#1', once: 'try-1-abcdefgh' }));
  assert.ok('msg' in issueKeyed && issueKeyed.msg.t === 'kanban.issues.createTask');
  assert.equal(issueKeyed.msg.once, 'try-1-abcdefgh');
  const issuePlain = hireTaskMsg(form({ issueKey: 'gh:o/r#1' }));
  assert.ok('msg' in issuePlain);
  assert.equal('once' in issuePlain.msg, false);
});

test('the hire form’s kanban.task.create: title, description, desk and the process', () => {
  const made = hireTaskMsg(form({ planApproval: 'manual', model: 'opus', effort: 'high' }));
  assert.ok('msg' in made);
  assert.deepEqual(made.msg, {
    t: 'kanban.task.create',
    start: true,
    deskId: 'd3',
    task: {
      project: 'api',
      title: 'Fix the login',
      description: 'Fix the login\n\nIt loops on Safari.',
      type: 'implement',
      tool: 'claude',
      model: 'opus',
      effort: 'high',
      usePlan: true,
      useReview: true,
      planApproval: 'manual',
      review: { rounds: 2 },
    },
  });
  // An investigation has no plan, review or PRs; no desk leaves it to the engine.
  const inv = hireTaskMsg(form({ type: 'investigate', deskId: undefined, provider: 'codex' }));
  assert.ok('msg' in inv);
  assert.deepEqual(inv.msg, { t: 'kanban.task.create', start: true, task: { project: 'api', title: 'Fix the login', description: 'Fix the login\n\nIt loops on Safari.', type: 'investigate', tool: 'codex' } });
  // Review off: no rounds; rounds are kept to 1..10.
  const off = hireTaskMsg(form({ useReview: false, rounds: 5 }));
  assert.ok('msg' in off && !off.msg.task.review);
  const many = hireTaskMsg(form({ rounds: 40 }));
  assert.ok('msg' in many && many.msg.task.review?.rounds === 10);
});

test('the hire form: attachment ids go on the task, and are left out when there are none', () => {
  const some = hireTaskMsg(form({ attachmentIds: ['a1', 'b2'] }));
  assert.ok('msg' in some && JSON.stringify(some.msg.task.attachmentIds) === '["a1","b2"]');
  const none = hireTaskMsg(form({ attachmentIds: [] }));
  assert.ok('msg' in none && !('attachmentIds' in none.msg.task));
});

test('the hire form: tags go on the task, and are left out when there are none', () => {
  const some = hireTaskMsg(form({ tags: ['meeting:m1'] }));
  assert.ok('msg' in some && JSON.stringify(some.msg.task.tags) === '["meeting:m1"]');
  const none = hireTaskMsg(form({ tags: [] }));
  assert.ok('msg' in none && !('tags' in none.msg.task));
});

test('the hire form: repositories keep the primary one, all of them is the default', () => {
  const all = hireTaskMsg(form({ repoIds: ['web'], allRepoIds: ['api', 'web'], primaryId: 'api' }));
  assert.ok('msg' in all && all.msg.task.repoIds === undefined);
  const some = hireTaskMsg(form({ repoIds: [], allRepoIds: ['api', 'web', 'docs'], primaryId: 'api' }));
  assert.ok('msg' in some);
  assert.deepEqual(some.msg.task.repoIds, ['api']);
  const two = hireTaskMsg(form({ repoIds: ['docs'], allRepoIds: ['api', 'web', 'docs'], primaryId: 'api' }));
  assert.ok('msg' in two);
  assert.deepEqual(two.msg.task.repoIds, ['api', 'docs']);
});

test('the hire form with an issue picked: kanban.issues.createTask with the form’s fields', () => {
  const made = hireTaskMsg(form({ issueKey: 'gh:acme/api#5', planApproval: 'manual', model: 'opus', attachmentIds: ['a1'], tags: ['meeting:m1'], ticket: 'IGNORED-1', ticketUrl: 'https://example.test/1' }));
  assert.ok('msg' in made);
  // No project, ticket or link in the fields: the office takes them from the issue. No title either: the issue's.
  assert.deepEqual(made.msg, {
    t: 'kanban.issues.createTask',
    project: 'api',
    issueKey: 'gh:acme/api#5',
    start: true,
    deskId: 'd3',
    task: {
      description: 'Fix the login\n\nIt loops on Safari.',
      type: 'implement',
      tool: 'claude',
      model: 'opus',
      usePlan: true,
      useReview: true,
      planApproval: 'manual',
      review: { rounds: 2 },
      attachmentIds: ['a1'],
      tags: ['meeting:m1'],
    },
  });
  // Nothing written: the issue alone is the task.
  const bare = hireTaskMsg(form({ issueKey: 'UYT-12', text: '  \n ', deskId: undefined }));
  assert.ok('msg' in bare);
  assert.deepEqual(bare.msg, { t: 'kanban.issues.createTask', project: 'api', issueKey: 'UYT-12', start: true, task: { type: 'implement', tool: 'claude', usePlan: true, useReview: true, review: { rounds: 2 } } });
  // A title goes along only when the form names one (a hire with a context before the text).
  const titled = hireTaskMsg(form({ issueKey: 'UYT-12', title: 'Mind the cache', text: 'From the meeting\n\nMind the cache' }));
  assert.ok('msg' in titled && titled.msg.t === 'kanban.issues.createTask');
  assert.equal(titled.msg.task?.title, 'Mind the cache');
  // The provider still has to run the kanban.
  assert.ok('error' in hireTaskMsg(form({ issueKey: 'UYT-12', provider: 'gemini' as HireTaskForm['provider'] })));
  // Without an issue it is the plain create, ticket and all.
  const plain = hireTaskMsg(form({ ticket: 'UYT-9', ticketUrl: 'https://example.test/9' }));
  assert.ok('msg' in plain && plain.msg.t === 'kanban.task.create');
  assert.equal(plain.msg.task.ticket, 'UYT-9');
  assert.equal(plain.msg.task.title, 'Fix the login');
});

test('the hire form says no without a title or with a provider the kanban can’t run', () => {
  assert.ok('error' in hireTaskMsg(form({ text: '  \n ' })));
  assert.ok('error' in hireTaskMsg(form({ provider: 'opencode' })));
  assert.equal(titleFrom('\n  ' + 'a'.repeat(200)).length, 120);
  assert.equal(titleFrom('first\nsecond'), 'first');
});

test('a GitHub issue the worker reads itself leaves its body out; Codex anywhere among the agents keeps it', () => {
  assert.equal(issueDescription({ title: 'Login loops', body: 'On Safari.', url: 'https://github.com/acme/api/issues/12' }, { withBody: false }), 'Login loops\n\nSource: https://github.com/acme/api/issues/12');
  type S = Parameters<typeof readsGitHubIssue>[2];
  const s = (review: object, project?: object): S => ({ review, projects: project ? { app: { review: project } } : {} }) as unknown as S;
  const gh = 'gh:acme/api#12';
  assert.equal(readsGitHubIssue(gh, 'claude', s({ tool: 'claude' }), 'app'), true);
  assert.equal(readsGitHubIssue(undefined, 'claude', s({ tool: 'claude' }), 'app'), false, 'no ticket');
  assert.equal(readsGitHubIssue('ghp:acme/1#2', 'claude', s({ tool: 'claude' }), 'app'), false, 'a draft');
  assert.equal(readsGitHubIssue(gh, 'codex', s({ tool: 'claude' }), 'app'), false, 'Codex implements');
  assert.equal(readsGitHubIssue(gh, 'claude', s({ tool: 'codex' }), 'app'), false, 'Codex reviews');
  assert.equal(readsGitHubIssue(gh, 'claude', s({ tool: 'claude', extra: [{ tool: 'codex' }] }), 'app'), false, 'Codex as an additional reviewer');
  // The project's own review over the office's, as the server's effectiveReview.
  assert.equal(readsGitHubIssue(gh, 'claude', s({ tool: 'claude' }, { tool: 'codex' }), 'app'), false, 'the project reviews with Codex');
  assert.equal(readsGitHubIssue(gh, 'claude', s({ tool: 'claude' }, { extra: [{ tool: 'codex' }] }), 'app'), false, 'the project adds a Codex reviewer');
  assert.equal(readsGitHubIssue(gh, 'claude', s({ tool: 'codex' }, { tool: 'claude' }), 'app'), true, 'the project reviews with Claude over the office’s Codex');
  assert.equal(readsGitHubIssue(gh, 'claude', s({ tool: 'claude' }, { tool: 'codex' }), 'other'), true, 'another project’s setting');
});

test('an issue as a task: ticket, description and a card that is the task’s own', () => {
  assert.equal(issueTicket('acme/api', 12), 'gh:acme/api#12');
  assert.equal(issueTicket(undefined, 12), undefined);
  assert.equal(issueDescription({ title: 'Login loops', body: 'On Safari.', url: 'https://github.com/acme/api/issues/12' }), 'On Safari.\n\nSource: https://github.com/acme/api/issues/12');
  assert.equal(issueDescription({ title: 'Login loops' }), 'Login loops');
  const made = hireTaskMsg(form({ text: issueDescription({ title: 'Login loops', body: 'On Safari.' }), title: 'Login loops', ticket: 'gh:acme/api#12', ticketUrl: 'https://github.com/acme/api/issues/12' }));
  assert.ok('msg' in made);
  assert.equal(made.msg.task.title, 'Login loops');
  assert.equal(made.msg.task.ticket, 'gh:acme/api#12');
  assert.equal(cardIsTasks(['gh:acme/api#12'], 'acme/api', 12), true);
  assert.equal(cardIsTasks(['gh:acme/api#12'], 'acme/api', 13), false);
  assert.equal(cardIsTasks([], 'acme/api', 12), false);
  // Any of the task's issues makes the card its own, a card from the issue sources by its key.
  assert.equal(cardIsTasks(['UYT-1', 'gh:acme/api#12'], 'acme/api', 12), true);
  assert.equal(cardIsTasks(['UYT-1', 'UYT-2'], 'acme/api', 12, 'UYT-2'), true);
  assert.equal(cardIsTasks(['UYT-1', 'gh:acme/api#12'], 'acme/api', 12, 'UYT-3'), false);
  assert.equal(cardIsTasks(['UYT-1'], undefined, 12), false);
});

test('the worker window’s tabs: only a task worker has them, and each worker keeps its own', () => {
  assert.deepEqual(workerTabs({ kanban: undefined }), []);
  // No 📝 Changes tab: the 🌿 Changes button in the window's header opens the task's Changes window.
  assert.deepEqual(workerTabs(k()), ['terminal', 'task']);
  assert.equal(tabLabel('task', k()), '🗂️ Task #14');
  assert.equal(tabLabel('terminal', k()), '🖥️ Terminal');
  const m = new TabMemory();
  const tabs = workerTabs(k());
  // A task worker's window opens on its task, until you pick another tab.
  assert.equal(m.opening('w1', tabs), 'task');
  m.chose('w1', 'terminal');
  assert.equal(m.opening('w1', tabs), 'terminal');
  assert.equal(m.opening('w2', tabs), 'task');
  assert.equal(m.opening('w3', ['terminal']), 'terminal');
  assert.equal(m.opening('w1', tabs, 'task'), 'task');
  assert.equal(m.opening('w2', tabs, 'terminal'), 'terminal');
});

test('a prompt to a task worker, R, and who started it', () => {
  assert.equal(promptKind(k({ status: 'in_progress' })), 'message');
  assert.equal(promptKind(k({ role: 'reviewer' })), 'terminal');
  assert.equal(promptKind({ kanban: undefined }), 'plain');
  assert.equal(canRetry(k({ status: 'waiting', runState: 'idle', waitingReason: 'failed' })), true);
  assert.equal(canRetry(k({ status: 'waiting', runState: 'running' })), false);
  assert.equal(canRetry(k({ status: 'waiting', runState: 'idle', waitingReason: 'plan_approval' })), false);
  assert.equal(canRetry(k({ status: 'waiting', runState: 'idle', waitingReason: 'usage_limit' })), false);
  assert.equal(canRetry(k({ status: 'review' })), false);
  assert.equal(canRetry(k({ role: 'reviewer', status: 'waiting' })), false);
  assert.equal(kanbanStarter('Sam (kanban #14)'), 'Sam');
  assert.equal(kanbanStarter('Sam (queue)'), undefined);
});

test('the queue board lists the kanban tasks waiting their turn that no worker at a desk shows', () => {
  const card = (id: number, status: KanbanTaskCard['status'], runState: KanbanTaskCard['runState']) => ({ id, status, runState }) as KanbanTaskCard;
  const cards = [card(9, 'in_progress', 'queued'), card(3, 'in_progress', 'queued'), card(4, 'in_progress', 'running'), card(5, 'todo', 'idle'), card(6, 'waiting', 'idle'), card(7, 'in_progress', 'queued'), card(8, 'waiting', 'queued')];
  assert.deepEqual(
    queuedKanbanTasks(cards, new Set([7])).map((c) => c.id),
    [3, 8, 9],
    'queued ones only, whatever their column (#8: a resume queued in Waiting), oldest first; #7 (its reviewer waits while its implementer sits at a desk) is on its worker’s row',
  );
  assert.deepEqual(queuedKanbanTasks([], new Set()), []);
});
