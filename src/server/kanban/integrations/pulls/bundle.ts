// Which pull requests of a project belong together (a "bundle"): the PRs of one task (the ones
// linked to it, and those from its branches), those from the same head branch in any of the
// project's repositories, or those naming the same ticket in their title or branch. Pure, so the
// rules are tested without GitHub.

import type { GhPull } from '../../../../shared/protocol.js';
import { sameRepo } from '../../../../shared/floors.js';
import type { KanbanPrBundleItem, KanbanPrLink, KanbanTask, ProjectRepo } from '../../../../shared/kanban/types.js';
import { ticketKeys, type TicketFields } from '../../../../shared/kanban/tickets.js';
import { INTEGRATION_BRANCHES } from '../../../../shared/kanban/prs.js';

/** A project repository's pull requests, as the board (or gh) listed them. */
export interface RepoPulls {
  /** owner/name. */
  repo: string;
  /** ProjectRepo.id. */
  repoId: string;
  pulls: Pick<GhPull, 'number' | 'title' | 'url' | 'state' | 'isDraft' | 'headRefName'>[];
}

export type BundleBy = { taskId?: number; branch?: string; ticket?: string };

export function prState(p: Pick<GhPull, 'state' | 'isDraft'>): KanbanPrLink['state'] {
  const s = String(p.state).toUpperCase();
  if (s === 'MERGED' || s === 'CLOSED') return s;
  return p.isDraft ? 'DRAFT' : 'OPEN';
}

/**
 * The ticket as it would show in a PR's title or branch: a Jira-style key (UYT-1415) as it is, a
 * GitHub issue's number is too common a word to match by. Undefined when it can't be matched by text.
 */
export function ticketToken(ticket: string | undefined): string | undefined {
  const t = ticket?.trim();
  if (!t) return undefined;
  if (/^gh[p]?:/i.test(t)) return undefined;
  return /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(t) ? t : undefined;
}

/** The tokens of every issue a task links to (those that can be matched by text). */
export const ticketTokens = (t: TicketFields): string[] => ticketKeys(t).flatMap((k) => ticketToken(k) ?? []);

