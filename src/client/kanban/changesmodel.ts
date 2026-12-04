// The task's Changes view (changesview.ts) worked out without the DOM, so tests/kanban-ui-changes.test.ts
// can run it: one row shape for upstream's live ChangedFile and the office's KanbanChangedFile, which
// modes a repository offers, which repository is which floor id in upstream's Changes messages, and
// when the live window's data (the worker's checkout over the WebSocket) can stand in for the HTTP one,
// and the branch the change is compared against (the Compare to picker, changesbase.ts).

import type { ChangedFile, ChangesState, WorkerInfo } from '../../shared/protocol';
import { hostLabel, hostOfUrl } from '../../shared/hosting/remote';
import type { KanbanChangedFile, KanbanDiff, KanbanRepoChangesInfo } from '../../shared/kanban/types.js';
import { parseRepoFloorId, repoFloorId } from '../../shared/kanban/repofloor.js';
import { splitDiff } from './model';

/** All changes (the branch against its base), one commit at a time, or the worktree's uncommitted work. */
export type ChangesMode = 'all' | 'commits' | 'uncommitted';

/** A changed file as the view lists it, whichever source it came from. */
export interface ChangeRow {
  path: string;
  /** Where a renamed or copied file came from. */
  from?: string;
  /** The letter in its badge. */
  letter: string;
  /** The badge's colour: upstream's .st classes. */
  tone: 'M' | 'A' | 'D' | 'R' | 'T';
  word: string;
  additions: number;
  deletions: number;
  binary: boolean;
  uncommitted: boolean;
  /** The live file's fingerprint (a new one means its diff changed); none from the office's HTTP answers. */
  sig?: string;
}

const LIVE_WORD: Record<ChangedFile['status'], string> = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', T: 'type changed', '?': 'new file' };
const TASK_LETTER: Record<KanbanChangedFile['status'], string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'C', typechange: 'T', unmerged: 'U', untracked: 'A' };
const TASK_TONE: Record<KanbanChangedFile['status'], ChangeRow['tone']> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'R', typechange: 'T', unmerged: 'M', untracked: 'A' };
const TASK_WORD: Record<KanbanChangedFile['status'], string> = { added: 'added', modified: 'modified', deleted: 'deleted', renamed: 'renamed', copied: 'copied', typechange: 'type changed', unmerged: 'unmerged', untracked: 'new file' };

/** A file of upstream's live ChangesState. */
export function liveRow(f: ChangedFile): ChangeRow {
  const tone = f.status === '?' ? 'A' : f.status;
  return { path: f.path, ...(f.from ? { from: f.from } : {}), letter: tone, tone, word: LIVE_WORD[f.status], additions: f.additions, deletions: f.deletions, binary: f.binary, uncommitted: f.uncommitted, sig: f.sig };
}

/** A file of the office's answer (GET /api/kanban/tasks/<id>/changes|commit); `uncommitted` for the worktree's own. */
export function taskRow(f: KanbanChangedFile, uncommitted = false): ChangeRow {
  return { path: f.path, ...(f.oldPath ? { from: f.oldPath } : {}), letter: TASK_LETTER[f.status], tone: TASK_TONE[f.status], word: TASK_WORD[f.status], additions: f.additions, deletions: f.deletions, binary: !!f.binary, uncommitted };
}

/** The modes a repository offers: Uncommitted only while its worktree has some (or while it's the one on screen, so it doesn't vanish under you). */
export function changesModes(uncommitted: number | null, current: ChangesMode): ChangesMode[] {
  const out: ChangesMode[] = ['all', 'commits'];
  if (uncommitted !== null && (uncommitted > 0 || current === 'uncommitted')) out.push('uncommitted');
  return out;
}

/** The task's repositories, the primary one first. */
export function sortRepos<T extends Pick<KanbanRepoChangesInfo, 'primary'>>(repos: T[]): T[] {
  return [...repos.filter((r) => r.primary), ...repos.filter((r) => !r.primary)];
}

/** The floor id upstream's Changes messages use for a project's repository: none for the primary one (the floor itself). */
export function floorOfRepo(project: string, repoId: string): string | undefined {
  return repoId === project ? undefined : repoFloorId(project, repoId);
}

/** The repository a floor id of upstream's names: the primary one (the project's id) for none or for the project's own floor. */
export function repoOfFloor(project: string, floor?: string): string {
  if (!floor || floor === project) return project;
  const p = parseRepoFloorId(floor);
  return p && p.floor === project ? p.repo : project;
}

