import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMove, columnName, isRunning, moveTargets, type MoveSubject } from '../src/shared/kanban/moves.js';
import { KANBAN_CLIENT_TYPES, KANBAN_LIMITS, isKanbanMsg, parseKanbanClientMsg, ridOf } from '../src/shared/kanban/protocol.js';
import type { KanbanClientMsg } from '../src/shared/kanban/protocol.js';
import { TASK_STATUSES, type TaskStatus } from '../src/shared/kanban/types.js';
import { MAX_REPOS } from '../src/server/workers.js';
import { PROMPT_MAX } from '../src/shared/prompts.js';
import { INSTRUCTIONS_MAX } from '../src/server/kanban/settings.js';
import { KANBAN_PROMPT_IDS } from '../src/shared/kanban/prompts.js';

const no2 = (r: ReturnType<typeof checkMove>) => (r.ok ? '' : r.reason);
const at = (status: TaskStatus, over: Partial<MoveSubject> = {}): MoveSubject => ({ status, runState: 'idle', ...over });

test('the manual moves are the documented ones', () => {
  const allowed: Record<TaskStatus, TaskStatus[]> = {
    todo: ['in_progress', 'archived'],
    in_progress: [],
    waiting: ['todo', 'on_hold', 'done', 'archived'],
    review: ['todo', 'on_hold', 'done', 'archived'],
    on_hold: ['todo', 'waiting', 'review', 'done', 'archived'],
    done: ['review', 'archived'],
    archived: ['done'],
  };
  for (const from of TASK_STATUSES) {
    // in_progress is always running (see isRunning).
    assert.deepEqual(moveTargets(at(from)), allowed[from], from);
  }
  assert.deepEqual(checkMove(at('todo'), 'in_progress'), { ok: true, action: 'start' });
  assert.deepEqual(checkMove(at('review'), 'todo'), { ok: true, action: 'reset' });
  assert.deepEqual(checkMove(at('review'), 'done'), { ok: true, action: 'status' });
  const no = (r: ReturnType<typeof checkMove>) => (r.ok ? '' : r.reason);
  assert.match(no(checkMove(at('todo'), 'done')), /only once it has been worked on/);
  assert.match(no(checkMove(at('done'), 'todo')), /only once it has been worked on/);
  assert.match(no(checkMove(at('waiting', { runState: 'queued' }), 'todo')), /Stop it first/);
  assert.match(no(checkMove(at('waiting', { runState: 'running' }), 'archived')), /Stop it first/);
  assert.match(no(checkMove(at('in_progress'), 'done')), /stop it first/);
  assert.deepEqual(checkMove(at('waiting'), 'on_hold'), { ok: true, action: 'hold' });
  assert.deepEqual(checkMove(at('review'), 'on_hold'), { ok: true, action: 'hold' });
  // Resume goes back to the column the task was held from, and only changes the state; In progress is for a comment.
  assert.deepEqual(checkMove(at('on_hold', { heldFrom: 'waiting' }), 'waiting'), { ok: true, action: 'unhold' });
  assert.deepEqual(checkMove(at('on_hold', { heldFrom: 'review' }), 'review'), { ok: true, action: 'unhold' });
  assert.deepEqual(moveTargets(at('on_hold', { heldFrom: 'waiting' })), ['todo', 'waiting', 'review', 'done', 'archived']);
  assert.deepEqual(moveTargets(at('on_hold', { heldFrom: 'review' })), ['todo', 'review', 'done', 'archived']);
  assert.deepEqual(checkMove(at('on_hold', { heldFrom: 'waiting' }), 'review'), { ok: true, action: 'status' });
  assert.deepEqual(no2(checkMove(at('on_hold', { heldFrom: 'waiting' }), 'in_progress')), 'Add a comment to put it back to work');
  assert.deepEqual(no2(checkMove(at('on_hold', { heldFrom: 'review' }), 'in_progress')), 'Add a comment to put it back to work');
  assert.match(no2(checkMove(at('on_hold', { heldFrom: 'review' }), 'waiting')), /held from Review: Resume/);
  // A hold that can't be read is a hold from Waiting.
  assert.deepEqual(checkMove(at('on_hold'), 'waiting'), { ok: true, action: 'unhold' });
  assert.deepEqual(checkMove(at('on_hold'), 'review'), { ok: true, action: 'status' });
  assert.deepEqual(checkMove(at('on_hold'), 'done'), { ok: true, action: 'status' });
  assert.deepEqual(checkMove(at('on_hold'), 'todo'), { ok: true, action: 'reset' });
  assert.deepEqual(checkMove(at('on_hold'), 'archived'), { ok: true, action: 'status' });
  assert.match(no(checkMove(at('in_progress'), 'on_hold')), /stop it first/);
  assert.match(no(checkMove(at('waiting', { runState: 'running' }), 'on_hold')), /Stop it first/);
  assert.match(no(checkMove(at('review', { runState: 'queued' }), 'on_hold')), /Stop it first/);
  for (const from of ['todo', 'done', 'archived'] as const) assert.match(no(checkMove(at(from), 'on_hold')), /Only a started task/);
  assert.match(no(checkMove(at('on_hold'), 'on_hold')), /already in On hold/);
  assert.match(no(checkMove(at('review'), 'waiting')), /Only the automation/);
  assert.match(no(checkMove(at('waiting'), 'review')), /Only the automation/);
  assert.match(no(checkMove(at('waiting'), 'in_progress')), /Continue, Retry/);
  assert.match(no(checkMove(at('done'), 'done')), /already in Done/);
  assert.equal(isRunning(at('review', { runState: 'stopping' })), true);
  assert.equal(isRunning(at('review')), false);
  assert.equal(columnName('archived'), 'Archive');
});

