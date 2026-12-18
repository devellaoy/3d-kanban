// A project's issues from its issue sources (ProjectSettings.issueSources: GitHub repositories,
// a GitHub Projects v2 board, Jira, Azure Boards), cached per project and refreshed in the background at
// upstream's pace: every 90 s while someone has looked at them lately, every 10 minutes otherwise.
// kanban.issues.createTask turns one into a task, once per ticket.

import type { KanbanCaller, KanbanContext, KanbanPlugin } from '../../registry.js';
import { hostOf } from '../../../../shared/hosting/remote.js';
import type { IssueSourceConfig, KanbanTask, KanbanTool, NormalizedIssue } from '../../../../shared/kanban/types.js';
import { TOO_MANY_TICKETS, ticketKeys, tooManyTickets } from '../../../../shared/kanban/tickets.js';
import { KANBAN_LIMITS, type IssueTaskFields, type KanbanServerMsg } from '../../../../shared/kanban/protocol.js';
import { gh } from '../../../github.js';
import { createIntegrationTask, fail, ok, taskTitle, type IntegrationTaskInput } from '../util.js';
import { createBoardTask, taskDefaults } from '../../create.js';
import { onceFor, requestPrint, type CreateAnswer } from '../../once.js';
import { githubRepoSource } from './github-repo.js';
import { githubProjectSource } from './github-project.js';
import { jiraSource } from './jira.js';
import { azureBoardsSource } from './azure-boards.js';
import type { IssueSource, IssueSourceIo } from './source.js';
import { refreshWall, setWallProvider, toGhIssue, wallChanged } from './wall.js';
import { takeIssueForTask } from './autoassign.js';
import { takeIssue } from './take.js';
import { agentCreateHook } from './agent-create.js';
import { agentIssueHook } from './agent-read.js';
import { agentReadsTicket } from './agent-read-scope.js';
import { bindTicket, taskTickets } from './ticket-binding.js';
import { announce, issueActionHandlers, statusIoFor, type IssuePatch } from './actions.js';
import type { runOneShot } from '../../oneshot.js';
import { draftHandlers } from './draft.js';
import { jiraConnectionHandlers } from './jira-connections-ws.js';
import { createBrowse } from './browse/index.js';
import type { GhIssue, GhState } from '../../../../shared/protocol.js';

export const ISSUE_SOURCES: Record<IssueSourceConfig['kind'], IssueSource> = {
  'github-repo': githubRepoSource,
  'github-project': githubProjectSource,
  jira: jiraSource,
  'azure-boards': azureBoardsSource,
};

/** Fresh enough while someone looks at the project's issues. */
export const WATCHED_REFRESH_MS = 90_000;
/** Fresh enough otherwise. */
export const IDLE_REFRESH_MS = 10 * 60_000;
/** Someone "looks at" a project's issues for this long after asking for them. */
const WATCH_MS = 5 * 60_000;
const TICK_MS = 30_000;
/** A fetch that started this long after a change was written has seen it (Jira's search lags a little behind its writes). */
const OVERLAY_SETTLE_MS = 10_000;
/** A change shown before a fetch has it is dropped after this long, whatever the fetches say. */
const OVERLAY_TTL_MS = 2 * 60_000;
/** An issue acted on stays open to actions this long after, even when the list has lost it (a closed one: Reopen). */
const ACTED_TTL_MS = 30 * 60_000;
/** An issue browsed stays open to actions this long (a bounded set, the oldest let go first). */
const BROWSED_TTL_MS = 12 * 60 * 60_000;
const BROWSED_MAX = 300;
/** How much of a body goes out in a list (the task made from it gets it all). */
const LIST_BODY = 4000;

interface IssuesState {
  items: NormalizedIssue[];
  error?: string;
  fetchedAt: number;
  loading: boolean;
}

