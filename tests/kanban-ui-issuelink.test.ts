import test from 'node:test';
import assert from 'node:assert/strict';
import { added, asPrimary, canChangeIssue, issueKeyOf, removed, sameTickets, savedText, selectedTicket, ticketsPatch, typed } from '../src/client/kanban/issuelinkmodel.js';
import { parseKanbanClientMsg } from '../src/shared/kanban/protocol.js';
import { MAX_TASK_TICKETS, type TaskTicket } from '../src/shared/kanban/tickets.js';

const A: TaskTicket = { key: 'UYT-1', url: 'https://jira.example/browse/UYT-1' };
const B: TaskTicket = { key: 'gh:acme/web#12', url: 'https://github.com/acme/web/issues/12' };
const C: TaskTicket = { key: 'UYT-3' };
const full = Array.from({ length: MAX_TASK_TICKETS }, (_, i) => ({ key: `K-${i}` }));

test('a task’s issues can be changed at every status but the archive', () => {
  for (const status of ['todo', 'in_progress', 'waiting', 'review', 'on_hold', 'done']) assert.equal(canChangeIssue({ status }), true, status);
  assert.equal(canChangeIssue({ status: 'archived' }), false);
});

test('a picked issue is added last with its own link; a link that isn’t http(s) is left out', () => {
  assert.deepEqual(added([A], B), [A, B]);
  assert.deepEqual(added([], { key: 'UYT-1', url: 'javascript:alert(1)' }), [{ key: 'UYT-1' }]);
  assert.deepEqual(added([A], { key: 'UYT-9' }), [A, { key: 'UYT-9' }]);
});

test('an issue the task has already, in any letter case, and a twenty-first one are refused', () => {
  assert.match(added([A, B], { key: 'uyt-1' }) as string, /already this task’s issue/);
  assert.match(typed(' UYT-1 ', '', [A]) as string, /already this task’s issue/);
  assert.match(added(full, B) as string, /20 issues at most/);
  assert.match(typed('UYT-99', '', full) as string, /20 issues at most/);
});

test('a key typed by hand is trimmed and added last, with its link when it has one', () => {
  assert.deepEqual(typed('  UYT-7 ', '', [A]), [A, { key: 'UYT-7' }]);
  assert.deepEqual(typed('UYT-7', ' https://jira.example/browse/UYT-7 '), [{ key: 'UYT-7', url: 'https://jira.example/browse/UYT-7' }]);
});

test('what can’t be added is said instead: no key, a link that isn’t http(s), too long', () => {
  assert.match(typed('  ', 'https://x.example') as string, /key/);
  assert.match(typed('UYT-1', 'ftp://x.example') as string, /http\(s\) URL/);
  assert.match(typed('UYT-1', 'https://x.example/a b') as string, /http\(s\) URL/);
  assert.match(typed('K'.repeat(401), '') as string, /too long/);
});

test('unlinking takes one issue out (the next becomes the primary), and Make primary moves one to the front', () => {
  assert.deepEqual(removed([A, B, C], 'UYT-1'), [B, C]);
  assert.deepEqual(removed([A], 'uyt-1'), []);
  assert.deepEqual(removed([A, B], 'NOPE-1'), [A, B]);
  assert.deepEqual(asPrimary([A, B, C], 'UYT-3'), [C, A, B]);
  assert.deepEqual(asPrimary([A, B], 'UYT-1'), [A, B]);
  assert.deepEqual(asPrimary([A, B], 'NOPE-1'), [A, B]);
});

test('the tab shows the issue asked for while it is linked, else the primary', () => {
  assert.equal(selectedTicket([A, B, C], 'gh:acme/web#12'), B);
  assert.equal(selectedTicket([A, B, C], ''), A, 'a deep link opens on the primary');
  assert.equal(selectedTicket([A, C], 'gh:acme/web#12'), A, 'the one shown was unlinked');
  assert.equal(selectedTicket([], 'UYT-1'), undefined);
});

test('the same list is no change, and the toast names what was done', () => {
  assert.equal(sameTickets([A, B], [{ ...A }, { ...B }]), true);
  assert.equal(sameTickets([A, B], [B, A]), false, 'the order is the primary');
  assert.equal(sameTickets([A], [{ key: 'UYT-1' }]), false, 'a link changed');
  assert.equal(sameTickets([A], [A, B]), false);
  assert.equal(savedText('added', 'UYT-1'), 'Issue UYT-1 linked');
  assert.equal(savedText('removed', 'UYT-1'), 'Issue UYT-1 unlinked');
  assert.equal(savedText('primary', 'UYT-1'), 'UYT-1 is now the primary issue');
});

test('the office’s parser takes every patch the tab builds, and the patch carries only keys and links', () => {
  const lists = [added([A], B), typed('UYT-7', '', [A, B]), typed('UYT-8', 'https://jira.example/browse/UYT-8', []), removed([A, B], 'UYT-1'), removed([A], 'UYT-1'), asPrimary([A, B, C], 'UYT-3')];
  for (const list of lists) {
    assert.notEqual(typeof list, 'string');
    const patch = ticketsPatch(list as TaskTicket[]);
    const msg = parseKanbanClientMsg({ t: 'kanban.task.update', id: 1, patch });
    assert.deepEqual(msg && 'patch' in msg && msg.patch, patch);
  }
  assert.deepEqual(ticketsPatch([{ ...A, picked: true } as TaskTicket, C]), { tickets: [A, C] });
  assert.deepEqual(ticketsPatch([]), { tickets: [] }, 'an empty list unlinks everything');
});

test('the tab reads the issue again when the project or the selected issue changes, and for nothing else', () => {
  assert.equal(issueKeyOf('web', 'UYT-1'), issueKeyOf('web', 'UYT-1'));
  assert.notEqual(issueKeyOf('web', 'UYT-1'), issueKeyOf('web', 'UYT-2'));
  assert.notEqual(issueKeyOf('web', 'UYT-1'), issueKeyOf('api', 'UYT-1'));
  assert.equal(issueKeyOf('web', undefined), '', 'no issue, nothing to read');
  // Another issue added, or the selected one's link edited: the same key, so what is shown stays.
  assert.equal(issueKeyOf('web', selectedTicket([A], 'UYT-1')?.key), issueKeyOf('web', selectedTicket([{ key: 'UYT-1' }, B], 'UYT-1')?.key));
});
