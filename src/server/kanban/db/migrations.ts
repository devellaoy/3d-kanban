// The kanban database's schema, as numbered migrations (docs/kanban-architecture.md §5). The
// database's PRAGMA user_version is the number of the last one applied; each runs once, in a
// transaction, in order. Never edit a migration that has shipped: add the next one.

import type Database from 'better-sqlite3';

export interface Migration {
  version: number;
  name: string;
  up(db: Database.Database): void;
}

const INITIAL = `
-- A task: one unit of work on one project (a floor). Its id is global across projects and is
-- handed out from meta.next_task_id, so migrated tasks can keep the ids they had.
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'implement',
  status TEXT NOT NULL DEFAULT 'todo',
  ticket TEXT,
  ticket_url TEXT,
  phase TEXT,
  run_state TEXT NOT NULL DEFAULT 'idle',
  waiting_reason TEXT,
  waiting_text TEXT,
  review_round INTEGER NOT NULL DEFAULT 0,
  tool TEXT NOT NULL DEFAULT 'claude',
  model TEXT,
  effort TEXT,
  use_plan INTEGER NOT NULL DEFAULT 1,
  plan_approval TEXT NOT NULL DEFAULT 'auto',
  use_review INTEGER NOT NULL DEFAULT 1,
  goal TEXT,
  overrides TEXT NOT NULL DEFAULT '{}',
  session_id TEXT,
  reviewer_session_id TEXT,
  worker_id TEXT,
  reviewer_worker_id TEXT,
  branch TEXT,
  worktree TEXT,
  pending_messages TEXT NOT NULL DEFAULT '[]',
  retry_at INTEGER,
  retry_attempts INTEGER NOT NULL DEFAULT 0,
  flags TEXT NOT NULL DEFAULT '{}',
  tags TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  created_by TEXT NOT NULL DEFAULT '?',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  done_at INTEGER,
  archived_at INTEGER,
  legacy_source TEXT,
  legacy_id INTEGER,
  migrated_at INTEGER
);
CREATE INDEX tasks_project_status ON tasks(project, status);
CREATE INDEX tasks_status ON tasks(status);
CREATE INDEX tasks_retry ON tasks(retry_at) WHERE retry_at IS NOT NULL;
CREATE INDEX tasks_ticket ON tasks(project, ticket) WHERE ticket IS NOT NULL;
CREATE UNIQUE INDEX tasks_legacy ON tasks(legacy_source, legacy_id) WHERE legacy_source IS NOT NULL;

-- The subset of the project's repositories a task works in (none: all of them), and the branch
-- the agent made in each.
CREATE TABLE task_repos (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  PRIMARY KEY (task_id, repo_id)
);

CREATE TABLE comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author_kind TEXT NOT NULL,
  author_name TEXT NOT NULL,
  tool TEXT,
  kind TEXT NOT NULL DEFAULT 'message',
  text TEXT NOT NULL,
  run_id INTEGER,
  pending INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  legacy_id INTEGER
);
CREATE INDEX comments_task ON comments(task_id, id);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  phase TEXT NOT NULL,
  round INTEGER,
  role TEXT NOT NULL DEFAULT 'implementer',
  tool TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  session_id TEXT,
  worker_id TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  verdict TEXT,
  summary TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX runs_task ON runs(task_id, id);
CREATE INDEX runs_running ON runs(status) WHERE status = 'running';

CREATE TABLE plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  text TEXT NOT NULL,
  feedback TEXT,
  run_id INTEGER,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by TEXT,
  UNIQUE (task_id, version)
);

-- Uploaded files. task_id stays null until the file is attached (uploaded in the create dialog).
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  comment_id INTEGER REFERENCES comments(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  stored TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX attachments_task ON attachments(task_id);
CREATE INDEX attachments_comment ON attachments(comment_id);

-- A task's history, capped per task (see TASK_EVENTS_CAP).
CREATE TABLE task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data TEXT
);
CREATE INDEX task_events_task ON task_events(task_id, id);

CREATE TABLE pr_links (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL,
  repo TEXT,
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'OPEN',
  branch TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, repo_id, number)
);
CREATE INDEX pr_links_repo ON pr_links(repo, number);

-- What a migration brought in, by its old id, so running it again updates instead of duplicating.
CREATE TABLE legacy_map (
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  new_id TEXT NOT NULL,
  migrated_at INTEGER NOT NULL,
  PRIMARY KEY (source, kind, legacy_id)
);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO meta (key, value) VALUES ('next_task_id', '1');
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'initial schema', up: (db) => db.exec(INITIAL) },
  {
    version: 2,
    name: 'task desk, creator account and queued run',
    // desk_id: the desk its implementer is hired at (the one it was started at, else where it last sat).
    // created_by_account: whose sign-ins its drained, retried and swept hires run on. queued_run: the
    // run waiting for a desk or for room under the office's worker limit (JSON, see QueuedRun).
    up: (db) => db.exec(`ALTER TABLE tasks ADD COLUMN desk_id TEXT;
