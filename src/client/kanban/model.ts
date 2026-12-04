// What the board shows, worked out without the DOM: which cards match the filters, in what order each
// column lists them, where a card may be dropped (from shared/kanban/moves.ts, which the server
// enforces too), and the words on a card's badges. Kept pure so tests/kanban-ui-*.test.ts can run it.

import { BOARD_COLUMNS, SKILL_PHASES, type KanbanEvent, type KanbanPrBundleItem, type KanbanProjectInfo, type KanbanSettings, type NormalizedIssue, type PrRef, type KanbanTaskCard, type KanbanTool, type TaskStatus } from '../../shared/kanban/types.js';
import { checkMove, isRunning, moveTargets, type MoveAction, type MoveSubject } from '../../shared/kanban/moves.js';
import { ATTENTION_REASONS } from '../../shared/kanban/waiting.js';
import { REPO_ID_RE } from '../../shared/kanban/protocol.js';
import { ticketKeys } from '../../shared/kanban/tickets.js';
import { groupFloors } from '../../shared/floororder.js';

// --- Project order ----------------------------------------------------------------------------------

/** Projects as the elevator lists them: top group first, top floor first, grouped by GitHub owner (or Local). `list` is in building order. */
export function projectGroups<T extends { id: string; repo?: string }>(list: T[]): { key: string; label: string; projects: T[] }[] {
  return groupFloors(list).reverse().map((g) => ({ key: g.key, label: g.label, projects: [...g.floors].reverse() }));
}
/** The order the project pickers show. */
export function orderedProjects<T extends { id: string; repo?: string }>(list: T[]): T[] {
  return projectGroups(list).flatMap((g) => g.projects);
}

// --- Filters --------------------------------------------------------------------------------------

/** What the board narrows to, besides the project picked in the top bar. */
export type StateFilter = 'all' | 'running' | 'attention' | 'retrying' | 'has_pr';
export const STATE_FILTERS: readonly StateFilter[] = ['all', 'running', 'attention', 'retrying', 'has_pr'];
export type TicketFilter = 'any' | 'with' | 'without';
export const TICKET_FILTERS: readonly TicketFilter[] = ['any', 'with', 'without'];

export interface BoardFilter {
  /** Free text: #id, words of the title, the ticket, a tag or a repository's name. */
  q: string;
  /** ProjectRepo ids; a card matches when it works in any of them. Empty: any. */
  repos: string[];
  state: StateFilter;
  /** Empty: any tool. */
  tools: KanbanTool[];
  ticket: TicketFilter;
}

export const EMPTY_FILTER: BoardFilter = { q: '', repos: [], state: 'all', tools: [], ticket: 'any' };

/** Whether the task waits on a person. */
export function needsAttention(card: Pick<KanbanTaskCard, 'status' | 'waitingReason'>): boolean {
  return card.status === 'waiting' && !!card.waitingReason && ATTENTION_REASONS.includes(card.waitingReason);
}

/**
 * The ids of the repositories a card works in: all of its project's, or its subset, which always has
 * the primary one in it (the engine works in the floor's own checkout whatever was picked).
 */
export function cardRepoIds(card: Pick<KanbanTaskCard, 'repoIds'>, project?: Pick<KanbanProjectInfo, 'repos'>): string[] {
  if (!card.repoIds) return project?.repos.map((r) => r.id) ?? [];
  const primary = project?.repos.find((r) => r.primary)?.id;
  return primary && !card.repoIds.includes(primary) ? [primary, ...card.repoIds] : card.repoIds;
}

/** Whether two repository picks come to the same repositories (null = all, the primary one always in). */
export function sameRepoPick(a: string[] | null | undefined, b: string[] | null | undefined, project?: Pick<KanbanProjectInfo, 'repos'>): boolean {
  const ids = (repoIds: string[] | null | undefined) => [...new Set(cardRepoIds({ repoIds: repoIds ?? null }, project))].sort().join('\n');
  return ids(a) === ids(b);
}

/** The names of the repositories a card works in, for the task view and the search. */
export function cardRepoNames(card: Pick<KanbanTaskCard, 'repoIds'>, project?: Pick<KanbanProjectInfo, 'repos'>): string[] {
  const ids = cardRepoIds(card, project);
  return ids.map((id) => project?.repos.find((r) => r.id === id)?.name ?? id);
}

