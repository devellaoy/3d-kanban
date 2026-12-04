// POST /office/tasks/create: an agent in the office puts work on the board (the MCP tool create_task,
// `office-tasks create`). It goes the way the board's own create goes (createBoardTask, or
// createFromIssue for an issue, which also assigns the issue to the person), so the task is the same.
// The asking worker's hook token says who it is; a person is named as the creator whenever the office
// can tell who the worker runs as, and the agent is recorded beside them (the `created` event's `via`).

import type { KanbanCaller, KanbanContext, KanbanHookHandler } from '../../registry.js';
import { KANBAN_EFFORTS, KANBAN_TOOLS, isKanbanTool, type KanbanEffort, type KanbanTool, type TaskType } from '../../../../shared/kanban/types.js';
import { GH_REPO_RE } from '../../../../shared/kanban/protocol.js';
import { createBoardTask } from '../../create.js';
import { BODY_MAX, readJson, sendJson } from '../util.js';
import { JIRA_KEY_RE } from './browse/jql.js';
import { abKey, parseAbKey } from '../../../../shared/hosting/workitems.js';
import { Bad } from '../../../../shared/kanban/validate.js';
import { MAX_TASK_TICKETS, TOO_MANY_TICKETS, hasTicket, parseTickets, ticketKeys, tooManyTickets, type TaskTicket } from '../../../../shared/kanban/tickets.js';
import type { NormalizedIssue } from '../../../../shared/kanban/types.js';
import type { IssueCaller, IssueTaskMade, IssueTaskOptions } from './index.js';

const TITLE_MAX = 300;
const DESCRIPTION_MAX = 100_000;
// Any agent may start what it makes (a person asks it to hand work on), in its own project. A task's worker runs unattended, so it
// starts only so many.
const NOTE_OTHER_PROJECT = "Created in To do: an agent may only start tasks in its own project; a person starts it from the board.";
/** How many tasks one task's workers may start, all runs together. */
export const SUBTASK_STARTS_MAX = 5;
const NOTE_TOO_MANY = `Created in To do: a task's workers may start at most ${SUBTASK_STARTS_MAX} tasks; a person starts it from the board.`;