/**
 * Whether upstream's live Changes data can show `repoId`: the worker is on this page's floor (`w`) and
 * the repository is in its workspace. The floor id to watch it by, or null.
 */
export function liveFloor(w: Pick<WorkerInfo, 'repos'> | undefined, project: string, repoId: string): { floor: string | undefined } | null {
  if (!w) return null;
  const floor = floorOfRepo(project, repoId);
  if (floor === undefined) return { floor };
  return w.repos?.some((r) => r.floor === floor) ? { floor } : null;
}

/** A repository's pull request for its tab: the task's own link, else the one the worker opened from its desk. */
export function prOfRepo(project: string, repoId: string, prs: readonly { repoId: string; number: number }[] | undefined, w: Pick<WorkerInfo, 'pr' | 'repos'> | undefined): number | undefined {
  const own = prs?.filter((p) => p.repoId === repoId).pop();
  if (own) return own.number;
  const floor = floorOfRepo(project, repoId);
  return floor === undefined ? w?.pr?.number : w?.repos?.find((r) => r.floor === floor)?.pr?.number;
}

/** The row after (delta 1) or before (-1) the selected one, staying at the ends. */
export function stepRow(rows: readonly { path: string }[], selected: string | null, delta: number): string | null {
  if (!rows.length) return null;
  const i = rows.findIndex((r) => r.path === selected);
  return rows[Math.max(0, Math.min(rows.length - 1, i + delta))].path;
}

/**
 * What a mode reads over HTTP for its repository. Live, All changes is upstream's list; what's
 * uncommitted comes from a count (git status, against HEAD: the live list is measured from the base,
 * so a committed file put back as the base had it isn't in it), and the worktree's diff only when
 * ✏️ Uncommitted is open. Per commit always reads the commits. Not live, All changes and Uncommitted
 * read the whole change, which carries the worktree's work and so its count.
 */
export function httpNeeds(mode: ChangesMode, live: boolean): { whole: boolean; commits: boolean; count: boolean } {
  return { whole: mode === 'uncommitted' || (mode === 'all' && !live), commits: mode === 'commits', count: live };
}

/** Whether a new live state moved the branch (a commit, an amend, a rebase: its HEAD, else its count and subject, changed). */
export function branchMoved(prev: Pick<ChangesState, 'head' | 'ahead' | 'subject'> | null, next: Pick<ChangesState, 'head' | 'ahead' | 'subject'>): boolean {
  return !!prev && (prev.head !== next.head || prev.ahead !== next.ahead || prev.subject !== next.subject);
}

/**
 * How many files are uncommitted while the worker is followed live: the office's count against HEAD
 * when it reads the same checkout (the task's worktree, which the live one is) and is up to date with
 * the live state; else the live list's own flags (a worker in the shared project folder, which the
 * office doesn't read as the task's worktree; or right after a commit or discard, until it's counted
 * again). Undefined while neither is known.
 */
export function uncommittedNow(o: { live: Pick<ChangesState, 'files' | 'error' | 'dir'> | null; sameCheckout: boolean; againstHead: number | null | undefined; fresh: boolean }): number | null | undefined {
  if (o.sameCheckout && o.fresh && o.againstHead !== undefined) return o.againstHead;
  return o.live && !o.live.error ? o.live.files.filter((f) => f.uncommitted).length : undefined;
}

/**
 * The latest read of each key: an answer is taken only when no newer read of its key has started,
 * and the key hasn't been forgotten since (the source changed, ↻), so a slow old answer never
 * overwrites a fresh one.
 */
export class LatestReads {
  private latest = new Map<string, number>();
  private seq = 0;

  start(key: string): number {
    const token = ++this.seq;
    this.latest.set(key, token);
    return token;
  }

  /** Whether the answer to `token` is still wanted (once: it's the key's last word). */
  take(key: string, token: number): boolean {
    if (this.latest.get(key) !== token) return false;
    this.latest.delete(key);
    return true;
  }

  /** Whether a read of `key` is on its way. */
  pending(key: string): boolean {
    return this.latest.has(key);
  }

  forget(key: string) {
    this.latest.delete(key);
  }

  clear() {
    this.latest.clear();
  }
}

/** The host a pull request's link opens on ("GitHub", "Azure DevOps", "Bitbucket"), for its button's title. */
export function prHostName(url: string): string {
  return hostLabel(hostOfUrl(url));
}