/** Whether a title or branch names the ticket, as a whole word (UYT-14 doesn't match UYT-145). */
export function mentionsTicket(text: string, token: string): boolean {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9])${esc}(?![0-9])`, 'i').test(text);
}

/**
 * The tasks a PR is linked to among `links` (from any project): by repository (a link without one
 * through its repoId in its own project: `remoteOf`) and number, or by URL. Unlike
 * KanbanRepository.tasksOfPr it finds links made without a repository.
 */
export function prOwners(links: (Pick<KanbanPrLink, 'repoId' | 'repo' | 'number' | 'url'> & { taskId: number; project: string })[], remoteOf: (project: string, repoId: string) => string | undefined, pr: { repo: string; number: number; url: string }): number[] {
  const ids = new Set<number>();
  for (const l of links) {
    const r = l.repo ?? remoteOf(l.project, l.repoId);
    if ((l.number === pr.number && !!r && sameRepo(r, pr.repo)) || (!!l.url && l.url === pr.url)) ids.add(l.taskId);
  }
  return [...ids];
}

/** An active task with its branches, as KanbanRepository.activeTaskBranches reads them. */
export interface BranchTask {
  id: number;
  project: string;
  createdAt: number;
  branch?: string;
  /** By repo id. */
  branches: Record<string, string>;
}

/** A PR the board lists that belongs to a task by its branch. */
export interface BranchPr {
  taskId: number;
  repoId: string;
  /** The project repository's owner/name. */
  repo: string;
  branch: string;
  pull: Pick<GhPull, 'number' | 'url' | 'state' | 'isDraft'>;
}

/** The active tasks on each (repository, branch), by `remote.toLowerCase()\nbranch`. A branch is owned per repository and the primary repository's falls back to the task's `branch`. */
export function branchOwners(tasks: BranchTask[], reposOf: (project: string) => Pick<ProjectRepo, 'id' | 'kind' | 'remote' | 'primary'>[]): Map<string, { task: BranchTask; repoId: string; remote: string }[]> {
  const owners = new Map<string, { task: BranchTask; repoId: string; remote: string }[]>();
  for (const t of tasks) {
    for (const r of reposOf(t.project)) {
      const branch = t.branches[r.id] ?? (r.primary ? t.branch : undefined);
      if (r.kind !== 'git' || !r.remote || !branch) continue;
      const key = `${r.remote.toLowerCase()}\n${branch}`;
      owners.set(key, [...(owners.get(key) ?? []), { task: t, repoId: r.id, remote: r.remote }]);
    }
  }
  return owners;
}

/** Whether a task other than `taskId` is on that branch of that repository (`owners`: branchOwners). */
export function sharedBranch(owners: ReturnType<typeof branchOwners>, taskId: number, repo: string, branch: string): boolean {
  return !!owners.get(`${repo.toLowerCase()}\n${branch}`)?.some((o) => o.task.id !== taskId);
}

/**
 * The open or draft PRs whose head branch is an active task's in that repository, created no
 * earlier than the task (a PR with no readable createdAt isn't), of the `project` being synced.
 * `tasks` (the active ones of every project: done and archived own no branch) is only read when
 * some pull has a head that isn't an integration branch. A branch is owned per repository
 * (`reposOf` says each project's) and the primary repository's falls back to the task's `branch`;
 * a (repository, branch) with several owners, in any project, is nobody's. Merged and closed PRs
 * and integration branches (main, master, develop, dev, trunk) are skipped, and so are PRs the board
 * says come from a fork (their branch name is nobody's to claim); a task's branch another
 * PR is stacked on stays its. `home` is the primary remote, the repository of a board item that
 * names none; `linked` says a PR is some task's already.
 */
export function branchPrs(
  project: string,
  tasks: () => BranchTask[],
  pulls: (Pick<GhPull, 'number' | 'url' | 'state' | 'isDraft'> & { repo?: string; headRefName?: string; createdAt?: string; isCrossRepository?: boolean })[],
  reposOf: (project: string) => Pick<ProjectRepo, 'id' | 'kind' | 'remote' | 'primary'>[],
  home: string | undefined,
  linked: (pr: { repo: string; number: number; url: string }) => boolean,
): BranchPr[] {
  const heads = pulls.filter((p) => p.headRefName && !p.isCrossRepository && !INTEGRATION_BRANCHES.has(p.headRefName.toLowerCase()) && (prState(p) === 'OPEN' || prState(p) === 'DRAFT'));
  if (!heads.length) return [];
  const owners = branchOwners(tasks(), reposOf);
  const out: BranchPr[] = [];
  const seen = new Set<string>();
  for (const p of heads) {
    const repo = p.repo ?? home;
    const mine = repo ? owners.get(`${repo.toLowerCase()}\n${p.headRefName}`) : undefined;
    if (mine?.length !== 1 || mine[0].task.project !== project) continue;
    const { task, repoId, remote } = mine[0];
    const created = Date.parse(p.createdAt ?? '');
    const key = `${remote.toLowerCase()}#${p.number}`;
    if (!(created >= task.createdAt) || seen.has(key) || linked({ repo: remote, number: p.number, url: p.url })) continue;
    seen.add(key);
    out.push({ taskId: task.id, repoId, repo: remote, branch: p.headRefName!, pull: p });
  }
  return out;
}

/**
 * The bundle. `task` (with its links and per-repository branches) for a task's bundle; `tasksOf`
 * says which task each PR belongs to, for the list.
 */
