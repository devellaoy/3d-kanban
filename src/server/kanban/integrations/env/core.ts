// What the parts of the env plugin (lifecycle, routes, hook route, generation) share: the runner, the
// environment a script starts from, the view of a task's environment for browsers, and the one place a
// run is prepared (slot, script snapshot, variables) so a button, an agent's call and the lifecycle all
// start a script the same way.

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { EnvScript, TaskEnvView } from '../../../../shared/kanban/env.js';
import { parseRepoFloorId } from '../../../../shared/kanban/repofloor.js';
import { sameRepo } from '../../../../shared/floors.js';
import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { workerHostEnv } from '../../../hosting/index.js';
import { worktreeDir } from '../../../worktrees.js';
import { isFolderProject, taskRepos } from '../../engine/compose.js';
import { childEnv } from '../../../workers/env.js';
import { kanbanWorkerEnv } from '../../workers.js';
import type { KanbanContext, KanbanHookCaller } from '../../registry.js';
import { envKey, envParams, taskFields, taskWorkspace, wsDirs, type EnvTaskFields, type EnvWorkspace } from './params.js';
import { EnvRunner, type EnvRunRequest, type EnvStarted } from './runner.js';
import { allocateSlot, contentHash, getInfo, hasTaskEnv, isPrepared, projectScripts, readProjectRecord, readTaskState, removeTaskEnv, snapshotFor, stateProject, taskScripts, updateTaskState, writeSnapshot, type ScriptSet } from './store.js';

/** How long a start script waits for the setup it needs (the runner's own limit is 30 minutes). */
const SETUP_WAIT_MS = 31 * 60_000;

/** The statuses of a task that is being worked on: its environment is set up and its scripts can be run. */
export const ENV_ACTIVE: ReadonlySet<string> = new Set(['in_progress', 'waiting', 'review']);

/** The task's card calls for its environment to be cleaned up and removed (done, archived, or in To do without a workspace): nothing new runs for it. */
export const taskEnded = (task: Pick<KanbanTask, 'status' | 'workspace'>): boolean => task.status === 'done' || task.status === 'archived' || (task.status === 'todo' && !task.workspace);

/** What a run needs once its slot, scripts and variables are settled. */
export interface PreparedEnv {
  slot: number;
  set: ScriptSet;
  params: Record<string, string>;
  /**
   * A draft that differs from the snapshot while the snapshot's environment may exist (a setup has started with it, no cleanup has
   * succeeded since): `set` is the draft itself, the snapshot is still the old one (`from`) and `replace` makes the draft the snapshot
   * once the old one's cleanup has succeeded (see switching).
   */
  pending?: { from: ScriptSet; replace(): ScriptSet };
}

/** What the environment was last set up with: read before another version's run is recorded, which would replace it. */
interface WasEnv {
  /** A setup has started with the snapshot and no cleanup has succeeded since. */
  dirty: boolean;
  workspace: string;
  params?: Record<string, string>;
}

export class EnvCore {
  readonly runner: EnvRunner;
  /** A project's leftover cleanups changed (set by the plugin: its browsers get the project's status). */
  projectChanged?: (project: string) => void;
  /** How often each task's cleanup had failed when a run last changed: a change of it is a change of the project's leftovers. */
  private failures = new Map<number, number>();

  constructor(readonly ctx: KanbanContext, runnerOpts: Partial<ConstructorParameters<typeof EnvRunner>[0]> = {}) {
    this.runner = new EnvRunner({ filesDir: ctx.filesDir, baseEnv: (id) => this.baseEnv(id), onChange: (id) => this.changed(id), ...runnerOpts });
  }