/** A diff's files' parts, cut once per answer, and the last file's path (where a cut diff stops). */
const partsCache = new WeakMap<KanbanDiff, { parts: Map<string, string>; last?: string }>();
export function partsOf(d: KanbanDiff): { parts: Map<string, string>; last?: string } {
  let m = partsCache.get(d);
  if (!m) {
    const split = splitDiff(d.diff);
    partsCache.set(d, (m = { parts: new Map(split.map((p) => [p.path, p.text])), last: split[split.length - 1]?.path }));
  }
  return m;
}

/** The branch line of the Changes window's header: the live checkout's while it is followed, else the office's answer's. */
export function branchLine(live: { state: Pick<ChangesState, 'branch' | 'base' | 'error'> | null } | null, info: Pick<KanbanRepoChangesInfo, 'branch' | 'base' | 'error'> | undefined): string {
  if (live) {
    const s = live.state;
    return !s || s.error ? '' : s.base === 'HEAD' ? `${s.branch} · uncommitted changes` : `${s.branch} · vs ${s.base}`;
  }
  if (!info?.branch || info.error) return '';
  return `${info.branch}${info.base ? ` · vs ${info.base}` : ''}`;
}

// --- Compare to: the branch a repository's change is measured against ---------------------------

/** The branches picked in this browser, by baseKey(); the oldest first. */
export type BaseChoices = Record<string, string>;
/** How many choices the browser keeps. */
export const BASE_CHOICES_MAX = 100;

/** A choice's key: per office visited (none for your own), task and repository. */
export function baseKey(login: string | undefined, taskId: number, repoId: string): string {
  return `${login ?? ''}:${taskId}:${repoId}`;
}

/** The branch picked under `key` ('' for none: the repository's default base), whatever the storage holds. */
export function baseChoice(stored: unknown, key: string): string {
  const v = stored && typeof stored === 'object' ? (stored as Record<string, unknown>)[key] : undefined;
  return typeof v === 'string' ? v : '';
}

/** The choices after picking `branch` under `key` ('' takes the choice out): the newest last, the oldest dropped past `max`. */
export function withBaseChoice(stored: unknown, key: string, branch: string, max = BASE_CHOICES_MAX): BaseChoices {
  const kept = Object.entries(stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {}).filter((e): e is [string, string] => e[0] !== key && typeof e[1] === 'string' && !!e[1]);
  if (branch) kept.push([key, branch]);
  return Object.fromEntries(kept.slice(-max));
}

/** The query of a read of `repo`, against `base` when one is picked. */
export function baseQuery(repo: string, base?: string): string {
  return `repo=${encodeURIComponent(repo)}${base ? `&base=${encodeURIComponent(base)}` : ''}`;
}

/**
 * Whether a repository's `error` stops its reads. With a branch picked (`custom`) it doesn't while the
 * task's branch is there (`headCommit`): the default base may be unknown, and another can still be picked.
 */
export function repoBlocked(info: Pick<KanbanRepoChangesInfo, 'error' | 'headCommit'> | undefined, custom: boolean): boolean {
  return !!info?.error && !(custom && !!info.headCommit);
}

const bareBranch = (b: string) => b.replace(/^origin\//, '');
const isCommit = (b: string) => /^[0-9a-f]{7,40}$/.test(b);

/**
 * Whether the live checkout's change is measured from where the repository's default base has it
 * (`info`: its entry in the office's repository list, what Compare to's Default names). The office
 * measures a worker's from the branch its floor was opened on, which is another branch when the
 * repository's base branch is set to something else: All changes would then show one branch's
 * changes under the other's name, so the view shows the HTTP answer instead. The live base is a
 * branch (the same one fits, whichever copy each side names), the commit a worktree was cut from
 * (fits when the branch left its default base there) or HEAD (the checkout's own commit: fits when
 * the branch has nothing committed over its default base). What can't be shown to match doesn't fit.
 * A default the office couldn't work out has nothing to disagree with, nor has no live state or an error.
 */
export function liveFits(state: Pick<ChangesState, 'base' | 'head' | 'error'> | null, info: Pick<KanbanRepoChangesInfo, 'base' | 'forkCommit'> | undefined): boolean {
  if (!state || state.error || !info?.base) return true;
  if (!state.base || state.base === 'HEAD') return !!info.forkCommit && state.head === info.forkCommit;
  if (isCommit(state.base)) return !!info.forkCommit && info.forkCommit.startsWith(state.base);
  return !isCommit(info.base) && bareBranch(state.base) === bareBranch(info.base);
}