const parse = (m: unknown) => parseKanbanClientMsg(m);
const good = (m: unknown): KanbanClientMsg => {
  const r = parse(m);
  assert.notEqual(typeof r, 'string', `refused: ${String(r)}`);
  return r as KanbanClientMsg;
};
const refused = (m: unknown, why: RegExp) => {
  const r = parse(m);
  assert.equal(typeof r, 'string', `accepted: ${JSON.stringify(r)}`);
  assert.match(r as string, why);
};

test('good messages come through rebuilt, without anything the validator did not check', () => {
  assert.deepEqual(good({ t: 'kanban.subscribe', project: null, rid: 'r1', extra: 'dropped' }), { t: 'kanban.subscribe', project: null, rid: 'r1' });
  assert.deepEqual(good({ t: 'kanban.subscribe', project: 'web', includeArchived: true }), { t: 'kanban.subscribe', project: 'web', includeArchived: true });
  assert.deepEqual(good({ t: 'kanban.task.get', id: 3, comments: 0 }), { t: 'kanban.task.get', id: 3, comments: 0 });
  const created = good({
    t: 'kanban.task.create',
    start: true,
    task: { project: 'web', title: '  Fix it  ', description: 'a\r\nb', ticket: ' UYT-1 ', ticketUrl: 'https://x.atlassian.net/browse/UYT-1', repoIds: ['web', 'api', 'web'], tool: 'codex', model: 'gpt-5.1-codex', effort: 'high', usePlan: false, review: { rounds: 3, tool: 'claude', junk: 1 }, tags: [' a ', 'b'], attachmentIds: ['a'.repeat(32)], sneaky: true },
  });
  assert.deepEqual(created, {
    t: 'kanban.task.create',
    start: true,
    task: { project: 'web', title: 'Fix it', description: 'a\nb', ticket: 'UYT-1', ticketUrl: 'https://x.atlassian.net/browse/UYT-1', repoIds: ['web', 'api'], tool: 'codex', model: 'gpt-5.1-codex', effort: 'high', usePlan: false, review: { rounds: 3, tool: 'claude' }, tags: ['a', 'b'], attachmentIds: ['a'.repeat(32)] },
  });
  assert.deepEqual(good({ t: 'kanban.task.update', id: 1, patch: { ticket: '', model: null, goal: '  ', review: null } }), { t: 'kanban.task.update', id: 1, patch: { ticket: null, model: null, goal: null, review: null } });
  // The list of issues: on create and as a patch that replaces it; too many or a bad link is refused.
  const issues = [{ key: ' UYT-1 ', url: 'https://x.test/1' }, { key: 'gh:o/r#2' }];
  assert.deepEqual(good({ t: 'kanban.task.create', task: { project: 'web', title: 'x', tickets: issues } }), { t: 'kanban.task.create', task: { project: 'web', title: 'x', tickets: [{ key: 'UYT-1', url: 'https://x.test/1' }, { key: 'gh:o/r#2' }] } });
  assert.deepEqual(good({ t: 'kanban.task.update', id: 1, patch: { tickets: issues } }), { t: 'kanban.task.update', id: 1, patch: { tickets: [{ key: 'UYT-1', url: 'https://x.test/1' }, { key: 'gh:o/r#2' }] } });
  assert.deepEqual(good({ t: 'kanban.task.update', id: 1, patch: { tickets: [] } }), { t: 'kanban.task.update', id: 1, patch: { tickets: [] } });
  refused({ t: 'kanban.task.update', id: 1, patch: { tickets: Array.from({ length: 21 }, (_, i) => ({ key: `K-${i}` })) } }, /at most 20/);
  refused({ t: 'kanban.task.update', id: 1, patch: { tickets: [{ key: 'A-1', url: 'javascript:alert(1)' }] } }, /http\(s\) URL/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', tickets: 'A-1' } }, /must be a list/);
  assert.deepEqual(good({ t: 'kanban.task.update', id: 1, patch: { uiTesting: null } }), { t: 'kanban.task.update', id: 1, patch: { uiTesting: null } });
  assert.deepEqual(good({ t: 'kanban.task.update', id: 1, patch: { uiTesting: false } }), { t: 'kanban.task.update', id: 1, patch: { uiTesting: false } });
  refused({ t: 'kanban.task.update', id: 1, patch: { uiTesting: 'yes' } }, /uiTesting must be true or false/);
  assert.equal((good({ t: 'kanban.task.create', task: { project: 'web', title: 'x', uiTesting: false } }) as { task: { uiTesting?: boolean } }).task.uiTesting, false);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', uiTesting: 1 } }, /uiTesting must be true or false/);
  assert.deepEqual(good({ t: 'kanban.task.move', id: 1, to: 'done' }), { t: 'kanban.task.move', id: 1, to: 'done' });
  assert.deepEqual(good({ t: 'kanban.task.continue', id: 1, answer: '   ' }), { t: 'kanban.task.continue', id: 1 });
  assert.deepEqual(good({ t: 'kanban.task.continue', id: 1, answer: 'x', attachmentIds: [] }), { t: 'kanban.task.continue', id: 1, answer: 'x' });
  assert.deepEqual(good({ t: 'kanban.task.continue', id: 1, attachmentIds: ['b'.repeat(16)] }), { t: 'kanban.task.continue', id: 1, attachmentIds: ['b'.repeat(16)] });
  assert.deepEqual(good({ t: 'kanban.plan.requestChanges', id: 1, text: 'Less', attachmentIds: ['b'.repeat(16)] }), { t: 'kanban.plan.requestChanges', id: 1, text: 'Less', attachmentIds: ['b'.repeat(16)] });
  assert.deepEqual(good({ t: 'kanban.plan.requestChanges', id: 1, attachmentIds: ['b'.repeat(16)] }), { t: 'kanban.plan.requestChanges', id: 1, text: '', attachmentIds: ['b'.repeat(16)] });
  refused({ t: 'kanban.plan.requestChanges', id: 1, text: '' }, /What to change/);
  assert.deepEqual(good({ t: 'kanban.comment.add', id: 1, text: '', attachmentIds: ['b'.repeat(16)] }), { t: 'kanban.comment.add', id: 1, text: '', attachmentIds: ['b'.repeat(16)] });
  assert.deepEqual(good({ t: 'kanban.plan.approve', id: 1, planId: 4 }), { t: 'kanban.plan.approve', id: 1, planId: 4 });
  assert.deepEqual(good({ t: 'kanban.task.pr', id: 1, mode: 'fix' }), { t: 'kanban.task.pr', id: 1, mode: 'fix' });
  assert.deepEqual(good({ t: 'kanban.task.pr', id: 1, mode: 'conflicts' }), { t: 'kanban.task.pr', id: 1, mode: 'conflicts' });
  refused({ t: 'kanban.task.pr', id: 1, mode: 'rebase' }, /mode/);
  // The runs of the review comments' flow are the office's own: the public message never starts them.
  refused({ t: 'kanban.task.pr', id: 1, mode: 'comments' }, /mode/);
  refused({ t: 'kanban.task.pr', id: 1, mode: 'answers' }, /mode/);
  assert.deepEqual(good({ t: 'kanban.pr.comments.fetch', taskId: 4, rid: 'r' }), { t: 'kanban.pr.comments.fetch', taskId: 4, rid: 'r' });
  refused({ t: 'kanban.pr.comments.fetch' }, /taskId/);
  const answers = [{ id: 'thread:1', decision: 'fix' }, { id: 'comment:2', decision: 'custom', text: 'Rename it' }, { id: 'review:3', decision: 'skip', text: '   ' }];
  assert.deepEqual(good({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 1700000000000, answers }), { t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 1700000000000, answers: [answers[0], answers[1], { id: 'review:3', decision: 'skip' }] });
  refused({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 'x', answers }, /fetchedAt/);
  refused({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 5, answers: [{ id: 'a', decision: 'merge' }] }, /decision/);
  refused({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 5, answers: [{ id: '', decision: 'fix' }] }, /empty/);
  refused({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 5, answers: 'fix' }, /answers/);
  // The longest id the office gives an item (shared/kanban/prcomments.ts PR_COMMENT_ID_MAX) is one the answers may name.
  assert.equal((good({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 5, answers: [{ id: `${'x'.repeat(198)}#2`, decision: 'fix' }] }) as { answers: { id: string }[] }).answers[0]!.id.length, 200);
  refused({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 5, answers: [{ id: 'x'.repeat(201), decision: 'fix' }] }, /id/);
  refused({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 5, answers: [{ id: 'a', decision: 'fix' }, { id: 'a', decision: 'skip' }] }, /decided once/);
  refused({ t: 'kanban.pr.comments.send', taskId: 4, fetchedAt: 5, answers: [{ id: 'a', decision: 'custom', text: 'x'.repeat(4001) }] }, /too long/);
  assert.deepEqual(good({ t: 'kanban.project.prompt.set', project: 'web', id: 'kanban.pr.create', text: null }), { t: 'kanban.project.prompt.set', project: 'web', id: 'kanban.pr.create', text: null });
  assert.deepEqual(good({ t: 'kanban.issue.comment', project: 'web', issueKey: 'DEV-1', text: 'x', source: 'src-1' }), { t: 'kanban.issue.comment', project: 'web', issueKey: 'DEV-1', source: 'src-1', text: 'x' });
  assert.deepEqual(good({ t: 'kanban.issue.transitions', project: 'web', issueKey: 'DEV-1' }), { t: 'kanban.issue.transitions', project: 'web', issueKey: 'DEV-1' });
  for (const t of ['kanban.issue.transitions', 'kanban.issue.comments', 'kanban.issue.people']) assert.equal((good({ t, project: 'web', issueKey: 'DEV-1', source: 'a_b-9' }) as { source?: string }).source, 'a_b-9');
  refused({ t: 'kanban.issue.comments', project: 'web', issueKey: 'DEV-1', source: '../x' }, /issue source id/);
  refused({ t: 'kanban.issue.assign', project: 'web', issueKey: 'DEV-1', source: 'x'.repeat(41), to: null }, /issue source id/);
  refused({ t: 'kanban.issue.comments', project: 'web', issueKey: 'DEV-1', source: 5 }, /issue source id/);
  assert.deepEqual(good({ t: 'kanban.secrets.set', apiKey: 'k'.repeat(20) }), { t: 'kanban.secrets.set', apiKey: 'k'.repeat(20) });
  assert.deepEqual(good({ t: 'kanban.secrets.set', apiKey: null }), { t: 'kanban.secrets.set', apiKey: null });
  assert.deepEqual(good({ t: 'kanban.secrets.jira.set', name: ' Acme ', site: 'https://acme.atlassian.net/', email: ' a@b.fi ', token: ' t ' }), { t: 'kanban.secrets.jira.set', name: 'Acme', site: 'acme.atlassian.net', email: 'a@b.fi', token: 't' });
  assert.deepEqual(good({ t: 'kanban.secrets.jira.set', id: 'jc-1', name: '', site: 'acme.atlassian.net' }), { t: 'kanban.secrets.jira.set', id: 'jc-1', name: '', site: 'acme.atlassian.net' });
  assert.deepEqual(good({ t: 'kanban.secrets.jira.remove', id: 'jc-1' }), { t: 'kanban.secrets.jira.remove', id: 'jc-1' });
  assert.deepEqual(good({ t: 'kanban.secrets.jira.test', id: 'jira' }), { t: 'kanban.secrets.jira.test', id: 'jira' });
  assert.deepEqual(good({ t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'acme/web', number: 1 }, { repo: 'ACME/web', number: 1 }, { repo: 'acme/api', number: 2 }] }), { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'acme/web', number: 1 }, { repo: 'acme/api', number: 2 }] });
  // An old browser tab may still send a taskId with a review: it is dropped, never refused.
  assert.deepEqual(good({ t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'acme/web', number: 1 }], taskId: 3, post: true }), { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'acme/web', number: 1 }], post: true });
  assert.deepEqual(good({ t: 'kanban.pr.brief', project: 'web', prs: [{ repo: 'acme/web', number: 1 }], taskId: 3 }), { t: 'kanban.pr.brief', project: 'web', prs: [{ repo: 'acme/web', number: 1 }], taskId: 3 });
  assert.deepEqual(good({ t: 'kanban.pr.bundle', project: 'web', branch: 'gh-1/x' }), { t: 'kanban.pr.bundle', project: 'web', branch: 'gh-1/x' });
  assert.deepEqual(good({ t: 'kanban.pr.owner', project: 'web', repo: 'acme/web', number: 7 }), { t: 'kanban.pr.owner', project: 'web', repo: 'acme/web', number: 7 });
  // Repositories on Azure DevOps and Bitbucket go by the office's qualified names.
  assert.deepEqual(good({ t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'azure:contoso/My Web/api', number: 3 }, { repo: 'bitbucket:acme/ui', number: 3 }] }), { t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'azure:contoso/My Web/api', number: 3 }, { repo: 'bitbucket:acme/ui', number: 3 }] });
  assert.deepEqual(good({ t: 'kanban.pr.owner', project: 'web', repo: 'bitbucket:acme/ui', number: 7 }), { t: 'kanban.pr.owner', project: 'web', repo: 'bitbucket:acme/ui', number: 7 });
  assert.deepEqual(good({ t: 'kanban.pr.find', project: 'web', taskId: 4, rid: 'r' }), { t: 'kanban.pr.find', project: 'web', taskId: 4, rid: 'r' });
  assert.deepEqual(good({ t: 'kanban.pr.link', project: 'web', taskId: 4, prs: [{ repo: 'acme/web', number: 1 }, { repo: 'ACME/web', number: 1 }] }), { t: 'kanban.pr.link', project: 'web', taskId: 4, prs: [{ repo: 'acme/web', number: 1 }] });
  assert.deepEqual(good({ t: 'kanban.pr.unlink', project: 'web', taskId: 4, repo: 'bitbucket:acme/ui', number: 3 }), { t: 'kanban.pr.unlink', project: 'web', taskId: 4, repo: 'bitbucket:acme/ui', number: 3 });
  assert.deepEqual(good({ t: 'kanban.pr.unlink', project: 'web', taskId: 4, repoId: 'web', number: 3 }), { t: 'kanban.pr.unlink', project: 'web', taskId: 4, repoId: 'web', number: 3 });
  assert.deepEqual(good({ t: 'kanban.pr.unlink', project: 'web', taskId: 4, repoId: 'api', repo: 'acme/api', number: 3 }), { t: 'kanban.pr.unlink', project: 'web', taskId: 4, repoId: 'api', repo: 'acme/api', number: 3 });
  const prs = (n: number) => Array.from({ length: n }, (_, i) => ({ repo: 'acme/web', number: i + 1 }));
  assert.equal((good({ t: 'kanban.pr.link', project: 'web', taskId: 4, prs: prs(20) }) as { prs: unknown[] }).prs.length, 20);
  refused({ t: 'kanban.pr.link', project: 'web', taskId: 4, prs: prs(21) }, /prs/);
  refused({ t: 'kanban.pr.unlink', project: 'web', taskId: 4, number: 3 }, /repoId or repo/);
  refused({ t: 'kanban.pr.unlink', project: 'web', taskId: 4, repoId: 'Bad Id!', number: 3 }, /repository id/);
  assert.deepEqual(good({ t: 'kanban.issue.get', project: 'web', issueKey: ' UYT-1 ', source: 'jira', fresh: true }), { t: 'kanban.issue.get', project: 'web', issueKey: 'UYT-1', source: 'jira', fresh: true });
  assert.deepEqual(good({ t: 'kanban.issue.get', project: 'web', issueKey: 'UYT-1' }), { t: 'kanban.issue.get', project: 'web', issueKey: 'UYT-1' });
  assert.deepEqual(good({ t: 'kanban.issues.draft', project: 'web', issueKey: ' UYT-1 ' }), { t: 'kanban.issues.draft', project: 'web', issueKey: 'UYT-1' });
  assert.deepEqual(good({ t: 'kanban.project.repos.set', project: 'web', repos: [{ id: 'web', name: 'Web', dir: '/w', primary: true, kind: 'git', remote: 'acme/web' }] }), {
    t: 'kanban.project.repos.set',
    project: 'web',
    repos: [{ id: 'web', name: 'Web', dir: '/w', primary: true, kind: 'git', remote: 'acme/web' }],
  });
  assert.deepEqual(good({ t: 'kanban.project.rename', project: 'web', name: '  Shop  ' }), { t: 'kanban.project.rename', project: 'web', name: 'Shop' });
  // Every type the protocol has is known to the validator.
  for (const t of ['kanban.unsubscribe', 'kanban.settings.get', 'kanban.meta.get', 'kanban.skills.list', 'kanban.skills.sync']) assert.deepEqual(good({ t }), { t });
  assert.deepEqual(good({ t: 'kanban.project.repo.clone', project: 'web', remote: 'acme/api', name: ' API ' }), { t: 'kanban.project.repo.clone', project: 'web', remote: 'acme/api', name: 'API' });
  // A task started at a desk: a desk or bean bag, never a board agent's kiosk or a meeting chair.
  assert.deepEqual(good({ t: 'kanban.task.start', id: 2, deskId: 'desk-3', x: 1 }), { t: 'kanban.task.start', id: 2, deskId: 'desk-3' });
  assert.deepEqual(good({ t: 'kanban.task.create', task: { project: 'web', title: 'x' }, start: true, deskId: 'beanbag-1' }), { t: 'kanban.task.create', task: { project: 'web', title: 'x' }, start: true, deskId: 'beanbag-1' });
  for (const deskId of ['station-issues', 'meeting-1', 'desk-999', 7, '']) {
    refused({ t: 'kanban.task.start', id: 2, deskId }, /deskId must be a desk/);
    refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x' }, deskId }, /deskId must be a desk/);
  }
  // `once`: the browser's key for one creation, on both creating messages; absent means no field.
  const task = { project: 'web', title: 'x' };
  assert.deepEqual(good({ t: 'kanban.task.create', task, once: 'abcd-1234_XY' }), { t: 'kanban.task.create', task, once: 'abcd-1234_XY' });
  assert.deepEqual(good({ t: 'kanban.issues.createTask', project: 'web', issueKey: 'gh:o/w#1', once: 'abcd-1234_XY' }), { t: 'kanban.issues.createTask', project: 'web', issueKey: 'gh:o/w#1', once: 'abcd-1234_XY' });
  assert.equal('once' in good({ t: 'kanban.task.create', task }), false);
  assert.equal('once' in good({ t: 'kanban.issues.createTask', project: 'web', issueKey: 'gh:o/w#1' }), false);
  for (const once of ['short', 'has space 123', 'x'.repeat(65), 7, '', null]) {
    refused({ t: 'kanban.task.create', task, once }, /once must be a request key/);
    refused({ t: 'kanban.issues.createTask', project: 'web', issueKey: 'gh:o/w#1', once }, /once must be a request key/);
  }
  assert.deepEqual(good({ t: 'kanban.env.run', task: 4, script: 'api', x: 1 }), { t: 'kanban.env.run', task: 4, script: 'api' });
  assert.deepEqual(good({ t: 'kanban.env.log', task: 4, script: 'api' }), { t: 'kanban.env.log', task: 4, script: 'api', from: 0 });
  refused({ t: 'kanban.env.run', task: 4, script: '../x' }, /script/);
  assert.deepEqual(good({ t: 'kanban.env.release', task: 4, x: 1 }), { t: 'kanban.env.release', task: 4 });
  assert.deepEqual(good({ t: 'kanban.env.cleanup', task: 4, script: 'x' }), { t: 'kanban.env.cleanup', task: 4 });
  assert.equal(KANBAN_CLIENT_TYPES.size, 76);
});