/** An agent's request once checked: the project is an id, the repositories are ids, the issue is a key. */
export interface CreateRequest {
  project: string;
  title?: string;
  description?: string;
  repoIds?: string[];
  /** The issue the task is made from, and the further issues it links (as `tickets` of the task). */
  issue?: string;
  moreIssues?: string[];
  ticket?: string;
  ticketUrl?: string;
  /** Further linked issues beside the primary one (`ticket`, or the issue). */
  tickets?: TaskTicket[];
  tool?: KanbanTool;
  model?: string;
  effort?: KanbanEffort;
  type?: TaskType;
  start: boolean;
  deskId?: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A field that may be left out: its text trimmed (undefined when empty), or why it isn't text. */
function text(body: Record<string, unknown>, field: string, max: number): string | undefined | { error: string } {
  const v = body[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') return { error: `${field} must be text` };
  const t = v.trim();
  if (t.length > max) return { error: `${field} may be at most ${max.toLocaleString('en-US')} characters` };
  return t || undefined;
}

const isError = (v: unknown): v is { error: string } => typeof v === 'object' && v !== null && 'error' in v;

/**
 * The project's GitHub repositories (owner/name), each once (the first spelling kept): its GitHub
 * repository sources' first, as their issues' keys spell them, then its checkouts' remotes (the keys
 * of a source that names none).
 */
function githubRepos(ctx: KanbanContext, project: string): string[] {
  const named = ctx.settings.project(project).issueSources.flatMap((s) => (s.kind === 'github-repo' ? s.repos : []));
  const all = [...named, ...ctx.repos(project).flatMap((r) => (r.kind === 'git' && r.remote ? [r.remote] : []))].filter((r) => GH_REPO_RE.test(r));
  const seen = new Set<string>();
  return all.filter((r) => !seen.has(r.toLowerCase()) && seen.add(r.toLowerCase()));
}

/**
 * An Azure Boards work item as the agent wrote it, against the project's Azure Boards sources:
 * `ab:org/project#12` of one of them (in the source's spelling), or `AB#12` (how Azure DevOps names
 * it in a pull request) when the project has exactly one. Undefined when `raw` is neither.
 */
function azureBoardsKey(ctx: KanbanContext, project: string, raw: string): string | { error: string } | undefined {
  const boards = ctx.settings.project(project).issueSources.flatMap((s) => (s.kind === 'azure-boards' ? [{ org: s.org, project: s.project }] : []));
  const short = /^AB#(\d{1,9})$/i.exec(raw);
  const full = short ? undefined : parseAbKey(raw);
  if (!short && !full) return undefined;
  if (!boards.length) return { error: `The project has no Azure Boards source, so there's no work item ${raw}` };
  if (short) {
    if (boards.length > 1) return { error: `${raw} could be a work item of ${boards.map((b) => `${b.org}/${b.project}`).join(' or ')}: give ab:org/project#${short[1]}` };
    return abKey(boards[0].org, boards[0].project, Number(short[1]));
  }
  const b = boards.find((x) => same(x.org, full!.org) && same(x.project, full!.project));
  if (!b) return { error: `${full!.org}/${full!.project} isn't one of the project's Azure Boards sources (${boards.map((x) => `${x.org}/${x.project}`).join(', ')})` };
  return abKey(b.org, b.project, full!.id);
}

/** An issue as the agent wrote it (12, "#12", "o/app#12", gh:…, ghp:…, a Jira key) as the key the issue sources use, or why not. Only kinds the project has a source for. */
function issueKey(ctx: KanbanContext, project: string, v: unknown): string | { error: string } {
  const raw = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (typeof v !== 'number' && typeof v !== 'string') return { error: 'issue must be an issue number or key' };
  const kinds = new Set(ctx.settings.project(project).issueSources.map((s) => s.kind));
  const repos = githubRepos(ctx, project);
  if (/^#?\d+$/.test(raw)) {
    const n = Number(raw.replace('#', ''));
    if (!Number.isSafeInteger(n) || n <= 0) return { error: `${raw} isn't an issue number` };
    return repos.length === 1 ? `gh:${repos[0]}#${n}` : { error: `${raw} could be an issue of ${repos.length ? repos.join(' or ') : 'any repository'}: give owner/repo#${n}` };
  }
  const gh = /^(?:gh:)?([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})#(\d{1,12})$/.exec(raw);
  if (gh) {
    // GitHub doesn't mind the case, the task's ticket does: O/APP#12 is the issue o/app#12 already has its task for.
    const repo = repos.find((r) => same(r, gh[1]));
    if (!repo && !kinds.has('github-project')) return { error: `${gh[1]} isn't one of the project's GitHub repositories (${repos.join(', ') || 'none'})` };
    return `gh:${repo ?? gh[1]}#${Number(gh[2])}`;
  }
  if (/^ghp:\S+$/.test(raw)) return kinds.has('github-project') ? raw : { error: "The project has no GitHub project board, so there's no ghp: issue" };
  if (JIRA_KEY_RE.test(raw)) return kinds.has('jira') ? raw.toUpperCase() : { error: `The project has no Jira source, so there's no issue ${raw}` };
  const ab = azureBoardsKey(ctx, project, raw);
  if (ab) return ab;
  return { error: `${raw.slice(0, 80)} isn't an issue: give a number, owner/repo#n, a Jira key or an Azure Boards work item (AB#n, ab:org/project#n)` };
}

/** What an agent asked for, checked against the office, or why it can't be done. Pure: nothing is changed. */
export function readCreateRequest(body: unknown, ctx: KanbanContext, floorId: string): CreateRequest | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'Send JSON: {"title": "…", "description": "…"}';
  const b = body as Record<string, unknown>;
  const got = {
    title: text(b, 'title', TITLE_MAX * 4),
    description: text(b, 'description', DESCRIPTION_MAX),
    project: text(b, 'project', 200),
    ticket: text(b, 'ticket', 200),
    ticketUrl: text(b, 'ticketUrl', 2000),
    model: text(b, 'model', 200),
    deskId: text(b, 'desk', 100),
  };
  for (const v of Object.values(got)) if (isError(v)) return v.error;
  const f = got as Record<keyof typeof got, string | undefined>;
  // A title is one line.
  const title = f.title?.replace(/\s+/g, ' ').trim();
  if (title && title.length > TITLE_MAX) return `title may be at most ${TITLE_MAX} characters`;
  if (f.ticketUrl && !/^https?:\/\//i.test(f.ticketUrl)) return 'ticketUrl must be an http(s) link';

  let project = floorId;
  if (f.project) {
    const asked = f.project;
    const def = ctx.project(asked) ?? ctx.projects().find((d) => same(d.name, asked));
    if (!def) return `There's no project ${asked}`;
    project = def.id;
  }
  if (!ctx.project(project)) return `There's no project ${project}`;

  let repoIds: string[] | undefined;
  if (b.repos !== undefined && b.repos !== null) {
    if (!Array.isArray(b.repos) || b.repos.some((r) => typeof r !== 'string')) return 'repos must be a list of repository names';
    const have = ctx.repos(project);
    const ids: string[] = [];
    for (const r of (b.repos as string[]).map((x) => x.trim()).filter(Boolean)) {
      const hit = have.find((x) => x.id === r) ?? have.find((x) => same(x.name, r));
      if (!hit) return `${r} isn't one of the project's repositories (${have.map((x) => x.name).join(', ') || 'none'})`;
      if (!ids.includes(hit.id)) ids.push(hit.id);
    }
    if (ids.length) repoIds = ids;
  }

  // `issue` and `issues` together: the first makes the task, the others are linked to it.
  const asked: unknown[] = [];
  if (b.issue !== undefined && b.issue !== null && b.issue !== '') asked.push(b.issue);
  if (b.issues !== undefined && b.issues !== null) {
    if (!Array.isArray(b.issues)) return 'issues must be a list of issue numbers or keys';
    asked.push(...b.issues);
  }
  if (asked.length > MAX_TASK_TICKETS) return `at most ${MAX_TASK_TICKETS} issues can be linked to a task`;
  const keys: string[] = [];
  for (const v of asked) {
    const key = issueKey(ctx, project, v);
    if (isError(key)) return key.error;
    if (!keys.some((k) => same(k, key))) keys.push(key);
  }
  const [issue, ...moreIssues] = keys;
  let tickets: TaskTicket[] | undefined;
  if (b.tickets !== undefined && b.tickets !== null) {
    try {
      tickets = parseTickets(b.tickets);
    } catch (e) {
      if (e instanceof Bad) return e.message;
      throw e;
    }
  }
  if (!issue) {
    if (!title) return 'title is required (or give an issue)';
    if (!f.description) return 'description is required (or give an issue): say what is to be done, as the worker has nothing else to go on';
  }

  let tool: KanbanTool | undefined;
  if (b.provider !== undefined && b.provider !== null) {
    if (!isKanbanTool(b.provider)) return `provider must be ${KANBAN_TOOLS.slice(0, -1).join(', ')} or ${KANBAN_TOOLS[KANBAN_TOOLS.length - 1]}, not ${String(b.provider).slice(0, 40)}`;
    tool = b.provider;
  }
  let effort: KanbanEffort | undefined;
  if (b.effort !== undefined && b.effort !== null) {
    if (!KANBAN_EFFORTS.includes(b.effort as KanbanEffort)) return `effort must be one of ${KANBAN_EFFORTS.join(', ')}`;
    effort = b.effort as KanbanEffort;
  }
  let type: TaskType | undefined;
  if (b.type !== undefined && b.type !== null) {
    if (b.type !== 'implement' && b.type !== 'investigate') return 'type must be implement or investigate';
    type = b.type;
  }
  if (b.start !== undefined && typeof b.start !== 'boolean') return 'start must be true or false';
  if (f.deskId && b.start !== true) return 'desk only goes with start';

  return {
    project,
    ...(title ? { title } : {}),
    ...(f.description ? { description: f.description } : {}),
    ...(repoIds ? { repoIds } : {}),
    ...(issue ? { issue } : {}),
    ...(moreIssues.length ? { moreIssues } : {}),
    ...(f.ticket ? { ticket: f.ticket } : {}),
    ...(f.ticketUrl ? { ticketUrl: f.ticketUrl } : {}),
    ...(tickets?.length ? { tickets } : {}),
    ...(tool ? { tool } : {}),
    ...(f.model ? { model: f.model } : {}),
    ...(effort ? { effort } : {}),
    ...(type ? { type } : {}),
    start: b.start === true,
    ...(f.deskId ? { deskId: f.deskId } : {}),
  };
}

/** Why task `parentId`'s worker may not start a task (undefined: it may): it has started SUBTASK_STARTS_MAX. */
function subtaskStartBlocked(ctx: KanbanContext, parentId: number): string | undefined {
  const starts = ctx.repo.listEvents(parentId, SUBTASK_STARTS_MAX * 400).filter((e) => e.kind === 'subtask.started').length;
  return starts >= SUBTASK_STARTS_MAX ? NOTE_TOO_MANY : undefined;
}

type CreateFromIssue = (project: string, key: string, who: IssueCaller, opts?: IssueTaskOptions) => Promise<IssueTaskMade | string>;

/** The route handler; `createFromIssue` is the issues plugin's own (it alone can look an issue up). */
export function agentCreateHook(ctx: KanbanContext, createFromIssue: CreateFromIssue, find?: (project: string, key: string) => NormalizedIssue | undefined): KanbanHookHandler {
  return async (req, res, url, hook) => {
    // This plugin answers the whole prefix, so a neighbour like /office/tasks/createX isn't left to the refs plugin's 405.
    if (url.pathname !== '/office/tasks/create') return sendJson(res, 404, { error: 'Not found' }), true;
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' }), true;
    const body = await readJson(req, BODY_MAX);
    if (typeof body === 'string') return sendJson(res, 400, { error: body }), true;
    const asked = readCreateRequest(body, ctx, hook.floorId);
    if (typeof asked === 'string') return sendJson(res, 400, { error: asked }), true;
    const { issue, moreIssues, tickets, start: wantsStart, deskId, project, ...rest } = asked;
    // With an issue, a typed ticket is only linked beside it (the issue is the primary one).
    const { ticket: typed, ticketUrl: typedUrl, ...noTicket } = rest;
    const input = issue ? noTicket : rest;
    // The further issues, with the link the office knows for them, then the ones typed; the primary is the issue (or the ticket).
    const extra = [...(moreIssues ?? []).map((key): TaskTicket => { const url = find?.(project, key)?.url; return url ? { key, url } : { key }; }), ...(issue && typed ? [{ key: typed, ...(typedUrl ? { url: typedUrl } : {}) }] : []), ...(tickets ?? [])];

    if (tooManyTickets([...(issue ? [{ key: issue }] : rest.ticket ? [{ key: rest.ticket }] : []), ...extra])) return sendJson(res, 400, { error: TOO_MANY_TICKETS }), true;

    const agent = hook.name ?? hook.workerId;
    const parentId = hook.taskId;
    const parent = parentId !== undefined ? ctx.repo.getTask(parentId) : undefined;
    // Who the task is the work of: the person the agent runs as; else whoever made the task it works for; else the person who hired it at a desk (hiredBy, set for a person's hire only); else the agent.
    const createdBy = hook.accountName ?? parent?.createdBy ?? (parentId === undefined && !hook.station && hook.hiredBy ? hook.hiredBy : agent);
    const who: IssueCaller & KanbanCaller = { name: createdBy, admin: false, ...(hook.accountId ? { accountId: hook.accountId } : {}), warn: (t) => ctx.toast(hook.floorId, t, 'warn') };
    // Any agent starts what it makes, in its own project; a task's worker at most SUBTASK_STARTS_MAX, so one task can't start tasks without end.
    const blocked = wantsStart && parent ? subtaskStartBlocked(ctx, parent.id) : undefined;
    const why = blocked ?? (wantsStart && project !== hook.floorId ? NOTE_OTHER_PROJECT : undefined);
    const start = wantsStart && !why;
    const refused = why ? `${why}${deskId ? " The desk wasn't used." : ''}` : undefined;
    const event = { via: agent, viaWorker: hook.workerId, ...(parentId !== undefined ? { viaTask: parentId } : {}) };

    /** The agent's answer, and what the floor and the parent task hear. */
    const finish = (taskId: number, existed: boolean, started: boolean, startError: string | undefined, holds?: string) => {
      const task = ctx.repo.getTask(taskId)!;
      // Counted against the parent's SUBTASK_STARTS_MAX.
      if (parent && started && !startError) ctx.repo.appendEvent(parent.id, 'subtask.started', { taskId: task.id, by: agent });
      if (!existed) {
        ctx.toast(hook.floorId, `📋 ${agent} created task #${task.id} “${task.title}”`, 'info');
        if (parent) {
          ctx.repo.appendEvent(parent.id, 'subtask.created', { taskId: task.id, by: agent });
          ctx.repo.addComment({ taskId: parent.id, authorKind: 'system', authorName: 'Kanban', kind: 'status', text: `Created #${task.id} “${task.title}”` });
          ctx.taskChanged(parent.id);
        }
      }
      const note = [holds ? `Task #${task.id} already has ${holds}: nothing was made.` : existed && !started ? `Task #${task.id} was made from this ${issue ? 'issue' : 'ticket'} before.` : '', refused].filter(Boolean).join(' ');
      sendJson(res, 200, {
        ok: true,
        task: { id: task.id, title: task.title, status: task.status, runState: task.runState, project: task.project, ...(task.ticket ? { ticket: task.ticket, tickets: ticketKeys(task) } : {}), url: `/kanban?task=${task.id}` },
        existed,
        started: started && !startError,
        queued: task.runState === 'queued',
        ...(startError ? { startError } : {}),
        ...(note ? { note } : {}),
      });
    };

    if (issue) {
      // refresh: false, as a wrong key from an agent mustn't cost the project a full fetch of its sources.
      const made = await createFromIssue(project, issue, who, { start, deskId, refresh: false, input: { ...input, ...(extra.length ? { tickets: extra } : {}), event } });
      if (typeof made === 'string') return sendJson(res, 400, { error: made }), true;
      // The answer goes before the issue is assigned, so a slow GitHub can't time the agent out into asking again.
      const r = made.result;
      const had = r.existed ? ctx.repo.getTask(r.taskId) : undefined;
      finish(r.taskId, r.existed, !!r.started, r.startError, had && !hasTicket(had, issue) ? extra.find((t) => hasTicket(had, t.key))?.key : undefined);
      await made.claim?.();
      return true;
    }
    // Any of the request's issues may have its task already (the primary looked up first); only a hit on the primary may start it.
    const keysAsked = [...(rest.ticket ? [rest.ticket] : []), ...extra.map((t) => t.key)];
    const at = keysAsked.findIndex((k) => ctx.repo.findTaskByTicket(project, k));
    const found = at < 0 ? undefined : ctx.repo.findTaskByTicket(project, keysAsked[at]);
    if (found) {
      // The ticket has its task already: that one, started if it waits in To do, a start is allowed and the hit was the primary.
      const mayStart = start && at === 0;
      const err = mayStart && found.status === 'todo' ? await ctx.engine.start(found.id, who, deskId ? { deskId } : undefined) : undefined;
      if (mayStart && found.status === 'todo') ctx.taskChanged(found.id);
      const startError = typeof err === 'string' && err ? err : undefined;
      finish(found.id, true, mayStart && found.status === 'todo' && !startError, startError, at > 0 ? keysAsked[at] : undefined);
      return true;
    }
    const made = await createBoardTask(ctx, { ...input, ...(extra.length ? { tickets: extra } : {}), project, title: input.title! }, who, { start, deskId, event });
    if (typeof made === 'string') return sendJson(res, 400, { error: made }), true;
    finish(made.task.id, false, start && !made.startError, made.startError);
    return true;
  };
}