/** The words of a search, lower-cased; `#12` also matches the task number 12. */
export function searchWords(q: string): string[] {
  return q.toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesFilter(card: KanbanTaskCard, f: BoardFilter, project?: KanbanProjectInfo): boolean {
  if (f.tools.length && !f.tools.includes(card.tool)) return false;
  const keys = ticketKeys(card);
  if (f.ticket === 'with' && !keys.length) return false;
  if (f.ticket === 'without' && keys.length) return false;
  if (f.repos.length) {
    const ids = cardRepoIds(card, project);
    if (!ids.some((id) => f.repos.includes(id))) return false;
  }
  switch (f.state) {
    case 'running':
      if (!isRunning(card)) return false;
      break;
    case 'attention':
      if (!needsAttention(card)) return false;
      break;
    case 'retrying':
      if (card.waitingReason !== 'usage_limit' && card.retryAt === undefined) return false;
      break;
    case 'has_pr':
      if (!card.prs.length) return false;
      break;
  }
  const words = searchWords(f.q);
  if (!words.length) return true;
  const hay = [`#${card.id}`, String(card.id), card.title, ...keys, ...card.tags, ...cardRepoNames(card, project), project?.name ?? '', card.createdBy]
    .join('\n')
    .toLowerCase();
  return words.every((w) => (/^#\d+$/.test(w) ? card.id === Number(w.slice(1)) : hay.includes(w)));
}

/** Whether any filter is on (the board then says how many cards it hides). */
export function filterActive(f: BoardFilter): boolean {
  return !!f.q.trim() || f.repos.length > 0 || f.state !== 'all' || f.tools.length > 0 || f.ticket !== 'any';
}

// --- Columns and their order ----------------------------------------------------------------------

/**
 * A column's cards in order. To do: oldest first, as they'd be started. Waiting: the ones that need
 * someone before the ones only waiting to retry, longest-waiting first. On hold: the longest on hold first.
 * Everywhere else: latest change first.
 */
export function sortCards(cards: KanbanTaskCard[], column: TaskStatus): KanbanTaskCard[] {
  const out = [...cards];
  if (column === 'todo') return out.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  if (column === 'waiting') {
    return out.sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || a.updatedAt - b.updatedAt || a.id - b.id);
  }
  if (column === 'on_hold') return out.sort((a, b) => (a.hold?.at ?? a.updatedAt) - (b.hold?.at ?? b.updatedAt) || a.id - b.id);
  return out.sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
}

/** The board's cards per column (and the archive's), filtered and in order. */
export function columnsOf(cards: Iterable<KanbanTaskCard>, f: BoardFilter, projects: KanbanProjectInfo[], project: string | null): Record<TaskStatus, KanbanTaskCard[]> {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const out: Record<TaskStatus, KanbanTaskCard[]> = { todo: [], in_progress: [], waiting: [], review: [], on_hold: [], done: [], archived: [] };
  for (const c of cards) {
    if (project && c.project !== project) continue;
    if (!matchesFilter(c, f, byId.get(c.project))) continue;
    out[c.status].push(c);
  }
  for (const k of Object.keys(out) as TaskStatus[]) out[k] = sortCards(out[k], k);
  return out;
}

export interface BoardStats {
  total: number;
  running: number;
  attention: number;
  review: number;
  done: number;
}

export function boardStats(cards: Iterable<KanbanTaskCard>, project: string | null): BoardStats {
  const s: BoardStats = { total: 0, running: 0, attention: 0, review: 0, done: 0 };
  for (const c of cards) {
    if (project && c.project !== project) continue;
    if (c.status === 'archived') continue;
    s.total++;
    if (isRunning(c)) s.running++;
    if (needsAttention(c)) s.attention++;
    if (c.status === 'review') s.review++;
    if (c.status === 'done') s.done++;
  }
  return s;
}

// --- Moving cards ---------------------------------------------------------------------------------

export function moveSubject(card: Pick<KanbanTaskCard, 'status' | 'runState' | 'hold'>): MoveSubject {
  return { status: card.status, runState: card.runState, ...(card.status === 'on_hold' && card.hold ? { heldFrom: card.hold.from } : {}) };
}

/** Where a dragged card lights up: every board column (and the archive) with whether it takes the card, and why not. */
export function dropZones(card: Pick<KanbanTaskCard, 'status' | 'runState' | 'hold'>): { to: TaskStatus; ok: boolean; reason?: string; action?: MoveAction }[] {
  const subject = moveSubject(card);
  return [...BOARD_COLUMNS, 'archived' as const]
    .filter((to) => to !== card.status)
    .map((to) => {
      const c = checkMove(subject, to);
      return c.ok ? { to, ok: true, action: c.action } : { to, ok: false, reason: c.reason };
    });
}

/** Just the columns a card may go to. */
export function dropTargets(card: Pick<KanbanTaskCard, 'status' | 'runState' | 'hold'>): TaskStatus[] {
  return moveTargets(moveSubject(card));
}

// --- Badges ---------------------------------------------------------------------------------------

/** "review 2/3", "fix 1/3", "plan": the phase a card is in (or last ran), with the round where it has one. */
export function phaseBadge(card: Pick<KanbanTaskCard, 'phase' | 'reviewRound' | 'reviewRounds' | 'useReview'>): { phase: string; round?: string } | null {
  if (!card.phase) return null;
  if ((card.phase === 'review' || card.phase === 'fix') && card.useReview && card.reviewRound > 0) {
    return { phase: card.phase, round: `${card.reviewRound}/${Math.max(card.reviewRounds, card.reviewRound)}` };
  }
  return { phase: card.phase };
}

/** How long until `at`: "45 s", "4 min 05 s", "2 h 10 min"; `now` for "now". The caller can name the units. */
export function countdown(at: number, now: number, units: { s: string; min: string; h: string; now: string } = { s: 's', min: 'min', h: 'h', now: 'now' }): string {
  const left = Math.ceil((at - now) / 1000);
  if (left <= 0) return units.now;
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  if (h) return `${h} ${units.h} ${String(m).padStart(2, '0')} ${units.min}`;
  if (m) return `${m} ${units.min} ${String(s).padStart(2, '0')} ${units.s}`;
  return `${s} ${units.s}`;
}

/** The PR states worth a color on the card. */
export function prTone(state: KanbanTaskCard['prs'][number]['state']): 'open' | 'draft' | 'merged' | 'closed' {
  return state === 'OPEN' ? 'open' : state === 'DRAFT' ? 'draft' : state === 'MERGED' ? 'merged' : 'closed';
}

// --- Opening a task on the kanban page -----------------------------------------------------------

/** How a task opens on the kanban page: in a worker's window (or its Changes window), or in a task window of its own. */
export type TaskWindowPlan =
  | { kind: 'worker'; workerId: string; project: string; tab: 'terminal' | 'task' | 'changes' }
  | { kind: 'plain' };

/**
 * A task with a worker opens in the window of the worker that is active: the reviewer during a review
 * ('review', 'pr-review'), else the implementer, else the reviewer (the only one left). It opens on
 * its 🗂️ Task tab, the Terminal tab when the link asked for `tab=terminal`, or in its Changes window
 * for `tab=changes` (the worker window has no Changes tab). One without a worker, or whose worker can't
 * be reached, opens as a task window. `card` is undefined for a task the page doesn't know.
 */
export function planTaskWindow(
  card: { workerId?: string; reviewerWorkerId?: string; phase?: string; project: string } | undefined,
  tab?: TaskTab,
): TaskWindowPlan {
  if (!card) return { kind: 'plain' };
  const reviewing = card.phase === 'review' || card.phase === 'pr-review';
  const workerId = (reviewing && card.reviewerWorkerId) || card.workerId || card.reviewerWorkerId;
  if (!workerId) return { kind: 'plain' };
  return { kind: 'worker', workerId, project: card.project, tab: tab === 'terminal' ? 'terminal' : tab === 'changes' ? 'changes' : 'task' };
}

/**
 * Where an open task goes on when the worker whose window showed it leaves the office (a reviewer going
 * home once its review is done): the task's other worker's window on its Task tab, else a task window.
 * An additional reviewer (neither the implementer nor the main reviewer) hands over to the main
 * reviewer while it is there, whatever the phase, else to the implementer. The task stays open, since
 * the user didn't close it.
 */
export function planAfterWorkerGone(card: Parameters<typeof planTaskWindow>[0], goneId: string, tab?: TaskTab): TaskWindowPlan {
  const additional = !!card && card.workerId !== goneId && card.reviewerWorkerId !== goneId;
  const left = card && {
    ...card,
    workerId: card.workerId === goneId || (additional && card.reviewerWorkerId) ? undefined : card.workerId,
    reviewerWorkerId: card.reviewerWorkerId === goneId ? undefined : card.reviewerWorkerId,
  };
  return planTaskWindow(left, tab === 'terminal' || tab === 'changes' ? undefined : tab);
}

/**
 * What a worker's window closing means for the task open in it (ui/terminal.ts says why it closed): the
 * user closed the task; its worker left the office, so the task is handed to another window
 * (planAfterWorkerGone); or a worker tab took the window to another worker of the task, whose window
 * is open already, so nothing more happens.
 */
export function workerWindowClosed(why: 'user' | 'gone' | 'switch'): 'close' | 'handover' | 'keep' {
  return why === 'gone' ? 'handover' : why === 'switch' ? 'keep' : 'close';
}

/**
 * Which close of a task's windows is the user closing the task. A task can pass through several
 * windows (worker, Changes, plain); each one takes a generation when it is opened, and its close counts
 * only while it is still the latest and the task hasn't ended. `bump` is called at the start of a
 * transition, before the old window's close fires.
 */
export class CloseGuard {
  private gen = 0;
  private ended = false;

  /** A transition begins: the windows opened so far no longer speak for the task. Returns the next one's generation. */
  bump(): number {
    return ++this.gen;
  }

  /** Another task took the place, or the user closed this one: nothing counts any more. */
  end() {
    this.ended = true;
  }

  /** Is `gen`'s window still the one the user sees (and so is its close the user's)? */
  latest(gen: number): boolean {
    return !this.ended && gen === this.gen;
  }
}

// --- The URL --------------------------------------------------------------------------------------

/**
 * `?task=12` opens its detail (`&tab=changes` on that tab); `?project=api` picks the project.
 * Whatever else is there stays.
 */
export function parseDeepLink(search: string): { task?: number; project?: string; tab?: TaskTab; settings: boolean } {
  const q = new URLSearchParams(search);
  const task = Number(q.get('task'));
  const project = q.get('project') ?? undefined;
  const tab = q.get('tab');
  const hasTask = Number.isSafeInteger(task) && task > 0;
  return {
    ...(hasTask ? { task } : {}),
    ...(project && /^[a-z0-9-]{1,40}$/.test(project) ? { project } : {}),
    // A tab is only a tab of a task: without one it means nothing.
    ...(hasTask && isTaskTab(tab) ? { tab } : {}),
    settings: q.has('settings'),
  };
}

/** The page's query with the open task (its tab) and project in it, for history.replaceState. */
export function deepLink(search: string, set: { task?: number | null; project?: string | null; tab?: TaskTab | null }): string {
  const q = new URLSearchParams(search);
  if (set.task !== undefined) {
    if (set.task) q.set('task', String(set.task));
    else {
      q.delete('task');
      q.delete('tab');
    }
  }
  if (set.tab !== undefined) {
    // Overview is where a task opens anyway: the link stays short.
    if (set.tab && set.tab !== 'overview' && q.has('task')) q.set('tab', set.tab);
    else q.delete('tab');
  }
  if (set.project !== undefined) {
    if (set.project) q.set('project', set.project);
    else q.delete('project');
  }
  q.delete('settings');
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** The 3D office at a task's worker's desk (`/?floor=api&worker=w-1&desk=d3`), or on its floor when no worker is known. */
export function showIn3dLink(project: string, workerId?: string, deskId?: string): string {
  const q = new URLSearchParams({ floor: project });
  const id = /^[\w-]{1,64}$/;
  if (workerId && id.test(workerId)) {
    q.set('worker', workerId);
    if (deskId && id.test(deskId)) q.set('desk', deskId);
  }
  return `/?${q.toString()}`;
}

// --- The task view --------------------------------------------------------------------------------

/** The tabs of a task's view (taskview.ts), in order. */
export type TaskTab = 'overview' | 'conversation' | 'plan' | 'runs' | 'terminal' | 'changes' | 'images' | 'env' | 'prs' | 'issue';
export const TASK_TABS: readonly TaskTab[] = ['overview', 'conversation', 'plan', 'runs', 'terminal', 'changes', 'images', 'env', 'prs', 'issue'];

export function isTaskTab(v: unknown): v is TaskTab {
  return typeof v === 'string' && (TASK_TABS as readonly string[]).includes(v);
}

/**
 * The tabs a task view shows: every one on the kanban page; embedded (a task window, the 3D worker
 * window's task tab), no Terminal, since that window has the worker's terminal already; and without
 * `changes` (the worker window, whose header's 🌿 Changes opens the same view), no Changes. Images
 * shows everywhere. Environment only with `env`: the task's project has environment scripts, or the task an
 * environment (taskenv.ts), so a project without them has the tabs it always had.
 */
export function visibleTabs(embedded: boolean, changes = true, env = false): TaskTab[] {
  return TASK_TABS.filter((tab) => !(embedded && tab === 'terminal') && (changes || tab !== 'changes') && (env || tab !== 'env'));
}

/** The tab to open: the asked one when the view shows it, else Overview. Environment may be asked for before the office has said the task has one. */
export function tabFor(asked: unknown, embedded: boolean, changes = true): TaskTab {
  return isTaskTab(asked) && visibleTabs(embedded, changes, true).includes(asked) ? asked : 'overview';
}

/** One file's part of a unified diff (from its `diff --git` line to the next one). */
export interface DiffPart {
  /** The file's path after the change (before it, for a deleted file). */
  path: string;
  text: string;
}

/** The path a `diff --git a/x b/y` block is about: from its +++/--- lines, else its rename line, else the header. */
function diffPartPath(lines: string[]): string {
  for (const l of lines) if (l.startsWith('+++ b/')) return l.slice(6);
  for (const l of lines) if (l.startsWith('--- a/')) return l.slice(6);
  for (const l of lines) if (l.startsWith('rename to ')) return l.slice(10);
  const rest = lines[0]?.slice('diff --git '.length) ?? '';
  // `a/<p> b/<p>`: both halves name the same path when nothing was renamed.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.startsWith('a/') && rest.slice(half + 1).startsWith('b/') && rest.slice(2, half) === rest.slice(half + 3)) return rest.slice(2, half);
  const m = / b\/(.*)$/.exec(rest);
  return m ? m[1] : rest;
}

/** A unified diff cut into its files, in order (the Changes tab shows each under its file). */
export function splitDiff(diff: string): DiffPart[] {
  const parts: DiffPart[] = [];
  let cur: string[] | null = null;
  const flush = () => {
    if (cur) parts.push({ path: diffPartPath(cur), text: cur.join('\n') });
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush();
      cur = [line];
    } else if (cur) cur.push(line);
  }
  flush();
  return parts;
}

// --- Issues ---------------------------------------------------------------------------------------

/** Which of a list's issues pass the chips and the search. */
export function filterIssues(items: NormalizedIssue[], f: { q: string; source: string; status: string; label: string; assignee: string }): NormalizedIssue[] {
  const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(
    (i) =>
      (!f.source || i.source === f.source) &&
      (!f.status || (i.status ?? '') === f.status) &&
      (!f.label || i.labels.includes(f.label)) &&
      (!f.assignee || (i.assignee ?? '') === f.assignee) &&
      words.every((w) => `${i.key}\n${i.title}\n${i.epic ?? ''}\n${i.issueType ?? ''}\n${i.parent?.key ?? ''}\n${i.parent?.title ?? ''}\n${i.repo ?? ''}`.toLowerCase().includes(w)),
  );
}

// --- The PR review picker -------------------------------------------------------------------------

/** One PR's key, the same for any way of writing its repository. */
export const refKey = (p: PrRef) => `${p.repo.toLowerCase()}#${p.number}`;

/** What the picker lists, in order: this PR, the rest of its bundle, then the project's other open PRs. */
export function pickerRows(self: PrRef & { title: string; url: string }, bundle: KanbanPrBundleItem[], others: { repo: string; number: number; title: string; url: string }[]) {
  const seen = new Set([refKey(self)]);
  const fresh = (p: PrRef) => {
    const k = refKey(p);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  return { self, related: bundle.filter(fresh), rest: others.filter(fresh) };
}

/**
 * The task the panel's brief (kanban.pr.brief) names: the one task every picked PR (their refKeys)
 * is a bundle item of. PRs of different tasks, or any PR of no task the bundle knows (one of the
 * other open PRs, say), give none. A kanban review never uses it: that is always a task of its own.
 */
export function reviewTaskOf(picked: Iterable<string>, bundle: KanbanPrBundleItem[]): number | undefined {
  let taskId: number | undefined;
  for (const k of picked) {
    const id = bundle.find((b) => refKey(b) === k)?.taskId;
    if (id === undefined || (taskId !== undefined && id !== taskId)) return undefined;
    taskId = id;
  }
  return taskId;
}

// --- Settings -------------------------------------------------------------------------------------

/** A short repository id from its folder or name: lower-case letters, digits and dashes. */
export function repoIdFrom(name: string, taken: Set<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16) || 'repo';
  let id = /^[a-z0-9]/.test(base) ? base : `r${base}`.slice(0, 16);
  for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 16)}-${n}`;
  return REPO_ID_RE.test(id) ? id : `repo-${taken.size + 1}`;
}

/** Which projects pick a skill (by name and tool), for the list. */
export function skillUsage(settings: Pick<KanbanSettings, 'projects'>, name: string, tool: KanbanTool): string[] {
  return Object.entries(settings.projects)
    .filter(([, p]) => SKILL_PHASES.some((ph) => p.skills[ph]?.[tool]?.includes(name)))
    .map(([id]) => id);
}

// --- Links ----------------------------------------------------------------------------------------

// The office's own pages, as the server routes them (server/http/routes/pages.ts, kanban/http/routes.ts;
// tests/kanban-links.test.ts checks the two agree).
export const APP_PAGES: ReadonlySet<string> = new Set(['/', '/index.html', '/kanban', '/kanban.html', '/lite', '/lite.html', '/login', '/login.html', '/join', '/join.html', '/claim', '/claim.html']);

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The same server: same origin, or the same port on another name for this computer (an agent's 127.0.0.1 link opened as localhost). */
function sameOffice(u: URL, b: URL): boolean {
  return u.origin === b.origin || (u.protocol === b.protocol && u.port === b.port && LOOPBACK.has(u.hostname) && LOOPBACK.has(b.hostname));
}

/** The link as a URL when it leads to one of this office's own pages, else null. */
function appPageUrl(href: string, base: string): URL | null {
  try {
    const u = new URL(href, base);
    return (u.protocol === 'http:' || u.protocol === 'https:') && sameOffice(u, new URL(base)) && APP_PAGES.has(u.pathname) ? u : null;
  } catch {
    return null;
  }
}

/** Whether a link leads to one of this office's own pages, which open in the same window. */
export function isAppPage(href: string, base: string): boolean {
  return appPageUrl(href, base) !== null;
}

/** The task a link to the kanban opens (/kanban?task=12), so the kanban can show it without reloading. */
export function kanbanTaskOf(href: string, base: string): number | null {
  const u = appPageUrl(href, base);
  if (!u || (u.pathname !== '/kanban' && u.pathname !== '/kanban.html')) return null;
  const id = Number(u.searchParams.get('task'));
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The agent that created a task on someone's behalf (an agent's create_task: the `created` event's `via`), if one did. */
export function viaAgent(events: KanbanEvent[]): string | undefined {
  const via = (events.find((e) => e.kind === 'created')?.data as { via?: unknown } | undefined)?.via;
  return typeof via === 'string' ? via : undefined;
}

/**
 * Where the pull requests board is: `here` (this floor's), `go` to the picked project's floor first,
 * or `none` when the picked project has no floor to show the board of (never another project's).
 */
export function pullsTarget(project: string | null, floor: string | null, floors: readonly { id: string }[]): 'here' | 'go' | 'none' {
  if (!project || project === floor) return floor ? 'here' : 'none';
  return floors.some((f) => f.id === project) ? 'go' : 'none';
}