test("the primary repository's id is its floor's, up to 40 characters, and repoIds take it", () => {
  const floorId = 'a-rather-long-project-name-for-a-floor-1'; // 40 characters, like Building.newDef can make
  assert.equal(floorId.length, 40);
  const m = good({ t: 'kanban.task.create', task: { project: floorId, title: 'x', repoIds: [floorId, 'api'] } });
  assert.deepEqual(m.t === 'kanban.task.create' && m.task.repoIds, [floorId, 'api']);
  assert.ok(good({ t: 'kanban.task.update', id: 1, patch: { repoIds: [floorId] } }));
  assert.ok(good({ t: 'kanban.project.repos.set', project: floorId, repos: [{ id: floorId, name: 'x', dir: '/x', primary: true }] }));
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', repoIds: ['a'.repeat(41)] } }, /repository ids/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', repoIds: ['Web'] } }, /repository ids/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', repoIds: [] } }, /at least one/);
});

test('bad messages are refused with a reason, and their rid is still found for the answer', () => {
  refused({ t: 'move' }, /Not a kanban message/);
  refused({ t: 'kanban.nope' }, /Unknown kanban message/);
  refused({ t: 'kanban.snapshot', project: null, rid: 'x'.repeat(65) }, /rid must be/);
  refused({ t: 'kanban.snapshot', project: null, rid: 5 }, /rid must be/);
  refused({ t: 'kanban.subscribe', project: 'Web Site' }, /floor id/);
  refused({ t: 'kanban.task.get', id: -1 }, /task number/);
  refused({ t: 'kanban.task.get', id: 1.5 }, /task number/);
  refused({ t: 'kanban.task.get', id: '1' }, /task number/);
  refused({ t: 'kanban.task.get', id: 1, comments: 5000 }, /comments must be/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: '   ' } }, /title can't be empty/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x'.repeat(KANBAN_LIMITS.title + 1) } }, /too long/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', tool: 'copilot' } }, /tool must be one of/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', model: '--yolo' } }, /model must be/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', ticketUrl: 'javascript:alert(1)' } }, /http\(s\) URL/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', review: { rounds: 11 } } }, /rounds must be/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', attachmentIds: ['../../etc/passwd'] } }, /attachment ids/);
  refused({ t: 'kanban.task.create', task: { project: 'web', title: 'x', tags: Array(KANBAN_LIMITS.tags + 1).fill('t') } }, /at most/);
  refused({ t: 'kanban.task.update', id: 1, patch: {} }, /Nothing to change/);
  refused({ t: 'kanban.task.update', id: 1, patch: { unknown: 1 } }, /Nothing to change/);
  refused({ t: 'kanban.task.move', id: 1, to: 'later' }, /to must be one of/);
  refused({ t: 'kanban.comment.add', id: 1, text: '  ' }, /comment can't be empty/);
  refused({ t: 'kanban.plan.requestChanges', id: 1, text: 'x', attachmentIds: ['../x'] }, /attachment ids/);
  refused({ t: 'kanban.task.continue', id: 1, attachmentIds: ['../x'] }, /attachment ids/);
  refused({ t: 'kanban.task.pr', id: 1, mode: 'merge' }, /mode must be/);
  refused({ t: 'kanban.settings.set', settings: [] }, /must be an object/);
  refused({ t: 'kanban.settings.set', settings: { x: 'y'.repeat(KANBAN_LIMITS.settingsJson) } }, /too big/);
  refused({ t: 'kanban.project.prompt.set', project: 'web', id: 'issue.work', text: 'x' }, /kanban prompt id/);
  refused({ t: 'kanban.secrets.set' }, /Nothing to change/);
  refused({ t: 'kanban.secrets.set', apiKey: 'short' }, /at least 16/);
  refused({ t: 'kanban.secrets.set', jira: { site: 'acme.atlassian.net', email: 'a', token: 'b' } }, /Nothing to change/);
  refused({ t: 'kanban.secrets.jira.set', name: 'x', site: 'evil.com/x', email: 'a', token: 'b' }, /host name/);
  refused({ t: 'kanban.secrets.jira.set', name: 'x', site: 'acme.atlassian.net' }, /needs the e-mail and the API token/);
  refused({ t: 'kanban.secrets.jira.set', name: 'x', site: 'acme.atlassian.net', email: 'a' }, /needs the e-mail and the API token/);
  refused({ t: 'kanban.secrets.jira.set', id: '../x', name: 'x', site: 'acme.atlassian.net' }, /Jira connection id/);
  refused({ t: 'kanban.secrets.jira.remove', id: 'a b' }, /Jira connection id/);
  refused({ t: 'kanban.secrets.jira.test' }, /Jira connection id/);
  refused({ t: 'kanban.pr.review', project: 'web', prs: [] }, /at least one/);
  refused({ t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'nope', number: 1 }] }, /owner\/name/);
  refused({ t: 'kanban.pr.review', project: 'web', prs: [{ repo: 'azure:only/two', number: 1 }] }, /azure:org\/project\/repo/);
  refused({ t: 'kanban.pr.find', project: 'web' }, /taskId/);
  refused({ t: 'kanban.pr.find', project: 'web', taskId: 0 }, /taskId/);
  refused({ t: 'kanban.pr.link', project: 'web', taskId: 4, prs: [] }, /at least one/);
  refused({ t: 'kanban.pr.link', project: 'web', taskId: 4, prs: [{ repo: 'nope', number: 1 }] }, /owner\/name/);
  refused({ t: 'kanban.pr.unlink', project: 'web', taskId: 4, repo: 'acme/web', number: 0 }, /needs its number/);
  refused({ t: 'kanban.pr.unlink', project: 'web', repo: 'acme/web', number: 1 }, /taskId/);
  refused({ t: 'kanban.issue.get', project: 'web', issueKey: 'UYT-1', fresh: 'yes' }, /fresh must be true or false/);
  refused({ t: 'kanban.issue.get', project: 'web', issueKey: 'UYT-1', source: 'bad source!' }, /issue source id/);
  refused({ t: 'kanban.pr.owner', project: 'web', repo: 'gitlab:a/b', number: 7 }, /owner\/name/);
  refused({ t: 'kanban.pr.bundle', project: 'web', branch: 'a', ticket: 'b' }, /exactly one/);
  refused({ t: 'kanban.pr.owner', project: 'web', repo: 'web', number: 7 }, /owner\/name/);
  refused({ t: 'kanban.pr.owner', project: 'web', repo: 'acme/web', number: 0 }, /needs its number/);
  refused({ t: 'kanban.pr.owner', project: 'web', number: 7 }, /owner\/name/);
  refused({ t: 'kanban.pr.owner', project: 'web', repo: 'acme/web', number: '7' }, /needs its number/);
  refused({ t: 'kanban.pr.owner', project: 'web', repo: 'acme/web', number: 1.5 }, /needs its number/);
  refused({ t: 'kanban.pr.owner', project: 7, repo: 'acme/web', number: 7 }, /floor id/);
  refused({ t: 'kanban.project.repos.set', project: 'web', repos: [{ id: 'Bad Id', name: 'x', dir: '/x' }] }, /needs an id/);
  refused({ t: 'kanban.project.rename', project: 'web' }, /name/i);
  refused({ t: 'kanban.project.rename', project: 'web', name: '   ' }, /name/i);
  refused({ t: 'kanban.project.rename', project: 'web', name: 'x'.repeat(101) }, /name/i);
  assert.equal(ridOf({ t: 'kanban.task.get', id: 'x', rid: 'r9' }), 'r9');
  assert.equal(ridOf({ rid: '' }), undefined);
  assert.equal(ridOf(null), undefined);
  assert.equal(isKanbanMsg({ t: 'kanban.x' }), true);
  assert.equal(isKanbanMsg({ t: 'move' }), false);
  assert.equal(isKanbanMsg('kanban.x'), false);
});

