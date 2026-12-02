// POST /office/tasks/env: what `office-tasks env ...` asks of the office, from a task worker. The target
// of a run is the CALLING worker's worktree (a pull-request reviewer's is not its task's workspace), the
// task is the worker's own. Every operation answers at once; runs are followed with status and logs.
//   {op: 'list'}                          scripts with their states, the variables, the info
//   {op: 'run', script, draft?, force?, in?}   starts a script (in: another worktree of the caller's, inside its workspace, to run in; (draft: the generation task's draft folder; force: run a setup again
//                                         in a worktree that is set up already); answers the run's id and the script that was
//                                         started (a version switch may start another id than the one asked for)
//   {op: 'status', script?, runId?}  {op: 'stop', script}  {op: 'logs', script, runId?, from?}  {op: 'show', script, draft?}
//                                         with a runId, status and logs are THAT run's (its final state stays; its log only while
//                                         no later run of the script has taken the log file over); without one, the latest run of
//                                         the script for the caller's worktree, else the latest
//   {op: 'info'}  {op: 'info-set', label, value, secret?}
//   {op: 'publish', dir}                  the generation task only

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { ENV_SCRIPT_ID_RE, type EnvScript } from '../../../../shared/kanban/env.js';
import type { KanbanHookCaller, KanbanHookHandler } from '../../registry.js';
import { grantDir } from '../../uploads.js';
import { readJson, sendJson } from '../util.js';
import type { EnvCore } from './core.js';
import type { EnvGenerator } from './generate.js';
import { taskWorkspace, wsDirs, type EnvWorkspace } from './params.js';
import { allocateSlot, getInfo, hasTaskEnv, isPrepared, projectScripts, readDraftSet, readLog, readTaskState, runDirs, setInfo, taskScripts, type ScriptSet } from './store.js';

class Refused extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** A run id as the runner makes them (see RunBook.newId). */
const RUN_ID_RE = /^[a-z0-9]{1,40}$/;

const within = (root: string, p: string) => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const real = (p: string): string | undefined => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