ALTER TABLE tasks ADD COLUMN created_by_account TEXT;
ALTER TABLE tasks ADD COLUMN queued_run TEXT;`),
  },
  {
    version: 3,
    name: 'task handoff fingerprint',
    // handoff_fingerprint: the workspace as the user last got it in the Review column (workspaceFingerprint),
    // so a comment's work that changes nothing since is not reviewed again.
    up: (db) => db.exec('ALTER TABLE tasks ADD COLUMN handoff_fingerprint TEXT;'),
  },
  {
    version: 4,
    name: 'task hold',
    // hold: why and since when a task is on hold, and the look of its implementer (JSON, see TaskHold).
    up: (db) => db.exec('ALTER TABLE tasks ADD COLUMN hold TEXT;'),
  },
  {
    version: 5,
    name: 'run prompted at',
    // prompted_at: when the office last gave the run its prompt (ms), so a restart still tells a prompt typed into the terminal from the office's own.
    up: (db) => db.exec('ALTER TABLE runs ADD COLUMN prompted_at INTEGER;'),
  },
  {
    version: 6,
    name: 'run held at',
    // held_at: when the run was held for background work it set off (ms; NULL when it isn't), so a full restart still knows its turn had not really ended.
    up: (db) => db.exec('ALTER TABLE runs ADD COLUMN held_at INTEGER;'),
  },
  {
    version: 7,
    name: 'run launch',
    // launch: the run's prompt kind and text as launched (JSON, a QueuedRun), until an agent has the prompt (NULL then), so a restart that
    // finds it still there carries the run on with that prompt, not a "carry on" for a turn the agent never began.
    up: (db) => db.exec('ALTER TABLE runs ADD COLUMN launch TEXT;'),
  },
  {
    version: 8,
    name: 'run typed comments',
    // typed: the comments typed into the running agent (JSON, see db/typed.ts), so a restart keeps tracking them or gives them back to the queue.
    up: (db) => db.exec('ALTER TABLE runs ADD COLUMN typed TEXT;'),
  },
  {
    version: 9,
    name: 'pr link review marks',
    // review: the PR's review decision (APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED) and unresolved: its unresolved review threads, as the PR board last had them (NULL: unknown).
    up: (db) => db.exec(`ALTER TABLE pr_links ADD COLUMN review TEXT;
ALTER TABLE pr_links ADD COLUMN unresolved INTEGER;`),
  },
  {
    version: 10,
    name: 'ticket bindings',
    // A task's server-verified binding to its Jira ticket (db/ticketbindings.ts), kept apart from the capped event history: one row per task.
    up: (db) => db.exec(`CREATE TABLE ticket_bindings (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  ticket TEXT NOT NULL,
  site TEXT NOT NULL,
  source TEXT,
  verified_at INTEGER NOT NULL
);`),
  },
  {
    version: 11,
    name: 'co-reviewers',
    // runs.seat: 0 for the main reviewer (and any run that is not a review), 1..4 for an additional reviewer; runs.panel: solo, co or combine (NULL: not a review of a panel);
    // tasks.co_reviewers: the additional reviewers' slots (JSON, a CoReviewer list; NULL when there are none).
    up: (db) => db.exec(`ALTER TABLE runs ADD COLUMN seat INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN panel TEXT;