test("the validator's limits fit what the rest of the kanban makes", () => {
  // A project's settings full to the brim still fit in one message.
  const texts = 4 * INSTRUCTIONS_MAX + KANBAN_PROMPT_IDS.length * PROMPT_MAX;
  const full = { branchInstructions: 'x'.repeat(INSTRUCTIONS_MAX), generalInstructions: 'x'.repeat(INSTRUCTIONS_MAX), testingInstructions: 'x'.repeat(INSTRUCTIONS_MAX), prReviewInstructions: 'x'.repeat(INSTRUCTIONS_MAX), prompts: Object.fromEntries(KANBAN_PROMPT_IDS.map((id) => [id, 'y\n'.repeat(PROMPT_MAX / 2)])) };
  assert.ok(JSON.stringify(full).length > texts);
  assert.ok(good({ t: 'kanban.project.settings.set', project: 'web', settings: full }));
  assert.ok(KANBAN_LIMITS.settingsJson < 2 * 1024 * 1024, "under the office's WebSocket message limit");
  // Every kanban prompt id passes the id check; a prompt as long as the office allows passes.
  for (const id of KANBAN_PROMPT_IDS) assert.ok(good({ t: 'kanban.project.prompt.set', project: 'web', id, text: 'x' }), id);
  assert.equal(KANBAN_LIMITS.promptText, PROMPT_MAX);
  assert.ok(good({ t: 'kanban.project.prompt.set', project: 'web', id: 'kanban.plan', text: 'x'.repeat(PROMPT_MAX) }));
  // A project's repositories: the primary plus MAX_REPOS others.
  const repos = Array.from({ length: MAX_REPOS + 1 }, (_, i) => ({ id: `r${i}`, name: `r${i}`, dir: `/r${i}`, primary: i === 0 }));
  assert.ok(good({ t: 'kanban.project.repos.set', project: 'web', repos }));
  assert.ok(good({ t: 'kanban.task.create', task: { project: 'web', title: 'x', repoIds: repos.map((r) => r.id) } }));
  // A remote as the office keeps it (owner/name) or as people paste it (a URL).
  assert.ok(good({ t: 'kanban.project.repos.set', project: 'web', repos: [{ id: 'web', name: 'w', dir: '/w', primary: true, remote: `https://github.com/${'o'.repeat(39)}/${'n'.repeat(100)}.git` }] }));
  // Ticket keys as the issue sources make them, for repositories as long as GitHub names go.
  const key = `gh:${'o'.repeat(100)}/${'n'.repeat(100)}#123456`;
  assert.ok(good({ t: 'kanban.task.create', task: { project: 'web', title: 'x', ticket: key } }));
  assert.ok(good({ t: 'kanban.issues.createTask', project: 'web', issueKey: key }));
  assert.ok(good({ t: 'kanban.pr.bundle', project: 'web', ticket: key }));
  // Model ids the adapters take.
  for (const model of ['opus', 'sonnet[1m]', 'claude-opus-4-5-20251101', 'gpt-5.1-codex-max', 'openai/gpt-5', 'gemini-4-hydrogen-low']) assert.ok(good({ t: 'kanban.task.create', task: { project: 'web', title: 'x', model } }), model);
  assert.equal((good({ t: 'kanban.task.create', task: { project: 'web', title: 'x', tool: 'antigravity' } }) as { task: { tool?: string } }).task.tool, 'antigravity');
});

