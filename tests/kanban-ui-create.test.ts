// The ✨ New task form's message, without the DOM (src/client/kanban/createmsg.ts): a task titled by its
// first line, or one made from the issue picked with Select issue.

import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownTitle, newTaskMsg, pickedFirst, reviewOverride, reviewStart, withTyped, type NewTaskFields, type ReviewForm } from '../src/client/kanban/createmsg.js';

const fields = (f: Partial<NewTaskFields> = {}): NewTaskFields => ({
  project: 'api',
  description: 'Fix the login\n\nIt loops on Safari.',
  tickets: [],
  rest: { repoIds: null, type: 'implement', usePlan: true, useReview: false },
  ...f,
});

const PICKED = { key: 'gh:acme/api#5', url: 'https://github.com/acme/api/issues/5', picked: true, title: 'Login loops' };

test('the new-task messages carry once when given and are unchanged without it', () => {
  const plain = newTaskMsg(fields());
  const keyed = newTaskMsg(fields({ once: 'try-1-abcdefgh' }));
  assert.ok('msg' in plain && 'msg' in keyed);
  assert.equal('once' in plain.msg, false);
  assert.deepEqual(keyed.msg, { ...plain.msg, once: 'try-1-abcdefgh' });
  const issue = newTaskMsg(fields({ tickets: [PICKED], once: 'try-1-abcdefgh' }));
  assert.ok('msg' in issue && issue.msg.t === 'kanban.issues.createTask');
  assert.equal(issue.msg.once, 'try-1-abcdefgh');
  const issuePlain = newTaskMsg(fields({ tickets: [PICKED] }));
  assert.ok('msg' in issuePlain);
  assert.equal('once' in issuePlain.msg, false);
});

test('a new task without an issue: kanban.task.create, titled by the first line', () => {
  const made = newTaskMsg(fields());
  assert.ok('msg' in made);
  assert.deepEqual(made.msg, {
    t: 'kanban.task.create',
    task: { project: 'api', title: 'Fix the login', repoIds: null, type: 'implement', usePlan: true, useReview: false, description: 'Fix the login\n\nIt loops on Safari.' },
  });
  // A long first line is cut like a hire's.
  const long = newTaskMsg(fields({ description: 'x'.repeat(400) }));
  assert.ok('msg' in long && long.msg.t === 'kanban.task.create');
  assert.equal(long.msg.task.title.length, 120);
});

test('typed issues ride kanban.task.create as the whole list, the primary first, without the legacy fields', () => {
  const made = newTaskMsg(fields({ start: true, tickets: [{ key: 'UYT-9', url: 'https://example.test/9' }, { key: 'UYT-10' }] }));
  assert.ok('msg' in made && made.msg.t === 'kanban.task.create');
  assert.equal(made.msg.start, true);
  assert.deepEqual(made.msg.task.tickets, [{ key: 'UYT-9', url: 'https://example.test/9' }, { key: 'UYT-10' }]);
  assert.equal('ticket' in made.msg.task || 'ticketUrl' in made.msg.task, false);
  const none = newTaskMsg(fields());
  assert.ok('msg' in none && none.msg.t === 'kanban.task.create');
  assert.equal('tickets' in none.msg.task, false, 'no issues, no list');
});

test('a new task with nothing written is turned down', () => {
  assert.deepEqual(newTaskMsg(fields({ description: '  \n\n ' })), { error: 'Say what the task is: its first line is the title' });
  // A typed ticket alone names nothing.
  assert.ok('error' in newTaskMsg(fields({ description: '', tickets: [{ key: 'UYT-9' }] })));
});

