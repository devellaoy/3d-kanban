import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TASK_TICKETS, hasTicket, normalizeTickets, parseTickets, ticketDiff, ticketKeys, ticketsOf, withPrimary } from '../src/shared/kanban/tickets.js';
import { Bad } from '../src/shared/kanban/validate.js';

const k = (...keys: string[]) => keys.map((key) => ({ key }));

test('ticketsOf takes the list, else builds one from ticket and ticketUrl', () => {
  assert.deepEqual(ticketsOf(undefined), []);
  assert.deepEqual(ticketsOf({}), []);
  assert.deepEqual(ticketsOf({ ticket: 'A-1', ticketUrl: 'https://x.test/1' }), [{ key: 'A-1', url: 'https://x.test/1' }]);
  assert.deepEqual(ticketsOf({ ticket: 'A-1', tickets: k('B-2') }), k('B-2'));
  assert.deepEqual(ticketKeys({ tickets: k('B-2', 'C-3') }), ['B-2', 'C-3']);
});

test('normalizeTickets trims, drops empty and repeated keys (any case), keeps only http(s) links and caps the list', () => {
  assert.deepEqual(normalizeTickets([{ key: ' a-1 ', url: 'https://x.test' }, { key: 'A-1' }, { key: '  ' }, { key: 'B-2', url: 'ftp://nope' }]), [{ key: 'a-1', url: 'https://x.test' }, { key: 'B-2' }]);
  assert.equal(normalizeTickets(Array.from({ length: 30 }, (_, i) => ({ key: `K-${i}` }))).length, MAX_TASK_TICKETS);
});

test('ticketDiff goes by key, ignores letter case and order', () => {
  assert.deepEqual(ticketDiff({ tickets: k('A-1', 'B-2') }, { tickets: k('b-2', 'a-1') }), { added: [], removed: [] });
  assert.deepEqual(ticketDiff({ tickets: k('A-1', 'B-2') }, { tickets: k('B-2', 'C-3') }), { added: ['C-3'], removed: ['A-1'] });
  assert.deepEqual(ticketDiff({ ticket: 'A-1' }, undefined), { added: [], removed: ['A-1'] });
  assert.ok(hasTicket({ ticket: 'a-1' }, 'A-1'));
});

test('withPrimary: a key sets or replaces the primary, null removes it, a link alone changes its link', () => {
  const list = [{ key: 'A-1', url: 'https://x.test/1' }, ...k('B-2')];
  assert.deepEqual(withPrimary(list, 'C-3'), k('C-3', 'B-2'));
  assert.deepEqual(withPrimary(list, 'C-3', 'https://x.test/3'), [{ key: 'C-3', url: 'https://x.test/3' }, ...k('B-2')]);
  assert.deepEqual(withPrimary(list, 'b-2'), [{ key: 'b-2' }, { key: 'A-1', url: 'https://x.test/1' }], 'a key further down moves to the front');
  assert.deepEqual(withPrimary(list, 'A-1'), list, 'the same primary keeps its link');
  assert.deepEqual(withPrimary(list, null), k('B-2'));
  assert.deepEqual(withPrimary(list, undefined, null), k('A-1', 'B-2'));
  assert.deepEqual(withPrimary(list, undefined, 'https://x.test/new'), [{ key: 'A-1', url: 'https://x.test/new' }, ...k('B-2')]);
  assert.deepEqual(withPrimary([], 'A-1', 'https://x.test/1'), [{ key: 'A-1', url: 'https://x.test/1' }]);
  assert.deepEqual(withPrimary([], null), []);
});

test('parseTickets takes issues with a key and a link, and refuses the rest', () => {
  assert.deepEqual(parseTickets([{ key: ' A-1 ', url: 'https://x.test/1', junk: 1 }, { key: 'B-2' }]), [{ key: 'A-1', url: 'https://x.test/1' }, { key: 'B-2' }]);
  assert.deepEqual(parseTickets([]), []);
  assert.throws(() => parseTickets('A-1'), Bad);
  assert.throws(() => parseTickets(['A-1']), /key/);
  assert.throws(() => parseTickets([{ key: '' }]), /key/);
  assert.throws(() => parseTickets([{ key: 'A-1', url: 'javascript:alert(1)' }]), /http\(s\) URL/);
  assert.throws(() => parseTickets([{ key: 'x'.repeat(401) }]), /too long/);
  assert.throws(() => parseTickets(Array.from({ length: MAX_TASK_TICKETS + 1 }, (_, i) => ({ key: `K-${i}` }))), /at most/);
});