test('the VS Code requests take a task number or a worker id', () => {
  assert.deepEqual(good({ t: 'kanban.task.vscode', id: 4, rid: 'r1' }), { t: 'kanban.task.vscode', id: 4, rid: 'r1' });
  assert.deepEqual(good({ t: 'kanban.worker.vscode', workerId: 'w-1' }), { t: 'kanban.worker.vscode', workerId: 'w-1' });
  refused({ t: 'kanban.task.vscode', id: 0 }, /task number/);
  refused({ t: 'kanban.task.vscode', id: '4' }, /task number/);
  refused({ t: 'kanban.worker.vscode' }, /workerId/);
  refused({ t: 'kanban.worker.vscode', workerId: 5 }, /workerId/);
});

test('the issue actions are keyed by issue and checked field by field', () => {
  const base = { project: 'web', issueKey: 'UYT-12' };
  assert.deepEqual(good({ t: 'kanban.issue.transitions', ...base, rid: 'r1' }), { t: 'kanban.issue.transitions', ...base, rid: 'r1' });
  assert.deepEqual(good({ t: 'kanban.issue.comments', ...base }), { t: 'kanban.issue.comments', ...base });
  assert.deepEqual(good({ t: 'kanban.issue.children', ...base, source: 'j_1', rid: 'r2' }), { t: 'kanban.issue.children', ...base, source: 'j_1', rid: 'r2' });
  refused({ t: 'kanban.issue.children', ...base, source: '../x' }, /issue source id/);
  refused({ t: 'kanban.issue.children', project: 'Web!', issueKey: 'A-1' }, /floor id/);
  refused({ t: 'kanban.issue.children', project: 'web' }, /issueKey/);
  for (const transitionId of ['31', 'p:PVT_a1:PVTI_b2:PVTSSF_c3:f75ad846', 'gh:close:not_planned', 'gh:reopen']) assert.ok(good({ t: 'kanban.issue.transition', ...base, transitionId }), transitionId);
  refused({ t: 'kanban.issue.transition', ...base, transitionId: 'a b' }, /transitionId/);
  refused({ t: 'kanban.issue.transition', ...base, transitionId: 'x'.repeat(501) }, /transitionId/);
  refused({ t: 'kanban.issue.transition', ...base }, /transitionId/);
  // A comment: text, not empty, as long as a task's comment.
  assert.ok(good({ t: 'kanban.issue.comment', ...base, text: 'x'.repeat(KANBAN_LIMITS.comment) }));
  refused({ t: 'kanban.issue.comment', ...base, text: '  ' }, /empty/);
  refused({ t: 'kanban.issue.comment', ...base, text: 'x'.repeat(KANBAN_LIMITS.comment + 1) }, /too long/);
  // The people search is optional and short.
  assert.deepEqual(good({ t: 'kanban.issue.people', ...base, query: ' ma ' }), { t: 'kanban.issue.people', ...base, query: 'ma' });
  assert.deepEqual(good({ t: 'kanban.issue.people', ...base }), { t: 'kanban.issue.people', ...base });
  refused({ t: 'kanban.issue.people', ...base, query: 'x'.repeat(101) }, /too long/);
  // Assigning: me, a person's id, or nobody.
  assert.deepEqual(good({ t: 'kanban.issue.assign', ...base, to: { me: true } }), { t: 'kanban.issue.assign', ...base, to: { me: true } });
  assert.deepEqual(good({ t: 'kanban.issue.assign', ...base, to: { id: '712020:ab-cd' } }), { t: 'kanban.issue.assign', ...base, to: { id: '712020:ab-cd' } });
  assert.deepEqual(good({ t: 'kanban.issue.assign', ...base, to: null }), { t: 'kanban.issue.assign', ...base, to: null });
  assert.deepEqual(good({ t: 'kanban.issue.assign', ...base, to: { id: '71:a', name: ' Maija M ' } }), { t: 'kanban.issue.assign', ...base, to: { id: '71:a', name: 'Maija M' } });
  assert.deepEqual(good({ t: 'kanban.issue.assign', ...base, to: { id: '71:a', name: ' ' } }), { t: 'kanban.issue.assign', ...base, to: { id: '71:a' } });
  refused({ t: 'kanban.issue.assign', ...base, to: { id: '71:a', name: 'x'.repeat(201) } }, /too long/);
  refused({ t: 'kanban.issue.assign', ...base }, /to must be/);
  refused({ t: 'kanban.issue.assign', ...base, to: { me: false } }, /person id/);
  refused({ t: 'kanban.issue.assign', ...base, to: { id: 'a b' } }, /person id/);
  refused({ t: 'kanban.issue.assign', ...base, to: { id: 'x'.repeat(201) } }, /person id/);
  // The key and the project are checked on every one.
  refused({ t: 'kanban.issue.comments', project: 'Web!', issueKey: 'A-1' }, /floor id/);
  refused({ t: 'kanban.issue.comments', project: 'web', issueKey: 'x'.repeat(401) }, /too long/);
  refused({ t: 'kanban.issue.comments', project: 'web' }, /issueKey/);
});