/** Who makes a task from an issue: a browser, or an agent (which has no one to warn). */
export type IssueCaller = KanbanCaller & { warn?(text: string): void };
export interface IssueTaskResult {
  taskId: number;
  existed: boolean;
  started?: true;
  startError?: string;
}
export interface IssueTaskOptions {
  start?: boolean;
  deskId?: string;
  input?: Partial<Pick<IntegrationTaskInput, 'title' | 'description' | 'tool' | 'model' | 'effort' | 'repoIds' | 'type' | 'event' | 'tickets'>>;
  /**
   * The create form's fields (the browser's path; agents use `input`). The task is then made with all of them, and an issue
   * that already has a task is only named, never started: the form's content must not be dropped while an old task starts with old settings.
   */
  task?: IssueTaskFields;
  /** Asked again of the sources (every one of them) when the issue isn't known yet; an agent's request leaves that to the lookup by key, so a wrong key can't cost a full refresh. Default true. */
  refresh?: boolean;
}
/** What createFromIssue made: the outcome to answer with, then `claim` (assigning the issue to the caller, slow on GitHub) to await after answering. */
export interface IssueTaskMade {
  result: IssueTaskResult;
  claim?: () => Promise<void>;
}

export interface IssuesOptions {
  /** Stand-ins for gh and HTTP, for tests. */
  gh?: IssueSourceIo['gh'];
  fetch?: typeof fetch;
  now?: () => number;
  /** Stand-in for the agent that drafts a task prompt, for tests. */
  oneShot?: typeof runOneShot;
}

/** What a source is called in an error line. */
function sourceLabel(s: IssueSourceConfig): string {
  if (s.kind === 'github-repo') return s.repos.length ? `GitHub ${s.repos.join(', ')}` : 'GitHub issues';
  if (s.kind === 'github-project') return `GitHub project ${s.owner}/${s.number}`;
  if (s.kind === 'azure-boards') return `Azure Boards ${s.org}/${s.project}`;
  return `Jira ${s.projectKeys.join(', ') || s.site}`;
}

