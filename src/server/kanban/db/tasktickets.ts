// The issues a task links to: `task_tickets`, one row per issue with its position (0 = the primary one). This file is the
// only writer of the list AND of its mirror in tasks.ticket / tasks.ticket_url (the primary), so the two cannot differ.

import type Database from 'better-sqlite3';
import { normalizeTickets, type TaskTicket } from '../../../shared/kanban/tickets.js';

interface Row { task_id: number; ticket: string; ticket_url: string | null }
const toTicket = (r: Row): TaskTicket => ({ key: r.ticket, ...(r.ticket_url ? { url: r.ticket_url } : {}) });

/** A task's issues, the primary first. */
export function listTaskTickets(db: Database.Database, taskId: number): TaskTicket[] {
  return (db.prepare('SELECT task_id, ticket, ticket_url FROM task_tickets WHERE task_id = ? ORDER BY pos').all(taskId) as Row[]).map(toTicket);
}

/** The issues of the given tasks (every task when `ids` is left out; a long list may bring more than asked), by task id; a task with none has no entry. */
export function ticketsByTask(db: Database.Database, ids?: number[]): Map<number, TaskTicket[]> {
  // A long id list is not worth binding one by one: read them all.
  const rows = (ids && ids.length <= 500
    ? ids.length ? db.prepare(`SELECT task_id, ticket, ticket_url FROM task_tickets WHERE task_id IN (${ids.map(() => '?').join(',')}) ORDER BY task_id, pos`).all(...ids) : []
    : db.prepare('SELECT task_id, ticket, ticket_url FROM task_tickets ORDER BY task_id, pos').all()) as Row[];
  const out = new Map<number, TaskTicket[]>();
  for (const r of rows) out.set(r.task_id, [...(out.get(r.task_id) ?? []), toTicket(r)]);
  return out;
}

/** Replaces a task's issues (normalized) and mirrors the primary into the task's own columns. Returns the list as stored. */
export function setTaskTickets(db: Database.Database, taskId: number, list: readonly TaskTicket[]): TaskTicket[] {
  const tickets = normalizeTickets(list);
  db.transaction(() => {
    db.prepare('DELETE FROM task_tickets WHERE task_id = ?').run(taskId);
    const add = db.prepare('INSERT INTO task_tickets (task_id, pos, ticket, ticket_url) VALUES (?, ?, ?, ?)');
    tickets.forEach((t, i) => add.run(taskId, i, t.key, t.url ?? null));
    db.prepare('UPDATE tasks SET ticket = ?, ticket_url = ? WHERE id = ?').run(tickets[0]?.key ?? null, tickets[0]?.url ?? null, taskId);
  })();
  return tickets;
}

/** The project's tasks that link to an issue, in any position (letter case ignored), by task id. */
export function tasksOfTicket(db: Database.Database, project: string, key: string): number[] {
  return (db.prepare('SELECT t.id FROM tasks t JOIN task_tickets k ON k.task_id = t.id WHERE t.project = ? AND k.ticket = ? ORDER BY t.id').all(project, key) as { id: number }[]).map((r) => r.id);
}

/** Every issue linked in the project (any position) and the first task that links it, in the spelling stored. */
export function ticketTaskIds(db: Database.Database, project: string): Map<string, number> {
  const rows = db.prepare('SELECT k.ticket, t.id FROM tasks t JOIN task_tickets k ON k.task_id = t.id WHERE t.project = ? ORDER BY t.id, k.pos').all(project) as { ticket: string; id: number }[];
  const out = new Map<string, number>();
  const seen = new Set<string>();
  for (const r of rows) {
    const up = r.ticket.toUpperCase();
    if (seen.has(up)) continue;
    seen.add(up);
    out.set(r.ticket, r.id);
  }
  return out;
}

/** The project's tasks per issue key (upper-cased), every task of it, one issue's when `ticket` is given. */
export function ticketTasks(db: Database.Database, project: string, ticket?: string): Map<string, number[]> {
  const rows = (ticket === undefined
    ? db.prepare('SELECT k.ticket, t.id FROM tasks t JOIN task_tickets k ON k.task_id = t.id WHERE t.project = ? ORDER BY t.id').all(project)
    : db.prepare('SELECT k.ticket, t.id FROM tasks t JOIN task_tickets k ON k.task_id = t.id WHERE t.project = ? AND k.ticket = ? ORDER BY t.id').all(project, ticket)) as { ticket: string; id: number }[];
  const out = new Map<string, number[]>();
  for (const r of rows) out.set(r.ticket.toUpperCase(), [...(out.get(r.ticket.toUpperCase()) ?? []), r.id]);
  return out;
}