export function findBundle(
  lists: RepoPulls[],
  by: BundleBy,
  task?: Pick<KanbanTask, 'id' | 'branch' | 'ticket' | 'tickets' | 'prs'> & { branches?: Record<string, string> },
  tasksOf?: (repo: string, number: number) => number | undefined,
): KanbanPrBundleItem[] {
  const out = new Map<string, KanbanPrBundleItem>();
  const add = (l: RepoPulls, p: RepoPulls['pulls'][number]) => {
    const key = `${l.repo.toLowerCase()}#${p.number}`;
    if (out.has(key)) return;
    const taskId = tasksOf?.(l.repo, p.number);
    out.set(key, {
      repo: l.repo,
      number: p.number,
      url: p.url,
      title: p.title,
      state: prState(p),
      ...(p.headRefName ? { branch: p.headRefName } : {}),
      repoId: l.repoId,
      ...(taskId !== undefined ? { taskId } : {}),
    });
  };
  let branches = new Set<string>();
  let tokens: string[] = [];
  let links: KanbanPrLink[] = [];
  if (by.taskId !== undefined) {
    if (!task) return [];
    links = task.prs;
    for (const b of [task.branch, ...Object.values(task.branches ?? {}), ...task.prs.map((p) => p.branch)]) if (b) branches.add(b);
    tokens = ticketTokens(task);
  } else if (by.branch) branches = new Set([by.branch]);
  else if (by.ticket) tokens = [ticketToken(by.ticket) ?? by.ticket.trim()];
  for (const l of lists) {
    for (const p of l.pulls) {
      const linked = links.some((k) => k.number === p.number && (k.repo ? k.repo.toLowerCase() === l.repo.toLowerCase() : k.repoId === l.repoId));
      if (linked || (p.headRefName && branches.has(p.headRefName)) || tokens.some((t) => mentionsTicket(p.title, t) || mentionsTicket(p.headRefName ?? '', t))) add(l, p);
    }
  }
  // Linked PRs the lists don't have (closed long ago, or a repository gh can't list right now).
  for (const k of links) {
    if (!k.repo) continue;
    const key = `${k.repo.toLowerCase()}#${k.number}`;
    if (!out.has(key)) out.set(key, { repo: k.repo, number: k.number, url: k.url, title: `PR #${k.number}`, state: k.state, ...(k.branch ? { branch: k.branch } : {}), repoId: k.repoId, ...(task ? { taskId: task.id } : {}) });
  }
  return [...out.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
}

/** A repository's fresh PR list for findTaskPrs (`primary`: it is the project's primary repository). */
export interface FoundList extends Omit<RepoPulls, 'pulls'> {
  primary?: boolean;
  pulls: (RepoPulls['pulls'][number] & { isCrossRepository?: boolean; createdAt?: string })[];
}

/** A PR findTaskPrs found, with the list it came from. */
export interface FoundPr {
  repoId: string;
  /** The project repository's owner/name. */
  repo: string;
  pull: FoundList['pulls'][number];
}

/**
 * What the "Find PRs" button looks for, for one task: `byBranch` are the PRs whose head branch is
 * the task's in that repository, in any state (the caller links the open and the newer ones at once
 * and only offers an old closed one: a reused branch like staging has many), `byTicket` those whose
 * title or branch names the task's ticket (only offered: tasks of one ticket, or a similar title,
 * share them). A branch match whose branch another task (`shared`) is on too is ambiguous: it is
 * returned in `shared`, to be offered and never linked at once. A PR another task owns (`ownersOf`: the tasks it is linked to) is `skipped`, never
 * taken over; one this task has linked already is in none of the lists.
 *
 * Unlike the automatic branchPrs this deliberately has no "only active tasks" or "only open and
 * draft" rule: those are exactly what leaves a PR unlinked (a task that's done, a PR that merged
 * already), and here the user asks for this task's PRs.
 */
export function findTaskPrs(
  lists: FoundList[],
  task: Pick<KanbanTask, 'id' | 'branch' | 'ticket' | 'tickets'> & { branches: Record<string, string> },
  ownersOf: (pr: { repo: string; number: number; url: string }) => number[],
  shared: (repo: string, branch: string) => boolean = () => false,
): { byBranch: FoundPr[]; sharedBranch: FoundPr[]; byTicket: FoundPr[]; skipped: { repo: string; number: number; reason: string }[] } {
  const byBranch: FoundPr[] = [];
  const sharedBranch: FoundPr[] = [];
  const byTicket: FoundPr[] = [];
  const skipped: { repo: string; number: number; reason: string }[] = [];
  const tokens = ticketTokens(task);
  const seen = new Set<string>();
  for (const l of lists) {
    const branch = task.branches[l.repoId] ?? (l.primary ? task.branch : undefined);
    for (const p of l.pulls) {
      const key = `${l.repo.toLowerCase()}#${p.number}`;
      if (seen.has(key)) continue;
      const head = p.headRefName;
      const onBranch = !!branch && head === branch;
      const onTicket = tokens.some((t) => mentionsTicket(p.title, t) || mentionsTicket(head ?? '', t));
      if (!onBranch && !onTicket) continue;
      seen.add(key);
      const owners = ownersOf({ repo: l.repo, number: p.number, url: p.url });
      if (owners.includes(task.id)) continue;
      const other = owners[0];
      const skip = (reason: string) => void skipped.push({ repo: l.repo, number: p.number, reason });
      if (other !== undefined) skip(`already linked to task #${other}`);
      else if (onBranch && INTEGRATION_BRANCHES.has((branch ?? '').toLowerCase())) skip(`its branch ${branch} is an integration branch`);
      else if (onBranch && p.isCrossRepository) skip('it comes from a fork');
      else (onBranch ? (shared(l.repo, branch!) ? sharedBranch : byBranch) : byTicket).push({ repoId: l.repoId, repo: l.repo, pull: p });
    }
  }
  return { byBranch, sharedBranch, byTicket, skipped };
}
