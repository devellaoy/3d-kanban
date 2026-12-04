// What the parts of the env plugin (lifecycle, routes, hook route, generation) share: the runner, the
// environment a script starts from, the view of a task's environment for browsers, and the one place a
// run is prepared (slot, script snapshot, variables) so a button, an agent's call and the lifecycle all
// start a script the same way.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { realish } from '../../../worktree-home.js';
import type { TaskEnvView } from '../../../../shared/kanban/env.js';
import { parseRepoFloorId } from '../../../../shared/kanban/repofloor.js';
import { sameRepo } from '../../../../shared/floors.js';
import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { workerHostEnv } from '../../../hosting/index.js';
import { worktreeDir } from '../../../worktrees.js';
import { isFolderProject, taskRepos } from '../../engine/compose.js';
import { childEnv } from '../../../workers/env.js';
import { kanbanWorkerEnv } from '../../workers.js';
import type { KanbanContext, KanbanHookCaller } from '../../registry.js';
import { KeptWorkspaces } from './kept.js';
import { envKey, envParams, taskFields, taskWorkspace, wsDirs, type EnvTaskFields, type EnvWorkspace } from './params.js';
import { EnvRunner, type EnvRunRequest, type EnvStarted } from './runner.js';
import { allocateSlot, contentHash, getInfo, hasTaskEnv, isPrepared, projectScripts, readProjectRecord, readTaskState, removeTaskEnv, stateProject, taskScripts, updateTaskState, writeSnapshot, type ScriptSet, type TaskEnvState } from './store.js';

/** How long a start script waits for the setup it needs (the runner's own limit is 30 minutes). */
const SETUP_WAIT_MS = 31 * 60_000;

/** The statuses of a task that is being worked on: its environment is set up and its scripts can be run. */
export const ENV_ACTIVE: ReadonlySet<string> = new Set(['in_progress', 'waiting', 'review']);

/** The task's card calls for its environment to be cleaned up and removed (done, archived, or in To do without a workspace): nothing new runs for it. */
export const taskEnded = (task: Pick<KanbanTask, 'status' | 'workspace'>): boolean => task.status === 'done' || task.status === 'archived' || (task.status === 'todo' && !task.workspace);

/** Where a cleanup of an environment that may exist starts: the folder it was made in while that is there (a kept worktree may be gone), else `fallback`. */
export const cleanupDir = (st: Pick<TaskEnvState, 'workspace' | 'lastWorkspace'> | undefined, fallback: string): string => [st?.workspace, st?.lastWorkspace?.dir].find((d) => d && existsSync(d)) ?? fallback;

