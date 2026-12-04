// The issues a task is linked to. A task links to several; the first is the primary one, and `ticket` / `ticketUrl`
// always mean it. A key is an issue key: `UYT-1415` (Jira), `gh:owner/repo#12`, `ghp:owner/3#PVTI_…` (GitHub
// Projects), `ab:org/project#n` (Azure Boards). DOM-free; imports only validate.ts.

import { KANBAN_LIMITS, bad, isObj, list, optText, url, type Obj } from './validate.js';

export interface TaskTicket { key: string; url?: string }

/** The most issues one task links to. */
export const MAX_TASK_TICKETS = 20;

/** The fields a task, its card and a task bundle carry for its issues. */
export interface TicketFields {
  /** The primary issue's key: tickets[0].key. */
  ticket?: string;
  ticketUrl?: string;
  /** Every linked issue, the primary first. */
  tickets?: TaskTicket[];
}

/** The refusal for a list that has more issues than a task may link. */
export const TOO_MANY_TICKETS = `A task links to ${MAX_TASK_TICKETS} issues at most`;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const httpUrl = (u: string | undefined) => (u && /^https?:\/\/\S+$/.test(u) ? u : undefined);

/** The linked issues: `tickets`, else built from `ticket` / `ticketUrl` (hand-built tasks, old payloads), else none. */
export function ticketsOf(t: TicketFields | undefined): TaskTicket[] {
  if (!t) return [];
  if (t.tickets) return t.tickets;
  return t.ticket ? [{ key: t.ticket, ...(t.ticketUrl ? { url: t.ticketUrl } : {}) }] : [];
}
export const ticketKeys = (t: TicketFields | undefined): string[] => ticketsOf(t).map((x) => x.key);

/** Trims keys, drops empty ones and repeats (any letter case; the first wins), keeps a link only when it is http(s), at most MAX_TASK_TICKETS. */
export function normalizeTickets(list: readonly TaskTicket[]): TaskTicket[] {
  const out: TaskTicket[] = [];
  for (const x of list) {
    const key = (x.key ?? '').trim();
    if (!key || out.some((o) => same(o.key, key))) continue;
    const u = httpUrl(x.url?.trim());
    out.push(u ? { key, url: u } : { key });
    if (out.length >= MAX_TASK_TICKETS) break;
  }
  return out;
}

/** Whether a list holds more distinct keys (letter case ignored) than a task may link: refuse it, as normalizeTickets would cut it silently. */
export const tooManyTickets = (list: readonly { key: string }[]): boolean => new Set(list.map((x) => x.key.trim().toLowerCase()).filter(Boolean)).size > MAX_TASK_TICKETS;

export const sameTicket = (a: string, b: string): boolean => same(a.trim(), b.trim());
export const hasTicket = (t: TicketFields | undefined, key: string): boolean => ticketsOf(t).some((x) => sameTicket(x.key, key));

/** What changed between two lists, by key (letter case ignored); a pure reorder changes nothing. */
export function ticketDiff(before: TicketFields | undefined, after: TicketFields | undefined): { added: string[]; removed: string[] } {
  const b = ticketsOf(before);
  const a = ticketsOf(after);
  return { added: a.filter((x) => !hasTicket({ tickets: b }, x.key)).map((x) => x.key), removed: b.filter((x) => !hasTicket({ tickets: a }, x.key)).map((x) => x.key) };
}

/**
 * The legacy single-issue fields on a list. A key sets or replaces the PRIMARY (the others stay; a key that is
 * already further down moves to the front); `null` removes the primary (the next one becomes it); a link alone
 * changes the primary's link. `undefined` leaves a field alone.
 */
export function withPrimary(current: readonly TaskTicket[], ticket: string | null | undefined, ticketUrl?: string | null): TaskTicket[] {
  let out = [...current];
  const key = ticket?.trim();
  if (ticket === null || (ticket !== undefined && !key)) return normalizeTickets(out.slice(1));
  if (key) {
    const old = out.find((x) => sameTicket(x.key, key));
    const prime: TaskTicket = { key, ...(old?.url ? { url: old.url } : {}) };
    // A new primary keeps no link of the issue it replaced; a link given with the key is its own.
    out = [prime, ...out.filter((x, i) => !(sameTicket(x.key, key) || (i === 0 && !old)))];
  }
  if (ticketUrl !== undefined && out.length) {
    const { url: _drop, ...head } = out[0];
    out[0] = ticketUrl ? { ...head, url: ticketUrl } : head;
  }
  return normalizeTickets(out);
}

/** Wire input: a list of `{ key, url? }`, at most MAX_TASK_TICKETS. */
export function parseTickets(v: unknown): TaskTicket[] {
  return list(v, 'tickets', MAX_TASK_TICKETS, (x) => {
    if (!isObj(x)) return bad('tickets must be issues with a key');
    const r = x as Obj;
    const key = optText(r.key, 'The ticket', KANBAN_LIMITS.ticket)?.trim();
    if (!key) return bad("A ticket needs a key");
    const u = url(r.url);
    return u ? { key, url: u } : { key };
  });
}
