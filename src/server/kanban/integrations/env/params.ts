// The variables every environment script gets, whoever runs it (an agent's call or a user's button): one
// pure function of plain inputs, and a helper that finds where an implementer's workspace is.

import path from 'node:path';
import type { FloorDef } from '../../../building.js';
import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { ticketKeys } from '../../../../shared/kanban/tickets.js';
import { taskRepos, workspaceDirs } from '../../engine/compose.js';
import { taskEnvDir, taskInfoFile } from './store.js';

/** A repository of the workspace: its id, the worktree (or folder) the script works in and the main checkout (to copy configs from). */
export interface EnvRepo {
  id: string;
  dir: string;
  mainDir: string;
}

/** Where a run happens: the folder it starts in (the primary worktree, or the workspace's root) and the repositories in it. */
export interface EnvWorkspace {
  dir: string;
  repos: EnvRepo[];
}

/** The folders of a workspace: its own and each repository's (what a setup prepares; see TaskEnvState.preparedDirs). */
export const wsDirs = (ws: EnvWorkspace): string[] => [...new Set([ws.dir, ...ws.repos.map((r) => r.dir)])];

/** The task fields the variables come from. */
export interface EnvTaskFields {
  id: number;
  project: string;
  ticket?: string;
  /** Every linked issue's key, the primary first. */
  tickets?: { key: string }[];
  branch?: string;
  phase?: string;
  /** Pull requests under review, `repoId#number`. */
  prs?: { repoId: string; number: number }[];
}

/** `UYT-1415` of task 535 -> `uyt_1415_535` (the ticket clipped to 20 characters, then the task's number, so two tasks never share a key); without a ticket the task's number. Only [a-z0-9_], so it fits a database name or a prefix. */
export function envKey(task: Pick<EnvTaskFields, 'id' | 'ticket'>): string {
  const slug = (task.ticket ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20).replace(/_+$/, '');
  return slug ? `${slug}_${task.id}` : String(task.id);
}

/** `my-repo` -> `MY_REPO`: every character that is not a letter or a digit becomes its own `_`, so two ids (letters, digits and dashes) never give one name (`api-main` and `api--main` stay apart). */
export const repoVar = (id: string): string => id.toUpperCase().replace(/[^A-Z0-9]/g, '_');

export interface EnvParamsInput {
  filesDir: string;
  task: EnvTaskFields;
  slot: number;
  workspace: EnvWorkspace;
  /** OFFICE_TASK_KEY as the environment was made with (TaskEnvState.key); the task's present one when left out. */
  key?: string;
}

/** The OFFICE_* variables of a run. Nothing secret in them: the browser shows them as they are. */
export function envParams(i: EnvParamsInput): Record<string, string> {
  const { task, workspace } = i;
  const out: Record<string, string> = {
    OFFICE_TASK_ID: String(task.id),
    OFFICE_TASK_TICKET: task.ticket ?? '',
    OFFICE_TASK_TICKETS: ticketKeys(task).join(','),
    OFFICE_TASK_KEY: i.key ?? envKey(task),
    OFFICE_ENV_SLOT: String(i.slot),
    OFFICE_PROJECT_ID: task.project,
    OFFICE_TASK_BRANCH: task.branch ?? '',
    OFFICE_TASK_PHASE: task.phase ?? '',
    OFFICE_WORKSPACE_DIR: workspace.dir,
    OFFICE_TASK_REPOS: workspace.repos.map((r) => r.id).join(','),
    OFFICE_TASK_PRS: (task.prs ?? []).map((p) => `${p.repoId}#${p.number}`).join(','),
    OFFICE_ENV_DIR: taskEnvDir(i.filesDir, task.id),
    OFFICE_ENV_INFO_FILE: taskInfoFile(i.filesDir, task.id),
  };
  for (const r of workspace.repos) {
    // Two names that never meet, whatever the repositories are called (`api` and `api-main` would with a suffix).
    out[`OFFICE_REPO_${repoVar(r.id)}_DIR`] = r.dir;
    out[`OFFICE_CHECKOUT_${repoVar(r.id)}_DIR`] = r.mainDir;
  }
  return out;
}

/** The task fields envParams needs, from a task row (what the review tasks have as pull requests too). */
export function taskFields(task: Pick<KanbanTask, 'id' | 'project' | 'ticket' | 'tickets' | 'branch' | 'phase' | 'prs'>): EnvTaskFields {
  return { id: task.id, project: task.project, ticket: task.ticket, tickets: task.tickets, branch: task.branch, phase: task.phase, prs: task.prs.map((p) => ({ repoId: p.repoId, number: p.number })) };
}

/**
 * The workspace of a task's implementer: its worktrees (the repositories' checkouts when it has none, as the
 * task's folders are before it starts). `dir` is the primary worktree, or the common folder of several.
 */
export function taskWorkspace(def: FloorDef, task: Pick<KanbanTask, 'repoIds' | 'workspace'>): EnvWorkspace {
  const repos = taskRepos(def, task);
  if (!task.workspace) return { dir: repos[0]?.dir ?? def.dir, repos: repos.map((r) => ({ id: r.id, dir: r.dir, mainDir: r.dir })) };
  const dirs = workspaceDirs(def.dir, def, task.workspace);
  const out: EnvRepo[] = [];
  for (const w of dirs) if (w.repo) out.push({ id: w.repo.id, dir: w.dir, mainDir: w.repo.dir });
  // Plain folders of the project are in the workspace as they are.
  for (const r of repos) if (!out.some((o) => o.id === r.id)) out.push({ id: r.id, dir: r.dir, mainDir: r.dir });
  // A multi-repository workspace is a folder holding the worktrees side by side: its root is their common parent.
  const primary = dirs[0].dir;
  const parent = path.dirname(primary);
  const root = dirs.length > 1 && dirs.every((d) => path.dirname(d.dir) === parent) ? parent : primary;
  return { dir: root, repos: out };
}