export function envHook(core: EnvCore, gen: EnvGenerator): KanbanHookHandler {
  const { ctx } = core;

  /** The workspace a run goes to: the calling worker's own, else the task's. */
  const target = (who: KanbanHookCaller, task: NonNullable<ReturnType<typeof ctx.repo.getTask>>): EnvWorkspace => {
    const own = core.workerWorkspace(who, task);
    if (own) return own;
    const ws = core.browserWorkspace(task);
    if (typeof ws !== 'string') return ws;
    const def = ctx.project(task.project);
    if (!def) throw new Refused(`There's no project ${task.project}`, 404);
    return taskWorkspace(def, task);
  };

  /** The repository a checkout belongs to, as git knows it (the folder all its worktrees share); undefined when it is no checkout. */
  const gitSays = (dir: string, ...what: string[]): string | undefined => {
    try {
      return real(execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', ...what], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    } catch {
      return undefined;
    }
  };
  const commonDir = (dir: string) => gitSays(dir, '--git-common-dir');

  /**
   * The caller's workspace with one repository's folder replaced by `raw`: another worktree of that repository the caller made inside
   * its own workspace (a pull request's head beside the target branch it tests against). The scripts then run THAT code: the folder they
   * start in (a workspace of one repository) and the repository's OFFICE_REPO_<ID>_DIR are it.
   */
  const inWorktree = (ws: EnvWorkspace, raw: unknown): EnvWorkspace => {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) throw new Refused('Give the worktree to run in as an absolute path');
    const dir = real(raw);
    if (!dir || !statSync(dir).isDirectory()) throw new Refused(`There's no folder ${raw}`);
    const roots = wsDirs(ws).map(real).filter((r): r is string => !!r);
    if (!roots.some((r) => within(r, dir))) throw new Refused('--in takes a worktree inside your own workspace folder');
    // The top of a worktree, not a folder inside one (which would be the caller's own code under another name).
    const common = gitSays(dir, '--show-toplevel') === dir ? commonDir(dir) : undefined;
    const repo = common ? ws.repos.find((r) => commonDir(r.dir) === common) : undefined;
    if (!repo) throw new Refused(`${raw} is not (the top folder of) a worktree of one of this task's repositories`);
    if (real(repo.dir) === dir) return ws;
    return { dir: ws.dir === repo.dir ? dir : ws.dir, repos: ws.repos.map((r) => (r === repo ? { ...r, dir } : r)) };
  };

  /** A draft folder: inside the task's grant folder or the caller's worktree, real paths, no symlinked script files. */
  const draft = (who: KanbanHookCaller, taskId: number, raw: unknown): { dir: string; set: ScriptSet } => {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) throw new Refused('Give the draft folder as an absolute path');
    const dir = real(raw);
    if (!dir || !statSync(dir).isDirectory()) throw new Refused(`There's no folder ${raw}`);
    const own = core.workerWorkspace(who);
    const roots = [grantDir(ctx.filesDir, taskId), ...(own ? [own.dir, ...own.repos.map((r) => r.dir)] : [])].map(real).filter((r): r is string => !!r);
    if (!roots.some((r) => within(r, dir))) throw new Refused('A draft must be a folder in this task\'s folder of files or in your worktree');
    const set = readDraftSet(dir);
    if (typeof set === 'string') throw new Refused(set);
    for (const s of set.manifest.scripts) if (lstatSync(path.join(dir, s.file)).isSymbolicLink()) throw new Refused(`${s.file} is a symbolic link: a draft holds real files`);
    return { dir, set };
  };

  /** A script id of a request: a script id and nothing else (it names a log file). */
  const scriptId = (id: unknown): string => {
    if (typeof id !== 'string' || !id) throw new Refused('Say which script: script');
    if (!ENV_SCRIPT_ID_RE.test(id)) throw new Refused('script must be a script id');
    return id;
  };

  const runIdOf = (id: unknown): string => {
    if (typeof id !== 'string' || !RUN_ID_RE.test(id)) throw new Refused('runId must be a run id');
    return id;
  };

  /** A run's state for the answer: the run's own (a queued one reads as running). */
  const runState = (taskId: number, runId: string) => {
    const info = core.runner.runInfo(taskId, runId);
    if (!info) throw new Refused(`There's no run ${runId} (the office may have been restarted since: ask without it)`, 404);
    const { script, queued, superseded, ...state } = info;
    return { script, queued, superseded, state };
  };

  const scriptOf = (set: ScriptSet | undefined, raw: unknown): EnvScript => {
    const id = scriptId(raw);
    const s = set?.manifest.scripts.find((x) => x.id === id);
    if (!s) throw new Refused(`There's no script ${id}${set ? ` (they are: ${set.manifest.scripts.map((x) => x.id).join(', ')})` : ''}`, 404);
    return s;
  };

  async function handle(who: KanbanHookCaller, b: Record<string, unknown>): Promise<unknown> {
    if (!who.taskId) throw new Refused("office-tasks env works for a kanban task's own worker");
    const task = ctx.repo.getTask(who.taskId);
    if (!task) throw new Refused(`There's no task #${who.taskId}`, 404);
    const isGen = core.genTaskId(task.project) === task.id;
    const op = b.op;
    // The scripts this task runs: its snapshot, else the project's.
    const set = taskScripts(ctx.filesDir, task.id) ?? projectScripts(ctx.filesDir, task.project);
    const needSet = () => {
      if (!set) throw new Refused(`Project ${task.project} has no environment scripts${isGen ? ' yet: write and publish them (see your task)' : ''}`, 404);
      return set;
    };
    switch (op) {
      case 'list': {
        const view = core.view(task.id);
        return {
          ok: true,
          task: task.id,
          project: task.project,
          workspace: target(who, task).dir,
          slot: view?.slot ?? 0,
          key: view?.key,
          scripts: (view?.scripts ?? []).map((s) => ({ id: s.id, kind: s.kind, label: s.label, ...(s.needs?.length ? { needs: s.needs } : {}), ...(s.url ? { url: s.url } : {}), ...s.run })),
          params: view?.params ?? {},
          info: getInfo(ctx.filesDir, task.id),
          ...(set ? {} : { note: `Project ${task.project} has no environment scripts` }),
        };
      }
      case 'run': {
        let use: ScriptSet | undefined;
        if (b.draft !== undefined) {
          if (!isGen) throw new Refused('--draft is only for the task that makes the environment scripts', 403);
          use = draft(who, task.id, b.draft).set;
        } else needSet();
        const script = scriptOf(use ?? set, b.script);
        const ws = b.in === undefined ? target(who, task) : inWorktree(target(who, task), b.in);
        const have = core.runner.state(task.id, script.id);
        // The same folders: the workspace, and (a workspace of several repositories has one folder for all of them) each repository's.
        const params = readTaskState(ctx.filesDir, task.id)?.params;
        const own = have.workspace === ws.dir && (!params || (runDirs(ws.dir, params).length === wsDirs(ws).length && runDirs(ws.dir, params).every((d) => wsDirs(ws).includes(d))));
        // A setup that ran for this worktree (with the task's current snapshot) is not run again by every call: the agent says so with force.
        // The answer is this worktree's own and final: `have` may be another worktree's setup, which the caller must not follow.
        if (!use && script.kind === 'setup' && b.force !== true && !(have.status === 'running' && own) && isPrepared(ctx.filesDir, task.id, ws.dir, wsDirs(ws))) {
          return { ok: true, script: script.id, state: { status: 'ok', workspace: ws.dir }, final: true, note: 'already set up; use --force to run it again' };
        }
        // Newer project scripts replace the task's frozen snapshot only on a setup the agent asks for again (--force) or retries after a failure.
        const explicit = script.kind === 'setup' && (b.force === true || (have.status === 'failed' && own));
        const r = core.run(task, script.id, ws, use, explicit);
        if (typeof r === 'string') throw new Refused(r, 409);
        const busy = (have.status === 'running' || have.status === 'ready') && have.workspace && !own;
        const note = !busy ? undefined : script.kind === 'setup' ? `the setup of ${have.workspace} is running: yours starts when it has ended` : `already running from ${have.workspace}${have.workspace === ws.dir ? ' (another worktree of a repository)' : ''}; stop it first to run it from your worktree`;
        // `script` is the one that was started (a setup that switches to newer scripts may have another id), `runId` this run's own.
        const { runId, script: started, ...state } = r;
        return { ok: true, script: started, runId, state, ...(note ? { note } : {}) };
      }
      case 'status': {
        if (b.runId !== undefined) {
          const rid = runIdOf(b.runId);
          const { script: sid, queued, state } = runState(task.id, rid);
          return { ok: true, script: sid, runId: rid, state, ...(queued ? { queued: true } : {}) };
        }
        if (b.script !== undefined) {
          const sid = scriptId(b.script);
          let ws: string | undefined;
          try {
            ws = target(who, task).dir;
          } catch {
            ws = undefined;
          }
          const rid = core.runner.latestRunId(task.id, sid, ws);
          // The id and the state are one run's: the script's shared state may be another worktree's later run.
          if (rid) {
            const run = runState(task.id, rid);
            return { ok: true, script: sid, runId: rid, state: run.state, ...(run.queued ? { queued: true } : {}) };
          }
          return { ok: true, script: sid, state: core.runner.state(task.id, sid) };
        }
        return { ok: true, states: core.runner.states(task.id) };
      }
      case 'stop': {
        const sid = scriptId(b.script);
        return { ok: true, script: sid, state: core.runner.stop(task.id, sid) };
      }
      case 'logs': {
        const sid = scriptId(b.script);
        const from = b.from === undefined ? 0 : b.from;
        if (!Number.isSafeInteger(from) || (from as number) < 0) throw new Refused('from is a byte offset');
        if (b.runId !== undefined) {
          const run = runState(task.id, runIdOf(b.runId));
          if (run.script !== sid) throw new Refused(`Run ${b.runId} is a run of ${run.script}, not ${sid}`);
          // A queued run has no log yet; a run whose log file a later run has emptied and refilled must not show that run's lines as its own: its final state is the answer.
          if (run.queued || run.superseded) return { ok: true, text: '', next: from, size: 0, state: run.state, ...(run.superseded ? { superseded: true } : {}) };
        }
        return { ok: true, ...readLog(ctx.filesDir, task.id, sid, from as number) };
      }
      case 'show': {
        const use = b.draft !== undefined ? (isGen ? draft(who, task.id, b.draft).set : undefined) : needSet();
        if (!use) throw new Refused('--draft is only for the task that makes the environment scripts', 403);
        const s = scriptOf(use, b.script);
        return { ok: true, id: s.id, kind: s.kind, label: s.label, file: s.file, content: readFileSync(path.join(use.dir, s.file), 'utf8') };
      }
      case 'info':
        return { ok: true, items: getInfo(ctx.filesDir, task.id) };
      case 'info-set': {
        if (typeof b.label !== 'string' || typeof b.value !== 'string') throw new Refused('Give label and value');
        if (!set && !isGen) throw new Refused(`Project ${task.project} has no environment scripts`, 404);
        if (!hasTaskEnv(ctx.filesDir, task.id) && !allocateSlot(ctx.filesDir, task.id)) throw new Refused('All the task environment slots are taken', 409);
        const items = setInfo(ctx.filesDir, task.id, { label: b.label, value: b.value, ...(b.secret === true ? { secret: true } : {}) });
        if (typeof items === 'string') throw new Refused(items);
        core.push(task.id);
        return { ok: true, items };
      }
      case 'publish': {
        if (!isGen) throw new Refused('Only the task that makes the environment scripts can publish them', 403);
        const { dir } = draft(who, task.id, b.dir);
        const done = gen.publish(task.id, task.project, dir);
        if (typeof done === 'string') throw new Refused(done, 409);
        return { ok: true, ...done };
      }
      default:
        throw new Refused('op is one of list, run, status, stop, logs, show, info, info-set, publish');
    }
  }

  return async (req, res, url, who) => {
    if (url.pathname !== '/office/tasks/env') return sendJson(res, 404, { error: 'Not found' }), true;
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' }), true;
    const body = await readJson(req);
    if (typeof body === 'string' || !body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: typeof body === 'string' ? body : 'Send a JSON object with op' }), true;
    try {
      sendJson(res, 200, await handle(who, body as Record<string, unknown>));
    } catch (e) {
      if (e instanceof Refused) sendJson(res, e.status, { error: e.message });
      else {
        console.error(`agent-office: office-tasks env failed: ${(e as Error).message}`);
        sendJson(res, 500, { error: `Something went wrong: ${(e as Error).message}` });
      }
    }
    return true;
  };
}