  /** A run of the task changed: its browsers hear it, and the project's too when a cleanup failed or succeeded after failing (whoever started it). */
  private changed(taskId: number): void {
    this.push(taskId);
    const st = readTaskState(this.ctx.filesDir, taskId);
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
    const set = snap ?? latest;
    if (!set || (!st && !task)) return undefined;
    const scripts = set.manifest.scripts.map((s) => ({ ...s, run: this.runner.state(taskId, s.id) }));
    const cleanup = scripts.find((s) => s.kind === 'cleanup')?.run ?? { status: 'idle' as const };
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
      scriptsNewer: !!snap && !!latest && contentHash(snap) !== contentHash(latest),
      // As browserWorkspace decides, the cheap parts first: this is made on every change of a run, and asking what kind of project it is reads the checkouts.
      ...(task && !taskEnded(task) && (task.workspace || st?.lastWorkspace || this.ownWorkspace(task)) ? { runnable: true } : {}),
      ...(task && taskEnded(task) ? { ended: true } : {}),
    };
  }

  /** Tells the browsers of the task's project how its environment stands. */
  push(taskId: number): void {
    const view = this.view(taskId);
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

  /** Where a button runs: the task's workspace, else the last one the task's environment used; or why there is none. */
  browserWorkspace(task: KanbanTask): EnvWorkspace | string {
    const own = this.ownWorkspace(task);
    if (own) return own;
    const last = readTaskState(this.ctx.filesDir, task.id)?.lastWorkspace;
    return last ?? `Task #${task.id} has no workspace yet`;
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
   * The task's slot, its script set (its snapshot of the project's, or `draft`) and variables for a run in `ws`. The
   * snapshot is FROZEN: once a setup has started with it, it only changes through the version switch of an explicit
   * setup (see run). A draft (the generation task's) replaces the snapshot when it differs, so closing the task cleans up
   * what the newest draft made; but while the snapshot's environment may exist (dirty), a different draft only replaces it
   * after the old draft's cleanup has succeeded, as with the published scripts (`pending`).
   */
  prepare(task: KanbanTask, ws: EnvWorkspace, draft?: ScriptSet): PreparedEnv | string {
    const fd = this.ctx.filesDir;
    const slot = allocateSlot(fd, task.id);
    if (!slot) return 'All the task environment slots are taken: finish or delete a task that has an environment first';
    /** Records where and for whom this run is, and gives its variables. */
    const settle = (): Record<string, string> => {
      const f = this.fields(task);
      // The key is the environment's from its first run to its removal: a ticket changed since must not point the scripts at other names.
      const st = updateTaskState(fd, task.id, (s) => {
        s.lastWorkspace = ws;
        s.project = task.project;
        s.key ??= s.params?.OFFICE_TASK_KEY ?? envKey(f);
        if (task.createdByAccount) s.owner = task.createdByAccount;
      });
      return envParams({ filesDir: fd, task: f, slot, workspace: ws, ...(st?.key ? { key: st.key } : {}) });
    };
    let set: ScriptSet;
    if (draft) {
      const have = taskScripts(this.ctx.filesDir, task.id);
      if (have && contentHash(have) === contentHash(draft)) set = have;
      else if (have && readTaskState(this.ctx.filesDir, task.id)?.dirty) {
        return { slot, set: draft, params: settle(), pending: { from: have, replace: () => writeSnapshot(fd, task.id, draft) } };
      } else set = writeSnapshot(this.ctx.filesDir, task.id, draft);
    } else {
      const snap = snapshotFor(this.ctx.filesDir, task.id, task.project);
      if (typeof snap === 'string') return snap;
      set = snap;
    }
    return { slot, set, params: settle() };
  }

  /**
   * Starts a script of the task in `ws` and returns its state at once (or why it can't start). A start script
   * first has the setup done for `ws`; a cleanup first stops the apps and any setup. `draft`: the generator's draft instead of the
   * task's snapshot. `explicit`: the setup was asked for (a button, `run setup --force`, a retry after a failure), not run lazily
   * for a new worktree: when the project's scripts have changed and no app runs, the OLD version's cleanup runs first (when a setup
   * has started with it; if it fails, so does this run and the old snapshot stays), then the snapshot is replaced and prepared is
   * reset, then the new setup runs.
   */
  run(task: KanbanTask, scriptId: string, ws: EnvWorkspace, draft?: ScriptSet, explicit = false): EnvStarted | string {
    // Preparing a run makes the task's folder: one that is being given up must not come back.
    if (this.runner.isReleasing(task.id)) return `Task #${task.id}'s environment is being released: nothing can start`;
    // A task that has ended (it may keep its worktree) gets no new environment: nothing would close it again. Only the cleanup of one it still has runs.
    if (taskEnded(task)) {
      const kind = (draft ?? taskScripts(this.ctx.filesDir, task.id))?.manifest.scripts.find((s) => s.id === scriptId)?.kind;
      if (kind !== 'cleanup' || !hasTaskEnv(this.ctx.filesDir, task.id)) return `Task #${task.id} isn't being worked on (done, archived or not started): only the cleanup of an environment it still has can run`;
    }
    const was = this.wasEnv(task.id);
    const p = this.prepare(task, ws, draft);
    if (typeof p === 'string') return p;
    const script = p.set.manifest.scripts.find((s) => s.id === scriptId);
    if (!script) return `There's no script ${scriptId}`;
    const base = { taskId: task.id, set: p.set, workspace: ws.dir, params: p.params };
    if (script.kind === 'cleanup') {
      // What may exist is cleaned where and with what it was made (the last run that made something recorded both), whoever asks and from
      // whichever worktree; a clean environment has nothing to be faithful to, the cleanup goes where it is asked for.
      const [dir, params] = was.dirty ? [was.workspace || ws.dir, was.params ?? p.params] : [ws.dir, p.params];
      if (!p.pending) return this.startCleanup(task.id, p.set, dir, params);
      // A draft that differs from the snapshot while its environment exists: the NEW draft's cleanup is tried on the old environment (the
      // generator fixing a broken cleanup must be able to test the fix); the old snapshot and variables stay until a cleanup succeeds, and
      // then the draft becomes the snapshot so its setup can run.
      const { replace } = p.pending;
      return this.startCleanup(task.id, p.set, dir, params, undefined, (status) => {
        if (status === 'ok' && hasTaskEnv(this.ctx.filesDir, task.id) && !this.runner.isClosing(task.id)) replace();
      });
    }
    const req: EnvRunRequest = { ...base, script: scriptId };
    if (script.kind === 'setup' && explicit && !draft) {
      const next = this.newerScripts(task, p);
      if (next) {
        req.set = next;
        req.script = next.manifest.scripts.find((s) => s.kind === 'setup')!.id;
        this.switching(task, req, p.set, () => snapshotFor(this.ctx.filesDir, task.id, task.project, true), was);
      }
    }
    if (script.kind === 'start' && (p.pending || !isPrepared(this.ctx.filesDir, task.id, ws.dir, wsDirs(ws)))) {
      if (!p.set.manifest.scripts.some((s) => s.kind === 'setup')) return 'The scripts have no setup';
      // Looked at when it runs: a switch before it resets what was prepared, and the setup must be the snapshot's.
      const setupFirst = async (): Promise<string | undefined> => {
        if (isPrepared(this.ctx.filesDir, task.id, ws.dir, wsDirs(ws))) return undefined;
        const setup = req.set.manifest.scripts.find((s) => s.kind === 'setup')!;
        const r = this.runner.run({ ...base, set: req.set, script: setup.id });
        if (typeof r === 'string') return r;
        const got = await this.runner.waitRun(task.id, r.runId, SETUP_WAIT_MS);
        if (got.status !== 'ok') return `The setup ${got.status === 'failed' ? `failed${got.exitCode === undefined ? '' : ` (exit ${got.exitCode})`}` : 'did not finish'}: see its log (office-tasks env logs ${setup.id})`;
        return isPrepared(this.ctx.filesDir, task.id, ws.dir, wsDirs(ws)) ? undefined : 'The setup that ran was for another folder: run this again';
      };
      req.before = setupFirst;
    }
    if (p.pending) this.switching(task, req, p.pending.from, p.pending.replace, was, `Fix the cleanup in your draft and run it: office-tasks env run --draft ${draft!.dir} ${draft!.manifest.scripts.find((s) => s.kind === 'cleanup')?.id ?? 'cleanup'}`);
    return this.runner.run(req);
  }

  /** The environment's variables and workspace as the last run that made something recorded them (read before a new run is recorded over them). */
  private wasEnv(taskId: number): WasEnv {
    const st = readTaskState(this.ctx.filesDir, taskId);
    return { dirty: !!st?.dirty, workspace: st?.workspace ?? st?.lastWorkspace?.dir ?? '', params: st?.params };
  }

  /** Runs the cleanup of `set`: it stops the task's apps and setups first (`keep`: the one run that must stay, by its script id AND kind: a run of the same id that is of another kind, an old version's app say, goes), and nothing else starts while it runs. */
  startCleanup(taskId: number, set: ScriptSet, workspace: string, params: Record<string, string>, keep?: Pick<EnvScript, 'id' | 'kind'>, after?: EnvRunRequest['after']): EnvStarted | string {
    const cleanup = set.manifest.scripts.find((s) => s.kind === 'cleanup');
    if (!cleanup) return 'The scripts have no cleanup';
    return this.runner.run({ taskId, script: cleanup.id, set, workspace, params, ...(after ? { after } : {}), before: async () => void (await this.runner.stopAll(taskId, (s) => s.kind !== 'cleanup' && !(keep && s.id === keep.id && s.kind === keep.kind))) });
  }

  /** The project's newer scripts for an explicit setup, or undefined when nothing switches (same scripts, or an app or a setup is running from the snapshot). */
  private newerScripts(task: KanbanTask, p: PreparedEnv): ScriptSet | undefined {
    const next = projectScripts(this.ctx.filesDir, task.project);
    if (!next || contentHash(next) === contentHash(p.set)) return undefined;
    if (Object.values(this.runner.states(task.id)).some((s) => s.status === 'running' || s.status === 'ready')) return undefined;
    return next;
  }

  /**
   * Makes the run `req` (of another version of the scripts than the snapshot's) first clean up what the snapshot `old` made: when a
   * setup has started with it, its cleanup runs with the variables and workspace of THAT environment (`was`, read before this run
   * was recorded) and is awaited; if it fails so does the run, with a message, the old snapshot stays and so do the old variables.
   * Then `replace` makes the new version the snapshot, what was prepared is reset and `req.set` is the new snapshot. Whatever the run
   * had to do before (set up for a start script) goes on after that. The one path of the version switch of published scripts and of a changed draft.
   * A task that is being closed gets nothing set up: the release of its environment follows the cleanup, whoever joined it. `hint`: what
   * to tell when the old cleanup fails.
   */
  private switching(task: KanbanTask, req: EnvRunRequest, old: ScriptSet, replace: () => ScriptSet | string, was: WasEnv, hint = ''): void {
    const fd = this.ctx.filesDir;
    const inner = req.before;
    const closing = `Task #${task.id} is being closed: nothing was set up`;
    req.before = async () => {
      if (this.runner.isClosing(task.id)) return closing;
      const cleanup = old.manifest.scripts.find((s) => s.kind === 'cleanup');
      if (was.dirty && cleanup) {
        // Only the run that waits for this switch stays (a task has one live run per script id and kind).
        const mine = req.set.manifest.scripts.find((s) => s.id === req.script);
        const r = this.startCleanup(task.id, old, was.workspace || req.workspace, was.params ?? req.params, mine);
        if (typeof r === 'string') return `The cleanup of the previous scripts could not start (${r}): the previous scripts are kept and nothing was set up`;
        const got = await this.runner.waitRun(task.id, r.runId, SETUP_WAIT_MS);
        if (got.status !== 'ok') return `The cleanup of the previous scripts ${got.status === 'failed' ? 'failed' : 'did not finish'} (office-tasks env logs ${cleanup.id}): the previous scripts are kept and nothing was set up.${hint ? ` ${hint}` : ''}`;
      }
      // The release may have removed the folder meanwhile: replacing the snapshot would bring it back.
      if (this.runner.isClosing(task.id) || !hasTaskEnv(fd, task.id)) return closing;
      const snap = replace();
      if (typeof snap === 'string') return snap;
      updateTaskState(fd, task.id, (s) => {
        s.prepared = [];
        s.preparedHash = {};
        s.preparedDirs = {};
        delete s.dirty;
      });
      req.set = snap;
      return inner?.();
    };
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