test('a new task whose first issue was picked: kanban.issues.createTask, no title of its own', () => {
  const made = newTaskMsg(fields({ tickets: [PICKED], start: true }));
  assert.ok('msg' in made);
  assert.deepEqual(made.msg, {
    t: 'kanban.issues.createTask',
    project: 'api',
    issueKey: 'gh:acme/api#5',
    start: true,
    task: { repoIds: null, type: 'implement', usePlan: true, useReview: false, description: 'Fix the login\n\nIt loops on Safari.' },
  });
  // Nothing written is fine: the issue's text is the description.
  const bare = newTaskMsg(fields({ description: ' ', tickets: [PICKED] }));
  assert.ok('msg' in bare && bare.msg.t === 'kanban.issues.createTask');
  assert.deepEqual(bare.msg.task, { repoIds: null, type: 'implement', usePlan: true, useReview: false });
  assert.equal('start' in bare.msg, false);
});

test('the issues after a picked first one are linked besides it, picked or typed', () => {
  const made = newTaskMsg(fields({ tickets: [PICKED, { key: 'UYT-9' }, { key: 'gh:acme/api#6', url: 'https://github.com/acme/api/issues/6', picked: true, title: 'Other' }] }));
  assert.ok('msg' in made && made.msg.t === 'kanban.issues.createTask');
  assert.equal(made.msg.issueKey, 'gh:acme/api#5');
  assert.deepEqual(made.msg.task?.tickets, [{ key: 'UYT-9' }, { key: 'gh:acme/api#6', url: 'https://github.com/acme/api/issues/6' }]);
});

test('a picked issue after a typed one is still the one the task is made from, and the typed one is linked besides it', () => {
  const made = newTaskMsg(fields({ description: ' ', tickets: [{ key: 'UYT-77' }, PICKED] }));
  assert.ok('msg' in made && made.msg.t === 'kanban.issues.createTask', 'no description needed: the issue supplies it');
  assert.equal(made.msg.issueKey, 'gh:acme/api#5');
  assert.deepEqual(made.msg.task, { repoIds: null, type: 'implement', usePlan: true, useReview: false, tickets: [{ key: 'UYT-77' }] });
});

test('of two picked issues the first picked is the one the task is made from, wherever it stands', () => {
  const other = { key: 'gh:acme/api#6', url: 'https://github.com/acme/api/issues/6', picked: true, title: 'Other' };
  const made = newTaskMsg(fields({ tickets: [{ key: 'UYT-77' }, other, PICKED] }));
  assert.ok('msg' in made && made.msg.t === 'kanban.issues.createTask');
  assert.equal(made.msg.issueKey, 'gh:acme/api#6');
  assert.deepEqual(made.msg.task?.tickets, [{ key: 'UYT-77' }, { key: 'gh:acme/api#5', url: 'https://github.com/acme/api/issues/5' }]);
});

test('the form keeps its first picked issue at the front, so the first chip is the one that becomes the primary', () => {
  const typedOne = { key: 'UYT-77' };
  const other = { ...PICKED, key: 'gh:acme/api#6' };
  assert.deepEqual(pickedFirst([typedOne, PICKED, other]), [PICKED, typedOne, other]);
  // The front picked one removed: the next picked one moves up.
  assert.deepEqual(pickedFirst([typedOne, other]), [other, typedOne]);
  assert.deepEqual(pickedFirst([typedOne, { key: 'UYT-78' }]), [typedOne, { key: 'UYT-78' }], 'none picked: as typed');
  assert.deepEqual(pickedFirst([]), []);
});

test('a key left in the add row is added on submit; nothing typed leaves the list alone', () => {
  assert.deepEqual(withTyped([], ' UYT-9 ', ' https://example.test/9 '), [{ key: 'UYT-9', url: 'https://example.test/9' }]);
  assert.deepEqual(withTyped([PICKED], 'UYT-9', ''), [PICKED, { key: 'UYT-9' }]);
  assert.deepEqual(withTyped([PICKED], '  ', ''), [PICKED]);
  assert.match(withTyped([PICKED], 'GH:acme/api#5', '') as string, /already/);
  assert.match(withTyped([], '', 'https://example.test/9') as string, /key/, 'a link alone names no issue');
});

