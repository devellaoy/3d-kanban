// The DOM-free part of changing a task's issues from its Issue tab (issuelink.ts) and the task form
// (create.ts): the list a pick, a key typed by hand, an unlink or "Make primary" leaves, which the tab
// sends whole with kanban.task.update (`tickets` replaces the list; the first is the primary issue).

import { KANBAN_LIMITS } from '../../shared/kanban/protocol.js';
import { MAX_TASK_TICKETS, sameTicket, type TaskTicket } from '../../shared/kanban/tickets.js';

/** The office takes only an http(s) link without spaces (`url` in shared/kanban/taskinput.ts). */
const LINK_RE = /^https?:\/\/\S+$/;

const has = (list: readonly TaskTicket[], key: string) => list.some((x) => sameTicket(x.key, key));
const FULL = `A task links to ${MAX_TASK_TICKETS} issues at most`;

/** A task's issues can be changed at any status but the archive (the office refuses it there). */
export const canChangeIssue = (task: { status: string }) => task.status !== 'archived';

/** The patch every change of the tab sends: the whole list, the primary first (`[]` unlinks all). */
export const ticketsPatch = (tickets: readonly TaskTicket[]): { tickets: TaskTicket[] } => ({ tickets: tickets.map((x) => (x.url ? { key: x.key, url: x.url } : { key: x.key })) });

/** The issue the tab shows: the one asked for while it is still linked, else the primary; undefined without issues. */
export const selectedTicket = <T extends TaskTicket>(list: readonly T[], wanted: string): T | undefined => list.find((x) => sameTicket(x.key, wanted)) ?? list[0];

/**
 * What the Issue tab shows, as a key: it reads the issue again only when this changes. The project and
 * the selected issue's key, never its link: a link-only edit, or a change to the other issues, leaves
 * the issue shown (and a comment being written under it) alone. Empty without an issue.
 */
export const issueKeyOf = (project: string, key: string | undefined) => (key ? `${project}\n${key}` : '');

/** An issue picked from the project's list, added last: its key and its own link. Or why it can't be. */
export function added<T extends TaskTicket>(list: readonly T[], issue: { key: string; url?: string }): (T | TaskTicket)[] | string {
  if (has(list, issue.key)) return `${issue.key} is already this task’s issue`;
  if (list.length >= MAX_TASK_TICKETS) return FULL;
  const url = issue.url?.trim() ?? '';
  return [...list, LINK_RE.test(url) ? { key: issue.key, url } : { key: issue.key }];
}

/** A key typed by hand with its optional link, added last, or the reason it can't be. */
export function typed<T extends TaskTicket>(key: string, link: string, list: readonly T[] = []): (T | TaskTicket)[] | string {
  const k = key.trim();
  const url = link.trim();
  if (!k) return 'Type the issue’s key';
  if (k.length > KANBAN_LIMITS.ticket) return `The key is too long (${KANBAN_LIMITS.ticket} characters at most)`;
  if (url && !LINK_RE.test(url)) return 'The link must be an http(s) URL';
  if (url.length > KANBAN_LIMITS.url) return `The link is too long (${KANBAN_LIMITS.url} characters at most)`;
  if (has(list, k)) return `${k} is already this task’s issue`;
  if (list.length >= MAX_TASK_TICKETS) return FULL;
  return [...list, url ? { key: k, url } : { key: k }];
}

/** Without the issue of that key; the next one is the primary when the first goes. */
export const removed = <T extends TaskTicket>(list: readonly T[], key: string): T[] => list.filter((x) => !sameTicket(x.key, key));

/** The issue of that key moved to the front; the list as it is when the key isn't in it. */
export function asPrimary<T extends TaskTicket>(list: readonly T[], key: string): T[] {
  const one = list.find((x) => sameTicket(x.key, key));
  return one ? [one, ...list.filter((x) => x !== one)] : [...list];
}

/** Whether two lists are the same issues with the same links in the same order (nothing to send). */
export const sameTickets = (a: readonly TaskTicket[], b: readonly TaskTicket[]) => a.length === b.length && a.every((x, i) => x.key === b[i].key && (x.url ?? '') === (b[i].url ?? ''));

/** What the toast says once the office has taken the change. */
export const savedText = (did: 'added' | 'removed' | 'primary', key: string) => (did === 'added' ? `Issue ${key} linked` : did === 'removed' ? `Issue ${key} unlinked` : `${key} is now the primary issue`);