export function createIssues(ctx: KanbanContext, opts: IssuesOptions = {}) {
  const runGh = opts.gh ?? ((args: string[], cwd: string, timeout?: number, env?: Record<string, string>) => gh(args, cwd, timeout, env));
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, IssuesState>();
  const running = new Map<string, Promise<IssuesState>>();
  const asked = new Map<string, number>();
  /** Bumped when a project's sources change: a fetch that started before keeps its cards to itself. */
  const generation = new Map<string, number>();
  /** The 3D board as last built per project (wall.ts), until its cards may have changed. */
  const walls = new Map<string, GhState<GhIssue>>();
  /** Changes made through the actions (status, assignee), shown over the fetched issues until a fetch started after them has them. */
  const overlay = new Map<string, Map<string, { fields: IssuePatch; at: number }>>();
  /** Issues acted on lately, as they were: for more actions on them only (never the list or the board). */
  const acted = new Map<string, Map<string, { issue: NormalizedIssue; at: number }>>();
  /** Issues opened in the browse window (shared/kanban/browse.ts) that the list may not have: oldest first, at most BROWSED_MAX per project. */
  const browsed = new Map<string, Map<string, { issue: NormalizedIssue; at: number }>>();
  let timer: NodeJS.Timeout | undefined;
  /** Per project, the fetch that follows a change by long enough to have seen it (see patch). */
  const settling = new Map<string, NodeJS.Timeout>();

  const state = (project: string): IssuesState => cache.get(project) ?? { items: [], fetchedAt: 0, loading: false };

  /** The issue with the change made to it since it was fetched, if any (a change older than its time to live is not shown). */
  const withChange = (project: string, i: NormalizedIssue): NormalizedIssue => {
    const o = overlay.get(project)?.get(i.key);
    return !o || now() - o.at >= OVERLAY_TTL_MS ? i : applyPatch(i, o.fields);
  };

  /** The project's issues with the changes made since they were fetched. */
  const current = (project: string): NormalizedIssue[] => (overlay.get(project)?.size ? state(project).items.map((i) => withChange(project, i)) : state(project).items);

  /** Lets go of the changes (and acted-on issues) past their time to live; the reads above only skip them. */
  const sweep = (project: string) => {
    const over = overlay.get(project);
    if (over) for (const [key, o] of over) if (now() - o.at >= OVERLAY_TTL_MS) over.delete(key);
    const kept = acted.get(project);
    if (kept) for (const [key, a] of kept) if (now() - a.at >= ACTED_TTL_MS) kept.delete(key);
    const seen = browsed.get(project);
    if (seen) for (const [key, a] of seen) if (now() - a.at >= BROWSED_TTL_MS) seen.delete(key);
  };

  /** Keeps a browsed issue (the newest last, so the oldest is the one let go of). */
  const browse = (project: string, issue: NormalizedIssue) => {
    const seen = browsed.get(project) ?? new Map();
    browsed.set(project, seen);
    seen.delete(issue.key);
    seen.set(issue.key, { issue, at: now() });
    while (seen.size > BROWSED_MAX) seen.delete(seen.keys().next().value as string);
  };

  /** A fetch that began at `startedAt` is over: the changes it was started late enough to have seen are in it now. */
  const settle = (project: string, startedAt: number) => {
    const over = overlay.get(project);
    if (over) for (const [key, o] of over) if (startedAt >= o.at + OVERLAY_SETTLE_MS) over.delete(key);
    sweep(project);
  };

  /** The list as it goes out: the tasks already made from each, and bodies cut to size. */
  const message = (project: string, rid?: string): Extract<KanbanServerMsg, { t: 'kanban.issues' }> => {
    const s = state(project);
    const tasks = ctx.repo.ticketTaskIds(project);
    const items = current(project).map((i) => {
      const taskId = tasks.get(i.key.toUpperCase());
      return { ...i, body: i.body.slice(0, LIST_BODY), ...(taskId !== undefined ? { taskId } : {}) };
    });
    return { t: 'kanban.issues', ...(rid ? { rid } : {}), project, items, ...(s.error ? { error: s.error } : {}), fetchedAt: s.fetchedAt, loading: s.loading };
  };

  const io = (project: string): IssueSourceIo => {
    const def = ctx.project(project);
    // GitHub's only (IssueSourceIo.projectRepos): a project's repositories on Azure DevOps or Bitbucket aren't gh's.
    const repos = ctx.repos(project).filter((r) => r.kind === 'git' && r.remote && hostOf(r.remote) === 'github').map((r) => r.remote!);
    return { gh: runGh, fetch: doFetch, cwd: ctx.floor(project)?.dir ?? def?.dir ?? ctx.dataDir, jira: ctx.secrets.jiraConnections(), projectRepos: repos };
  };

  const browsing = createBrowse(ctx, { io, browsed: browse });

  /** Asks every source of the project again (one refresh at a time per project). */
  const refresh = (project: string): Promise<IssuesState> => {
    const had = running.get(project);
    if (had) return had;
    const sources = ctx.settings.project(project).issueSources;
    const gen = generation.get(project) ?? 0;
    const startedAt = now();
    cache.set(project, { ...state(project), loading: true });
    ctx.broadcast(message(project), project);
    const p = (async () => {
      const got = await Promise.allSettled(sources.map((s) => ISSUE_SOURCES[s.kind].list(s, io(project))));
      const items: NormalizedIssue[] = [];
      const seen = new Set<string>();
      const errors: string[] = [];
      got.forEach((r, i) => {
        if (r.status === 'rejected') return errors.push(`${sourceLabel(sources[i])}: ${(r.reason as Error)?.message ?? String(r.reason)}`);
        for (const issue of r.value) {
          if (seen.has(issue.key)) continue;
          seen.add(issue.key);
          items.push(issue);
        }
      });
      items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const next: IssuesState = { items, fetchedAt: now(), loading: false, ...(errors.length ? { error: errors.join(' · ') } : {}) };
      // The sources changed while it ran: these are the old ones' issues.
      if ((generation.get(project) ?? 0) !== gen) return state(project);
      cache.set(project, next);
      // The tasks of the listed Jira issues are bound to them (ticket-binding.ts).
      if (items.some((i) => i.source === 'jira')) {
        const tasks = taskTickets(ctx, project);
        for (const i of items) bindTicket(ctx, project, i, tasks);
      }
      // Only a fetch that every source answered shows the issues as they are.
      if (!errors.length) settle(project, startedAt);
      return next;
    })().finally(() => {
      running.delete(project);
      ctx.broadcast(message(project), project);
      wallChanged(project);
    });
    running.set(project, p);
    return p;
  };

  const due = (project: string): boolean => {
    const s = state(project);
    const watched = now() - (asked.get(project) ?? 0) < WATCH_MS;
    return !s.loading && now() - s.fetchedAt >= (watched ? WATCHED_REFRESH_MS : IDLE_REFRESH_MS);
  };

  const hasSources = (project: string) => !!ctx.project(project) && ctx.settings.project(project).issueSources.length > 0;

  /** The 3D office's issues board (wall.ts): the project's cards, while it has issue sources; built once until they may change. */
  const wall = (project: string): GhState<GhIssue> | undefined => {
    if (!hasSources(project)) return undefined;
    const built = walls.get(project);
    if (built) return built;
    const s = state(project);
    // The project's GitHub repositories: their issues open in the office's own issue window.
    const repos = ctx.repos(project).flatMap((r) => (r.remote ? [r.remote] : []));
    const tasks = ctx.repo.ticketTaskIds(project);
    const items = current(project).map((i) => toGhIssue(i, tasks.get(i.key.toUpperCase()), repos));
    const board = { items, fetchedAt: s.fetchedAt, loading: s.loading || (!s.fetchedAt && !s.error), ...(s.error ? { error: s.error } : {}) };
    walls.set(project, board);
    return board;
  };

  /** Fetches once the fetch under way (if any) is over, so the one that runs started after now. */
  const refreshAfter = (project: string) => {
    const had = running.get(project);
    void (had ? had.catch(() => undefined).then(() => refresh(project)) : refresh(project)).catch(() => {});
  };

  /** The sources were saved: the old ones' cards go now, and the new ones are fetched once any fetch under way is over. */
  const sourcesChanged = (project: string) => {
    generation.set(project, (generation.get(project) ?? 0) + 1);
    cache.delete(project);
    overlay.delete(project);
    acted.delete(project);
    browsed.delete(project);
    walls.delete(project);
    if (!hasSources(project)) return;
    const had = running.get(project);
    void (had ? had.catch(() => undefined).then(() => refresh(project)) : refresh(project)).catch(() => {});
  };
  /** Someone is on the project's floor: fetch at the pace for issues someone looks at, and now when they're due. */
  const watch = (project: string) => {
    if (!ctx.project(project) || !ctx.settings.project(project).issueSources.length) return;
    asked.set(project, now());
    if (due(project)) void refresh(project).catch(() => {});
  };

  /** A change made through an issue action: shown at once on the kanban and the 3D board, then fetched again. */
  const patch = (project: string, key: string, fields: IssuePatch) => {
    sweep(project);
    const over = overlay.get(project) ?? new Map();
    overlay.set(project, over);
    over.set(key, { fields: { ...over.get(key)?.fields, ...fields }, at: now() });
    // An issue only acted on or browsed is not on the list: its own copy takes the change.
    for (const kept of [acted.get(project)?.get(key), browsed.get(project)?.get(key)]) if (kept) kept.issue = applyPatch(kept.issue, fields);
    ctx.broadcast(message(project), project);
    wallChanged(project);
    refreshWall(project);
    // A search that lags behind a write (Jira's) may miss it in that quick fetch; this one starts late enough to clear the change.
    clearTimeout(settling.get(project));
    const t = setTimeout(() => {
      settling.delete(project);
      // One already under way may have started too soon to have seen the change: another follows it.
      if (hasSources(project)) refreshAfter(project);
    }, OVERLAY_SETTLE_MS + 2000);
    t.unref?.();
    settling.set(project, t);
  };

  /** An issue of the list (with its pending change), else one acted on or browsed lately. */
  const find = (project: string, key: string): NormalizedIssue | undefined => {
    const listed = state(project).items.find((x) => x.key === key);
    if (listed) return withChange(project, listed);
    const before = acted.get(project)?.get(key);
    if (before && now() - before.at < ACTED_TTL_MS) return before.issue;
    const seen = browsed.get(project)?.get(key);
    return seen && now() - seen.at < BROWSED_TTL_MS ? seen.issue : undefined;
  };

  /** Whether the agent of a task made from the issue reads it itself (see agentReadsTicket), so the task needs no copy of its text. */
  const readsTicket = (project: string, issue: NormalizedIssue, tool?: KanbanTool, reviewTool?: KanbanTool): boolean =>
    agentReadsTicket(ctx.settings.project(project).issueSources, ctx.secrets?.jiraConnections() ?? [], issue.key, issue.url, {
      implementer: taskDefaults(ctx, project, { tool }).tool,
      reviewer: reviewers(project, reviewTool),
    });
  /** 'codex' when the main reviewer or any additional one is Codex, else the main reviewer's tool. */
  const reviewers = (project: string, reviewTool?: KanbanTool): KanbanTool => {
    const r = ctx.settings.effectiveReview(project, reviewTool ? { review: { tool: reviewTool } } : undefined);
    return r.tool === 'codex' || r.extra?.some((e) => e.tool === 'codex') ? 'codex' : r.tool;
  };

  /**
   * The task for an issue, once per ticket: made, or the one it has already (started if it is still
   * in To do and `start` is asked). The caller answers with `result` first and then awaits `claim`,
   * which assigns a task's issue made without starting to the caller (takeIssueForTask; a start takes it through
   * the engine's taskStarted hook). Resolves to why not.
   * `input` changes what the new task is made with: its description is put above the issue's own text.
   */
  const createFromIssue = async (project: string, key: string, who: IssueCaller, opts: IssueTaskOptions = {}): Promise<IssueTaskMade | string> => {
    if (!ctx.project(project)) return `There's no project ${project}`;
    const startOpts = opts.deskId ? { deskId: opts.deskId } : undefined;
    const more = (opts.task?.tickets ?? opts.input?.tickets ?? []).map((t) => t.key);
    if (tooManyTickets([{ key }, ...more.map((k) => ({ key: k }))])) return TOO_MANY_TICKETS;
    // Any of the request's issues may have its task already (the primary looked up first); only a hit on the primary may start it.
    // Not async: the lookup and what follows it must not give another request a turn in between.
    const answerExisting = (primary: string): { result: IssueTaskResult } | Promise<{ result: IssueTaskResult }> | undefined => {
      let existing: KanbanTask | undefined;
      let onPrimary = true;
      for (const [i, k] of [primary, ...more].entries()) {
        existing = ctx.repo.findTaskByTicket(project, k);
        if (existing) { onPrimary = i === 0; break; }
      }
      if (!existing) return undefined;
      const id = existing.id;
      // Made before (on the kanban, or a start that failed): one in To do starts now, at the desk asked for; any other (running, done, archived) is only named.
      if (opts.task || !opts.start || !onPrimary || existing.status !== 'todo') return { result: { taskId: id, existed: true } };
      // Its issue is taken by the engine's start hook (taskStarted), as for any task that starts.
      return ctx.engine.start(id, who, startOpts).then((err) => {
        ctx.taskChanged(id);
        wallChanged(project);
        const failed = typeof err === 'string' && err;
        return { result: { taskId: id, existed: true, ...(failed ? { startError: failed } : { started: true }) } };
      });
    };
    const found = answerExisting(key);
    if (found) return found;
    let issue = find(project, key) ?? (await browsing.load(project, key));
    if (!issue && opts.refresh !== false) issue = (await refresh(project)).items.find((i) => i.key === key);
    if (!issue) return `${key} isn't among the project's issues (any more)`;
    // The lookup above awaited: someone may have made one of the issues' tasks meanwhile (createBoardTask is synchronous up to creating it).
    // The task is made with the key the source answered with, which may differ from the one asked for.
    const raced = answerExisting(issue.key);
    if (raced) return raced;
    if (opts.task) {
      const form = opts.task;
      const note = form.description?.trim().slice(0, KANBAN_LIMITS.description);
      const source = issueDescription(issue, readsTicket(project, issue, form.tool, form.review?.tool));
      const description = (note ? `${note}\n\n${source}` : source).slice(0, KANBAN_LIMITS.description);
      const made = await createBoardTask(
        ctx,
        { ...form, project, title: taskTitle(form.title || issue.title), description, ticket: issue.key, ticketUrl: issue.url },
        who,
        { start: opts.start, deskId: opts.deskId, event: { ticket: issue.key } },
      );
      if (typeof made === 'string') return made;
      bindTicket(ctx, project, issue);
      ctx.broadcast(message(project), project);
      wallChanged(project);
      const r: IssueTaskResult = { taskId: made.task.id, existed: false, ...(made.startError ? { startError: made.startError } : opts.start ? { started: true } : {}) };
      const ticket = issue.key;
      return { result: r, ...(!opts.start ? { claim: () => takeIssueForTask(ctx, { patch, io, find }, project, ticket, who, { status: false }) } : {}) };
    }
    const given = opts.input ?? {};
    const text = given.description?.trim();
    const source = issueDescription(issue, readsTicket(project, issue, given.tool));
    const made = await createIntegrationTask(
      ctx,
      { ...given, project, title: given.title || issue.title, description: text ? `${text}\n\n${source}` : source, ticket: issue.key, ticketUrl: issue.url },
      who,
      opts.start,
      startOpts,
    );
    if (!made.existed) bindTicket(ctx, project, issue);
    ctx.broadcast(message(project), project);
    wallChanged(project);
    const r: IssueTaskResult = { taskId: made.task.id, existed: made.existed, ...(made.startError ? { startError: made.startError } : made.started ? { started: true } : {}) };
    // A started task takes its issue through the engine's start hook (taskStarted); one made without starting is only assigned.
    const ticket = issue.key;
    return { result: r, ...(!opts.start && !made.existed ? { claim: () => takeIssueForTask(ctx, { patch, io, find }, project, ticket, who, { status: false }) } : {}) };
  };

  const loadIssue = async (project: string, key: string, source?: string) => {
    const issue = await browsing.load(project, key, source);
    if (issue) {
      browse(project, issue);
      bindTicket(ctx, project, issue);
    }
    return issue;
  };
  const rememberIssue = (project: string, issue: NormalizedIssue) => {
    const kept = acted.get(project) ?? new Map();
    acted.set(project, kept);
    kept.set(issue.key, { issue, at: now() });
    // What a person's window shows came from Jira (the list, or a fresh read): its tasks are bound to it.
    bindTicket(ctx, project, issue);
  };
  const drafting = draftHandlers(ctx, { find, load: loadIssue, remember: rememberIssue, ...(opts.oneShot ? { run: opts.oneShot } : {}) });

  const plugin: KanbanPlugin = {
    name: 'issues',
    // An agent's POST /office/tasks/create (this plugin owns it: it alone can look an issue up).
    hook: { '/office/tasks/create': agentCreateHook(ctx, createFromIssue, find), '/office/tasks/issue': agentIssueHook(ctx, { io, find }) },
    ws: {
      ...browsing.ws,
      ...drafting.ws,
      ...jiraConnectionHandlers(ctx, doFetch, browsing.connectionsChanged),
      ...issueActionHandlers(ctx, {
        find,
        load: loadIssue,
        patch,
        io,
        remember: rememberIssue,
        // The list's copy (the same key from the same source) is replaced by the fresh one whole (a field the source emptied is
        // left out of the fresh copy, and must not stay from the old one), and the browsers and the board hear of it;
        // a change made here that no fetch has confirmed yet still shows over it (the overlay).
        refreshed: (project, issue) => {
          const s = cache.get(project);
          if (!s?.items.some((i) => i.key === issue.key && i.sourceId === issue.sourceId)) return;
          cache.set(project, { ...s, items: s.items.map((i) => (i.key === issue.key && i.sourceId === issue.sourceId ? issue : i)) });
          ctx.broadcast(message(project), project);
          wallChanged(project);
          refreshWall(project);
        },
      }),
      'kanban.issues.list': (c, m) => {
        if (!ctx.project(m.project)) return fail(c, m.rid, `There's no project ${m.project}`);
        asked.set(m.project, now());
        const sources = ctx.settings.project(m.project).issueSources;
        if (sources.length && due(m.project)) void refresh(m.project).catch(() => {});
        c.send(message(m.project, m.rid));
      },
      'kanban.issues.refresh': async (c, m) => {
        if (!ctx.project(m.project)) return fail(c, m.rid, `There's no project ${m.project}`);
        asked.set(m.project, now());
        await refresh(m.project);
        c.send(message(m.project, m.rid));
      },
      'kanban.issues.createTask': async (c, m) => {
        if (!ctx.project(m.project)) return fail(c, m.rid, `There's no project ${m.project}`);
        // A repeat (same `once`) is answered with the first creation's result, and its claim doesn't run again.
        let claim: (() => Promise<void>) | undefined;
        const make = async (): Promise<CreateAnswer | string> => {
          const made = await createFromIssue(m.project, m.issueKey, c, { start: m.start, deskId: m.deskId, task: m.task });
          if (typeof made === 'string') return made;
          claim = made.claim;
          const r = made.result;
          return { taskId: r.taskId, existed: r.existed, ...(r.startError ? { startError: r.startError } : r.started ? { started: true } : {}) };
        };
        // The same key sent for another issue, for a plain task, or with the form's fields changed is `changed`.
        const { value: made, changed } = await onceFor(ctx).run(c, m.once, make, requestPrint('issue', { project: m.project, issueKey: m.issueKey, task: m.task ?? null, start: !!m.start }));
        if (typeof made === 'string') return fail(c, m.rid, made);
        // The key's first request asked for something else (a plain task, another issue's, or this one before the form changed): that task, said to be the earlier one, so the browser keeps the form.
        ok(c, m.rid, changed ? { taskId: made.taskId, earlier: true } : made);
        // Set by this call's own creation only: a repeat never ran `make`.
        await claim?.();
      },
    },
    async taskStarted(taskId, who) {
      const task = ctx.repo.getTask(taskId);
      // Every linked issue, one after another (takeIssueForTask catches its own failures, so one never stops the rest).
      if (task) for (const key of ticketKeys(task)) await takeIssueForTask(ctx, { patch, io, find }, task.project, key, who, { status: true });
    },
    start() {
      setWallProvider({
        started: async (project, key, env) => {
          const took = await takeIssue({ statusIo: statusIoFor(io(project), env), key, sources: ctx.settings.project(project).issueSources, status: true });
          for (const m of took.moved) announce(ctx, patch, project, key, '📋', `${key} moved to ${m.to} on ${m.board}`);
          return took.warnings.join(' · ') || undefined;
        },
        board: wall,
        watch,
        refresh: (project) => void (hasSources(project) ? refresh(project).catch(() => {}) : undefined),
        forget: (project) => void walls.delete(project),
        known: (project, key) => find(project, key) !== undefined,
        sourcesChanged,
      });
      timer = setInterval(() => {
        for (const def of ctx.projects()) {
          if (!ctx.settings.project(def.id).issueSources.length) continue;
          if (due(def.id)) void refresh(def.id).catch(() => {});
        }
        for (const def of ctx.projects()) sweep(def.id);
      }, TICK_MS);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      drafting.stop();
      for (const t of settling.values()) clearTimeout(t);
      settling.clear();
      setWallProvider(undefined);
    },
  };
  return { plugin, refresh, state, message, wall, watch };
}

/** The issue with a change made through an action applied (`assignee: null` clears it). */
function applyPatch(i: NormalizedIssue, fields: IssuePatch): NormalizedIssue {
  const next = { ...i };
  if (fields.status !== undefined) next.status = fields.status;
  if (fields.assignee === null) delete next.assignee;
  else if (fields.assignee !== undefined) next.assignee = fields.assignee;
  return next;
}

/** A task's description from its issue: the issue's text, then where it came from; `readable` (the agent reads the issue itself) leaves the text out. */
export function issueDescription(issue: NormalizedIssue, readable = false): string {
  const body = readable ? '' : issue.body.trim();
  return `${body ? `${body}\n\n` : ''}Source: ${issue.url}`;
}