test('markdownTitle skips the lines that are only an image or a file link', () => {
  assert.equal(markdownTitle('![shot.png](/api/kanban/attachments/a1)\n\n[log.txt](/api/kanban/attachments/b2)\nThe login loops\nmore'), 'The login loops');
  assert.equal(markdownTitle('  \n# Fix the login\nbody'), '# Fix the login');
  // A link inside a sentence is part of what it says.
  assert.equal(markdownTitle('See [the log](/x) first'), 'See [the log](/x) first');
  // Nothing but attachments: the first of them names it.
  assert.equal(markdownTitle('![shot.png](/a1)\n[log.txt](/b2)'), '![shot.png](/a1)');
  assert.equal(markdownTitle(''), '');
});

const review = (o: Partial<ReviewForm> = {}): ReviewForm => ({ useReview: true, choose: false, rounds: 2, baseRounds: 2, tool: 'claude', model: '', effort: '', reReviewLastFix: false, ...o });

test('the project’s number of review rounds with no reviewer chosen is no override: the message is as it was', () => {
  assert.equal(reviewOverride(review()), undefined);
  assert.equal(reviewOverride(review({ useReview: false, rounds: 5, choose: true })), undefined, 'no review rounds, nothing of its own');
  // Sent as create.ts does: the override goes into the message only when there is one.
  const rv = reviewOverride(review());
  const made = newTaskMsg(fields({ rest: { repoIds: null, type: 'implement', usePlan: true, useReview: true, ...(rv ? { review: rv } : {}) } }));
  assert.ok('msg' in made && made.msg.t === 'kanban.task.create');
  assert.deepEqual(made.msg.task, { project: 'api', title: 'Fix the login', repoIds: null, type: 'implement', usePlan: true, useReview: true, description: fields().description });
  // Another number alone is the task's own rounds; a chosen reviewer carries everything.
  assert.deepEqual(reviewOverride(review({ rounds: 4 })), { rounds: 4 });
  assert.deepEqual(reviewOverride(review({ choose: true, tool: 'codex', model: ' gpt-5 ', effort: 'high', reReviewLastFix: true })), { tool: 'codex', rounds: 2, reReviewLastFix: true, model: 'gpt-5', effort: 'high' });
});

test('editing a task shows its stored rounds, and saving it unchanged changes nothing', () => {
  assert.deepEqual(reviewStart({ rounds: 5 }, 2), { rounds: 5, choose: false, ownRounds: true });
  assert.deepEqual(reviewStart(undefined, 2), { rounds: 2, choose: false, ownRounds: false });
  assert.deepEqual(reviewStart({ tool: 'codex', rounds: 3, reReviewLastFix: false }, 2), { rounds: 3, choose: true, ownRounds: true });
  // What the form then sends is what was stored.
  const stored = { rounds: 5 };
  const start = reviewStart(stored, 2);
  assert.deepEqual(reviewOverride(review({ rounds: start.rounds, choose: start.choose })), stored);
});

test('UI testing: the task’s choice rides both messages, and is left out when the box was not touched', () => {
  const rest = { repoIds: null, type: 'implement' as const, usePlan: true, useReview: false };
  const off = newTaskMsg(fields({ rest: { ...rest, uiTesting: false } }));
  assert.ok('msg' in off && off.msg.t === 'kanban.task.create');
  assert.equal(off.msg.task.uiTesting, false);
  const issue = newTaskMsg(fields({ tickets: [{ key: 'gh:o/r#1', picked: true }], rest: { ...rest, uiTesting: true } }));
  assert.ok('msg' in issue && issue.msg.t === 'kanban.issues.createTask');
  assert.equal(issue.msg.task.uiTesting, true);
  const plain = newTaskMsg(fields());
  assert.ok('msg' in plain && plain.msg.t === 'kanban.task.create');
  assert.equal('uiTesting' in plain.msg.task, false);
});
