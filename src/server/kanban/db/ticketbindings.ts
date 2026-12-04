// A task's server-verified binding to one of its Jira tickets: one row per (task, ticket) (the rows go with the task),
// replaced when that ticket is verified again. Kept apart from the task's event history, which is trimmed.
// The project's tasks per ticket live in tasktickets.ts (ticketTasks).

import type Database from 'better-sqlite3';

export interface TicketBindingRow { ticket: string; site: string; source?: string }

export function getTicketBinding(db: Database.Database, taskId: number, ticket: string): TicketBindingRow | undefined {
  const r = db.prepare('SELECT ticket, site, source FROM ticket_bindings WHERE task_id = ? AND ticket = ?').get(taskId, ticket) as { ticket: string; site: string; source: string | null } | undefined;
  return r && { ticket: r.ticket, site: r.site, ...(r.source ? { source: r.source } : {}) };
}

/** Stores the task's binding for `b.ticket` (letter case ignored), replacing the one it had. */
export function setTicketBinding(db: Database.Database, taskId: number, b: TicketBindingRow, at = Date.now()): void {
  db.prepare('INSERT INTO ticket_bindings (task_id, ticket, site, source, verified_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id, ticket) DO UPDATE SET ticket = excluded.ticket, site = excluded.site, source = excluded.source, verified_at = excluded.verified_at')
    .run(taskId, b.ticket, b.site, b.source ?? null, at);
}

export function deleteTicketBinding(db: Database.Database, taskId: number, ticket: string): void {
  db.prepare('DELETE FROM ticket_bindings WHERE task_id = ? AND ticket = ?').run(taskId, ticket);
}