/** `dir` is `root` or in it. */
const within = (root: string, dir: string) => {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** What a run needs once its slot, scripts and variables are settled. */
export interface PreparedEnv {
  slot: number;
  set: ScriptSet;
  params: Record<string, string>;
  /** `set` is a draft that is not the task's (frozen) snapshot: only its cleanup may run. */
  foreign?: boolean;
}

/** The scripts a run of a task uses now (EnvCore.scripts). */
export interface TaskScripts {
  set: ScriptSet;
  /** `snapshot`: the task's own copy; `newest`: the project's (or the draft), which becomes the snapshot when a run is prepared; `foreign`: a draft that differs from the frozen snapshot. */
  from: 'snapshot' | 'newest' | 'foreign';
}

export class EnvCore {
  readonly runner: EnvRunner;
  /** The worktrees a pull-request review's task keeps (kept.ts): the last place a button runs in for a task that has no workspace of its own. */
  readonly kept: KeptWorkspaces;
  /** A project's leftover cleanups changed (set by the plugin: its browsers get the project's status). */
  projectChanged?: (project: string) => void;
  /** How often each task's cleanup had failed when a run last changed: a change of it is a change of the project's leftovers. */
  private failures = new Map<number, number>();

  constructor(readonly ctx: KanbanContext, runnerOpts: Partial<ConstructorParameters<typeof EnvRunner>[0]> = {}) {
    this.kept = new KeptWorkspaces(ctx, () => this.runner, (id, root) => this.cleanIn(id, root));
    this.runner = new EnvRunner({ filesDir: ctx.filesDir, baseEnv: (id) => this.baseEnv(id), onChange: (id) => this.changed(id), ...runnerOpts });
  }

  /** A run of the task changed: its browsers hear it, and the project's too when a cleanup failed or succeeded after failing (whoever started it). */
  private changed(taskId: number): void {
    this.push(taskId);
    const st = readTaskState(this.ctx.filesDir, taskId);
    // A cleanup has succeeded since the one that failed in a leftover workspace: it has nothing left to undo, and goes.
    if (st && !st.dirty && this.kept.leftovers(taskId).length) void this.kept.dropLeftovers(taskId).then(() => this.push(taskId));
    const n = st?.cleanupFailures ?? 0;
    if (n === (this.failures.get(taskId) ?? 0)) return;
    if (n) this.failures.set(taskId, n);
    else this.failures.delete(taskId);
    const project = this.ctx.repo.getTask(taskId)?.project ?? stateProject(st);
    if (project) this.projectChanged?.(project);
  }

  /** The environment a script starts from: a shell tab's (the office's own minus a parent agent's, the office's commands on PATH) with the sign-ins of the task's owner. */
  baseEnv(taskId: number): Record<string, string> {
    // The owner on record goes on when the task's row is gone: its cleanup runs with the sign-ins its setup had.
    const st = readTaskState(this.ctx.filesDir, taskId);
    const owner = this.ctx.repo.getTask(taskId)?.createdByAccount ?? st?.owner ?? undefined;
    const env: Record<string, string> = { ...childEnv(), ...kanbanWorkerEnv() };
    Object.assign(env, workerHostEnv(env, owner));
    const bin = path.join(this.ctx.dataDir, 'bin');
    if (existsSync(bin)) {
      const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
      env[key] = [bin, env[key]].filter(Boolean).join(path.delimiter);
    }
    if (owner) this.ctx.runAs?.apply?.(owner, env, [st?.lastWorkspace?.dir].filter((d): d is string => !!d));
    return env;
  }

  /** The project's generation task, when it has one on record. */
  genTaskId = (project: string): number | undefined => readProjectRecord(this.ctx.filesDir, project)?.genTaskId;

  // --- The view -----------------------------------------------------------------------------------

  /** A task's environment as the browser shows it; undefined when the project has no scripts and the task no environment. */
  view(taskId: number): TaskEnvView | undefined {
    const fd = this.ctx.filesDir;
    const task = this.ctx.repo.getTask(taskId);
    const st = readTaskState(fd, taskId);
    const project = task?.project ?? stateProject(st);
    const snap = taskScripts(fd, taskId);
    const latest = project ? projectScripts(fd, project) : undefined;
    // What a run would use now (see scripts()); the snapshot of a task that is gone.
    const cur = task ? this.scripts(task) : undefined;
    const set = task ? cur?.set : snap;
    if (!set || (!st && !task)) return undefined;
    const scripts = set.manifest.scripts.map((s) => ({ ...s, run: this.runner.state(taskId, s.id) }));
    const cleanup = scripts.find((s) => s.kind === 'cleanup')?.run ?? { status: 'idle' as const };
    // Where a button would run now (browserWorkspace), the task's own workspace first: the browser shows the folder, and nothing runs where there is none.
    const ws = task && !taskEnded(task) ? this.browserWorkspace(task) : undefined;
    // A workspace left by a failed cleanup blocks every script but the cleanup: the buttons stay usable (they say why), and the cleanup runs where the environment was made.
    const blocked = task && !taskEnded(task) && typeof ws !== 'object' && this.blockedBy(taskId) ? st?.lastWorkspace?.dir : undefined;
    return {
      taskId,
      slot: st?.slot ?? 0,
      key: st?.key ?? st?.params?.OFFICE_TASK_KEY ?? (task ? envKey(task) : String(taskId)),
      ...(st?.workspace ? { workspace: st.workspace } : {}),
      prepared: (st?.prepared ?? []).filter((d) => isPrepared(fd, taskId, d)),
      scripts,
      info: st ? getInfo(fd, taskId) : [],
      params: st?.params ?? {},
      cleanup,
      cleanupFailures: st?.cleanupFailures ?? 0,
      scriptsNewer: !!snap && !!latest && cur?.from !== 'newest' && contentHash(snap) !== contentHash(latest),
      ...(typeof ws === 'object' ? { runnable: true, runsIn: ws.dir } : blocked ? { runnable: true, runsIn: blocked } : {}),
      ...(task && taskEnded(task) ? { ended: true } : {}),
    };
  }

  /** The view of a task's environment, or an empty one (no scripts, nothing run) for a task that has none: a tab can always be drawn, and a change always told. */
  viewOrEmpty(taskId: number): TaskEnvView | undefined {
    const view = this.view(taskId);
    if (view) return view;
    const task = this.ctx.repo.getTask(taskId);
    if (!task) return undefined;
    return { taskId, slot: 0, key: envKey(task), prepared: [], scripts: [], info: getInfo(this.ctx.filesDir, taskId), params: {}, cleanup: { status: 'idle' }, cleanupFailures: 0, scriptsNewer: false };
  }

  /**
   * Tells the browsers of the task's project how its environment stands. Also when it has no scripts any more (the last cleanup of
   * an environment whose project's scripts were taken away): the empty view is what ends the running state they show.
   */
  push(taskId: number): void {
    const view = this.viewOrEmpty(taskId);
    if (!view) return;
    const project = this.ctx.repo.getTask(taskId)?.project ?? stateProject(readTaskState(this.ctx.filesDir, taskId));
    if (project) this.ctx.broadcast({ t: 'kanban.env', taskId, view }, project);
  }

  // --- Workspaces ---------------------------------------------------------------------------------

  /** The workspace of the calling worker (its worktree, or the workspace of several), when it has a worktree of its own. */
  workerWorkspace(who: Pick<KanbanHookCaller, 'floorId' | 'workerId'>, task?: Pick<KanbanTask, 'project' | 'repoIds'>): EnvWorkspace | undefined {
    const floor = this.ctx.floor(who.floorId);
    const spec = floor?.workers.shellSpec(who.workerId);
    const wt = spec?.info.worktree;
    if (!floor || !spec || !wt) return undefined;
    const primary = this.ctx.repos(who.floorId)[0];
    const repos: EnvWorkspace['repos'] = [];
    if (primary) repos.push({ id: primary.id, dir: worktreeDir(floor.dir, wt.path), mainDir: primary.dir });
    // The other repositories go by a synthetic floor id (`<project>~<repo>`): their id is the configured one, as in the task's workspace a button runs in.
    const known = this.ctx.repos(who.floorId);
    for (const r of spec.info.repos ?? []) {
      const parsed = parseRepoFloorId(r.floor)?.repo;
      const id = known.find((x) => x.id === parsed)?.id ?? known.find((x) => path.resolve(x.dir) === path.resolve(r.dir))?.id ?? parsed ?? r.name;
      repos.push({ id, dir: worktreeDir(floor.dir, r.path), mainDir: r.dir });
    }
    // The task's plain folders have no worktree: they are in the workspace as they are, as in the one a button runs in (taskWorkspace).
    const def = task && this.ctx.project(task.project);
    if (def) for (const r of taskRepos(def, task)) if (r.kind === 'folder' && !repos.some((o) => o.id === r.id)) repos.push({ id: r.id, dir: r.dir, mainDir: r.dir });
    return { dir: spec.cwd, repos };
  }

  /**
   * The task's own workspace, when it has one to run in now: its worktrees, or for an active task of a folder project (which never
   * gets a workspace: its agents work in the project's folder itself) that folder.
   */
  ownWorkspace(task: KanbanTask): EnvWorkspace | undefined {
    if (!task.workspace && !ENV_ACTIVE.has(task.status)) return undefined;
    const def = this.ctx.project(task.project);
    if (!def || !(task.workspace || isFolderProject(def))) return undefined;
    return taskWorkspace(def, task);
  }

  /**
   * Where a button runs: the task's workspace, else the last one the task's environment used while it is still there, else the worktrees
   * a pull-request review's reviewer kept (never a kept tester's own root: that is the target branch); or why there is none.
   */
  browserWorkspace(task: KanbanTask, forCleanup = false): EnvWorkspace | string {
    const own = this.ownWorkspace(task);
    if (own) return own;
    const st = readTaskState(this.ctx.filesDir, task.id);
    const left = this.kept.leftovers(task.id).map(realish);
    const last = st?.lastWorkspace;
    // A workspace a failed cleanup left is for that cleanup only: never the folder a Run starts in (it is the previous round's code).
    const leftover = !!last && wsDirs(last).some((d) => left.some((r) => within(r, realish(d))));
    if (last && !leftover && wsDirs(last).every((d) => existsSync(d))) return last;
    const kept = this.kept.reviewerWorkspace(task);
    if (kept) return kept;
    // The cleanup of an environment made in a leftover has to start somewhere: it goes where the environment was made (see run).
    if (forCleanup && last) return last;
    return `Task #${task.id} has no workspace yet`;
  }

  // --- Runs ---------------------------------------------------------------------------------------

  /**
   * The task fields the variables come from. The pull requests are the ones under review first (a review task has none of its own:
   * its targets are in the request of its latest `pr.review` event, named by owner/name, here by the project's repository id), then the task's own.
   */
  fields(task: KanbanTask): EnvTaskFields {
    const f = taskFields(task);
    const req = [...this.ctx.repo.listEvents(task.id)].reverse().find((e) => e.kind === 'pr.review')?.data as { request?: { prs?: { repo: string; number: number }[] } } | undefined;
    const targets = Array.isArray(req?.request?.prs) ? req.request.prs : [];
    if (!targets.length) return f;
    const repos = this.ctx.repos(task.project);
    const prs = targets.map((p) => ({ repoId: repos.find((r) => sameRepo(r.remote, p.repo))?.id ?? p.repo, number: p.number }));
    for (const own of f.prs ?? []) if (!prs.some((p) => p.repoId === own.repoId && p.number === own.number)) prs.push(own);
    return { ...f, prs };
  }

  /**
   * The scripts a run of the task uses now. ONE rule: a task's scripts are FROZEN from the moment a setup starts (the environment
   * is dirty: what the setup made may exist) until a cleanup has succeeded, so the cleanup that undoes an environment is of the
   * version that made it. While the environment is clean (and nothing of it runs) every run takes the newest scripts: the project's
   * published ones, or `draft` (the generation task's). A draft that differs from the frozen snapshot is `foreign`: nothing of it
   * runs but its cleanup, which is how a broken cleanup is fixed (it is tried on the environment as it is; once it passes the
   * environment is clean and the draft is taken). Undefined: there are none (the project has none, and the task no environment
   * that its old ones are still for). Reads only; prepare() makes `newest` the snapshot.
   */
  scripts(task: Pick<KanbanTask, 'id' | 'project'>, draft?: ScriptSet): TaskScripts | undefined {
    const fd = this.ctx.filesDir;
    const have = taskScripts(fd, task.id);
    const newest = draft ?? projectScripts(fd, task.project);
    const frozen = !!have && (!!readTaskState(fd, task.id)?.dirty || this.runner.busy(task.id));
    // The project's scripts were taken away: what is left is only for the environment that still exists (its apps, its cleanup).
    if (!newest) return frozen ? { set: have!, from: 'snapshot' } : undefined;
    if (have && contentHash(have) === contentHash(newest)) return { set: have, from: 'snapshot' };
    if (!frozen) return { set: newest, from: 'newest' };
    return draft ? { set: draft, from: 'foreign' } : { set: have!, from: 'snapshot' };
  }

  /** The task's slot, its scripts (see scripts(); the newest become its snapshot here) and variables for a run in `ws`. */
  prepare(task: KanbanTask, ws: EnvWorkspace, draft?: ScriptSet): PreparedEnv | string {
    const fd = this.ctx.filesDir;
    const slot = allocateSlot(fd, task.id);
    if (!slot) return 'All the task environment slots are taken: finish or delete a task that has an environment first';
    const use = this.scripts(task, draft);
    if (!use) return `Project ${task.project} has no published scripts`;
    const set = use.from === 'newest' ? writeSnapshot(fd, task.id, use.set) : use.set;
    const f = this.fields(task);
    // The key is the environment's from its first run to its removal: a ticket changed since must not point the scripts at other names.
    const st = updateTaskState(fd, task.id, (s) => {
      s.lastWorkspace = ws;
      s.project = task.project;
      s.key ??= s.params?.OFFICE_TASK_KEY ?? envKey(f);
      if (task.createdByAccount) s.owner = task.createdByAccount;
    });
    const params = envParams({ filesDir: fd, task: f, slot, workspace: ws, ...(st?.key ? { key: st.key } : {}) });
    return { slot, set, params, ...(use.from === 'foreign' ? { foreign: true } : {}) };
  }

  /**
   * Starts a script of the task in `ws` and returns its state at once (or why it can't start). A start script first has the setup
   * done for `ws`; a cleanup first stops the apps and any setup. `draft`: the generator's draft instead of the project's scripts.
   */
  run(task: KanbanTask, scriptId: string, ws: EnvWorkspace, draft?: ScriptSet): EnvStarted | string {
    const fd = this.ctx.filesDir;
    // Preparing a run makes the task's folder: one that is being given up must not come back.
    if (this.runner.isReleasing(task.id)) return `Task #${task.id}'s environment is being released: nothing can start`;
    // A task that has ended (it may keep its worktree) gets no new environment: nothing would close it again. Only the cleanup of one it still has runs.
    if (taskEnded(task)) {
      const kind = (draft ?? taskScripts(fd, task.id))?.manifest.scripts.find((s) => s.id === scriptId)?.kind;
      if (kind !== 'cleanup' || !hasTaskEnv(fd, task.id)) return `Task #${task.id} isn't being worked on (done, archived or not started): only the cleanup of an environment it still has can run`;
    }
    // A workspace left by a failed cleanup holds the environment that cleanup still has to undo, in its folders and with its variables: nothing
    // but that cleanup starts (preparing any other run would record another folder and other variables over them).
    const left = this.blockedBy(task.id);
    if (left) {
      const set = this.scripts(task, draft)?.set;
      const script = set?.manifest.scripts.find((s) => s.id === scriptId);
      if (script?.kind !== 'cleanup') return `Task #${task.id}'s environment still has to be cleaned up in ${left} (its cleanup failed there): run the cleanup first (office-tasks env run ${set?.manifest.scripts.find((s) => s.kind === 'cleanup')?.id ?? 'cleanup'}), then ${scriptId}`;
    }
    // The environment as it was made, read before this run is recorded over it.
    const was = readTaskState(fd, task.id);
    const p = this.prepare(task, ws, draft);
    if (typeof p === 'string') return p;
    const script = p.set.manifest.scripts.find((s) => s.id === scriptId);
    if (!script) return `There's no script ${scriptId}`;
    if (script.kind === 'cleanup') {
      // What may exist is cleaned where and with what it was made, whoever asks and from whichever worktree; a clean environment has
      // nothing to be faithful to, its cleanup goes where it is asked for.
      if (!was?.dirty) return this.startCleanup(task.id, p.set, ws.dir, p.params);
      return this.startCleanup(task.id, p.set, cleanupDir(was, ws.dir), was.params ?? p.params);
    }
    if (p.foreign) {
      const cleanup = p.set.manifest.scripts.find((s) => s.kind === 'cleanup')?.id ?? 'cleanup';
      return `Task #${task.id}'s environment was made with another version of the scripts, which are kept until a cleanup has succeeded: run the cleanup first (office-tasks env run --draft ${p.set.dir} ${cleanup}; your draft's cleanup is tried on the environment as it is), then ${script.id}`;
    }
    const req: EnvRunRequest = { taskId: task.id, script: scriptId, set: p.set, workspace: ws.dir, params: p.params, dirs: wsDirs(ws) };
    if (script.kind === 'start') req.before = () => this.setupFirst(task.id, req, ws);
    return this.runner.run(req);
  }

  /** What a start script waits for: the setup of its folders, run now unless it has succeeded there. Why the app can't start, if it can't. */
  private async setupFirst(taskId: number, app: EnvRunRequest, ws: EnvWorkspace): Promise<string | undefined> {
    const prepared = () => isPrepared(this.ctx.filesDir, taskId, ws.dir, wsDirs(ws));
    if (prepared()) return undefined;
    const setup = app.set.manifest.scripts.find((s) => s.kind === 'setup');
    if (!setup) return 'The scripts have no setup';
    const r = this.runner.run({ taskId, script: setup.id, set: app.set, workspace: app.workspace, params: app.params, dirs: app.dirs });
    if (typeof r === 'string') return r;
    const got = await this.runner.waitRun(taskId, r.runId, SETUP_WAIT_MS);
    if (got.status !== 'ok') return `The setup ${got.status === 'failed' ? `failed${got.exitCode === undefined ? '' : ` (exit ${got.exitCode})`}` : 'did not finish'}: see its log (office-tasks env logs ${setup.id})`;
    return prepared() ? undefined : 'The setup that ran was for another folder: run this again';
  }

  /** Runs the cleanup of `set`: it stops the task's apps and setups first, and nothing else starts while it runs. */
  startCleanup(taskId: number, set: ScriptSet, workspace: string, params: Record<string, string>): EnvStarted | string {
    const cleanup = set.manifest.scripts.find((s) => s.kind === 'cleanup');
    if (!cleanup) return 'The scripts have no cleanup';
    return this.runner.run({ taskId, script: cleanup.id, set, workspace, params, before: async () => void (await this.runner.stopAll(taskId, (s) => s.kind !== 'cleanup')) });
  }

  /** The folder a failed cleanup left, while the environment is still dirty there (only that cleanup may run); undefined otherwise. */
  private blockedBy(taskId: number): string | undefined {
    return readTaskState(this.ctx.filesDir, taskId)?.dirty ? this.kept.leftovers(taskId)[0] : undefined;
  }

  /**
   * Before a review worker's workspace `root` is removed: when the task's environment is dirty in it (its recorded folders lie inside), the
   * cleanup of the task's own snapshot runs there, with the variables it was made with, and is awaited. True when there is nothing to undo
   * there or the cleanup succeeded (the environment of the task stays, clean, as after a cleanup button); false when it failed or did not
   * finish: the runner has counted it, the user is told, and the workspace must stay for the later cleanup (the lifecycle's) to find.
   */
  async cleanIn(taskId: number, root: string): Promise<boolean> {
    const fd = this.ctx.filesDir;
    const st = readTaskState(fd, taskId);
    const snap = taskScripts(fd, taskId);
    if (!st?.dirty || !st.params || !snap) return true;
    const where = [st.workspace, st.lastWorkspace?.dir, ...(st.lastWorkspace?.repos.map((r) => r.dir) ?? []), st.params.OFFICE_WORKSPACE_DIR].filter((d): d is string => !!d);
    if (!where.some((d) => within(realish(root), realish(d)))) return true;
    // What runs in the folders goes first (a live start script is joined by the next Run whatever its folder).
    await this.runner.stopAll(taskId, (s) => s.kind !== 'cleanup').catch(() => undefined);
    const r = this.startCleanup(taskId, snap, cleanupDir(st, fd), st.params);
    const got = typeof r === 'string' ? undefined : await this.runner.waitRun(taskId, r.runId, SETUP_WAIT_MS);
    if (got?.status === 'ok') {
      this.push(taskId);
      return true;
    }
    const project = this.ctx.repo.getTask(taskId)?.project ?? stateProject(st);
    const msg = `The cleanup of task #${taskId}'s environment ${typeof r === 'string' ? `could not start (${r})` : got?.status === 'failed' ? 'failed' : 'did not finish'}, so its worktree stays until a cleanup succeeds (see its log on the task's Environment tab)`;
    console.error(`agent-office: ${msg}`);
    if (project) this.ctx.toast(project, msg, 'error');
    this.push(taskId);
    return false;
  }

  /** Stops the task's running apps (start scripts); resolves when they have ended. */
  stopApps(taskId: number): Promise<void> {
    return this.runner.stopAll(taskId, (s) => s.kind === 'start');
  }

  /**
   * Gives the task's environment up WITHOUT a cleanup: stops everything it runs, removes its folder (scripts, params, logs, info)
   * and so frees its slot. What the scripts made outside it stays and is for the user to remove. The project it belonged to, if known.
   * Nothing starts for the task from the first stop until the folder is gone (a run asked for meanwhile would outlive its slot), and
   * `settled` is awaited inside that: what the task's lifecycle was doing has ended before anything may start again.
   */
  async release(taskId: number, settled?: () => Promise<void>): Promise<string | undefined> {
    const project = this.ctx.repo.getTask(taskId)?.project ?? stateProject(readTaskState(this.ctx.filesDir, taskId));
    this.runner.setReleasing(taskId, true);
    try {
      await this.runner.stopAll(taskId);
      removeTaskEnv(this.ctx.filesDir, taskId);
      await settled?.();
      removeTaskEnv(this.ctx.filesDir, taskId);
    } finally {
      this.runner.setReleasing(taskId, false);
    }
    this.push(taskId);
    if (project) this.projectChanged?.(project);
    return project;
  }
}