test('kanban.issues.createTask takes the form fields as an optional task', () => {
  const base = { t: 'kanban.issues.createTask', project: 'web', issueKey: 'UYT-1' };
  assert.deepEqual(good(base), base);
  assert.deepEqual(good({ ...base, start: true, deskId: 'desk-3' }), { ...base, start: true, deskId: 'desk-3' });
  const task = { description: 'More', type: 'investigate', repoIds: ['api'], tool: 'codex', goal: ' Done when ', review: { rounds: 2 }, tags: ['a'], usePlan: false, useReview: true, attachmentIds: ['a'.repeat(16)] };
  assert.deepEqual(good({ ...base, task }), { ...base, task: { ...task, goal: 'Done when' } });
  // The title is optional and trimmed; an empty one is left out.
  assert.deepEqual(good({ ...base, task: { title: '  Mine  ' } }), { ...base, task: { title: 'Mine' } });
  assert.deepEqual(good({ ...base, task: { title: '   ' } }), { ...base, task: {} });
  assert.deepEqual(good({ ...base, task: {} }), { ...base, task: {} });
  // The issue decides these: they never come through.
  assert.deepEqual(good({ ...base, task: { project: 'other', ticket: 'X-9', ticketUrl: 'https://x.test/9', type: 'investigate' } }), { ...base, task: { type: 'investigate' } });
  for (const task of [
    { title: 'x'.repeat(KANBAN_LIMITS.title + 1) },
    { description: 'x'.repeat(KANBAN_LIMITS.description + 1) },
    { type: 'nonsense' },
    { repoIds: ['Bad Id!'] },
    { repoIds: [] },
    'text',
  ]) assert.equal(typeof parse({ ...base, task }), 'string', JSON.stringify(task));
});