ALTER TABLE tasks ADD COLUMN co_reviewers TEXT;`),
  },
  {
    version: 12,
    name: 'task tickets',
    // The issues a task links to (db/tasktickets.ts): pos 0 is the primary one, mirrored in tasks.ticket / ticket_url, which only tasktickets.ts writes.
    // ticket_bindings gets one row per (task, ticket) instead of one per task; keys compare without regard to letter case.
    up: (db) => db.exec(`CREATE TABLE task_tickets (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  pos INTEGER NOT NULL,
  ticket TEXT NOT NULL COLLATE NOCASE,
  ticket_url TEXT,
  PRIMARY KEY(task_id, ticket)
);
CREATE INDEX task_tickets_ticket ON task_tickets(ticket);
INSERT INTO task_tickets (task_id, pos, ticket, ticket_url) SELECT id, 0, trim(ticket), CASE WHEN ticket_url LIKE 'http://%' OR ticket_url LIKE 'https://%' THEN ticket_url END FROM tasks WHERE trim(ticket) <> '';
-- The mirror columns say what the list says (a blank ticket becomes NULL, a link that is none is dropped).
UPDATE tasks SET ticket = (SELECT ticket FROM task_tickets WHERE task_id = tasks.id), ticket_url = (SELECT ticket_url FROM task_tickets WHERE task_id = tasks.id) WHERE ticket IS NOT NULL OR ticket_url IS NOT NULL;
-- A completion event from before items were told apart (only \`id\`) gets the organization and project of the ticket the task had when it happened: the \`ticketWas\` of the first later \`edited\` event, else the current primary ticket.
-- It is stamped only when that ticket is the Azure Boards item of that number. The event history is capped per task, so a trimmed ticket change is not seen: that completion is then judged by the current ticket.
UPDATE task_events SET data = json_set(data, '$.org', substr(s.ticket, 4, instr(s.ticket, '/') - 4), '$.project', substr(s.ticket, instr(s.ticket, '/') + 1, instr(s.ticket, '#') - instr(s.ticket, '/') - 1))
  FROM (SELECT e.id AS event_id, COALESCE(
      (SELECT json_extract(l.data, '$.ticketWas') FROM task_events l WHERE l.task_id = e.task_id AND l.kind = 'edited' AND l.id > e.id AND json_valid(l.data) AND json_extract(l.data, '$.ticketWas') IS NOT NULL ORDER BY l.id LIMIT 1),
      (SELECT ticket FROM task_tickets WHERE task_id = e.task_id AND pos = 0)) AS ticket
    FROM task_events e WHERE e.kind = 'workitem.completed' AND json_valid(e.data) AND json_extract(e.data, '$.org') IS NULL) s
  WHERE s.event_id = task_events.id AND s.ticket LIKE 'ab:%/%#%' AND CAST(substr(s.ticket, instr(s.ticket, '#') + 1) AS INTEGER) = json_extract(task_events.data, '$.id');
CREATE TABLE ticket_bindings_new (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  ticket TEXT NOT NULL COLLATE NOCASE,
  site TEXT NOT NULL,
  source TEXT,
  verified_at INTEGER NOT NULL,
  PRIMARY KEY(task_id, ticket)
);
INSERT INTO ticket_bindings_new (task_id, ticket, site, source, verified_at) SELECT task_id, ticket, site, source, verified_at FROM ticket_bindings;
DROP TABLE ticket_bindings;
ALTER TABLE ticket_bindings_new RENAME TO ticket_bindings;`),
  },
];

/** The schema version this build expects. */
export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/**
 * Brings the database up to SCHEMA_VERSION. Refuses a database from a newer build rather than
 * guessing at a schema it doesn't know. Returns the migrations it applied.
 */
export function migrate(db: Database.Database, migrations: Migration[] = MIGRATIONS): number[] {
  const current = db.pragma('user_version', { simple: true }) as number;
  const latest = migrations.length ? migrations[migrations.length - 1].version : 0;
  if (current > latest) throw new Error(`The kanban database is at schema version ${current}, newer than this build knows (${latest}): upgrade 3d-kanban`);
  const applied: number[] = [];
  for (const m of migrations) {
    if (m.version <= current) continue;
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
    applied.push(m.version);
  }
  return applied;
}
