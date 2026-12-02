// What the parts of the env plugin (lifecycle, routes, hook route, generation) share: the runner, the
// environment a script starts from, the view of a task's environment for browsers, and the one place a
// run is prepared (slot, script snapshot, variables) so a button, an agent's call and the lifecycle all
// start a script the same way.

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { EnvRunState, TaskEnvView } from '../../../../shared/kanban/env.js';
import { parseRepoFloorId } from '../../../../shared/kanban/repofloor.js';
import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { workerHostEnv } from '../../../hosting/index.js';
import { worktreeDir } from '../../../worktrees.js';
import { childEnv } from '../../../workers/env.js';
import { kanbanWorkerEnv } from '../../workers.js';
import type { KanbanContext, KanbanHookCaller } from '../../registry.js';
import { envKey, envParams, taskFields, taskWorkspace, type EnvWorkspace } from './params.js';
import { EnvRunner, type EnvRunRequest } from './runner.js';
import { allocateSlot, contentHash, getInfo, isPrepared, projectScripts, readProjectRecord, readTaskState, removeTaskEnv, snapshotFor, stateProject, taskScripts, updateTaskState, writeSnapshot, type ScriptSet } from './store.js';

/** How long a start script waits for the setup it needs (the runner's own limit is 30 minutes). */
const SETUP_WAIT_MS = 31 * 60_000;

/** What a run needs once its slot, scripts and variables are settled. */
export interface PreparedEnv {
  slot: number;
  set: ScriptSet;
  params: Record<string, string>;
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
    const owner = this.ctx.repo.getTask(taskId)?.createdByAccount ?? undefined;
    const env: Record<string, string> = { ...childEnv(), ...kanbanWorkerEnv() };
    Object.assign(env, workerHostEnv(env, owner));
    const bin = path.join(this.ctx.dataDir, 'bin');
    if (existsSync(bin)) {
      const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
      env[key] = [bin, env[key]].filter(Boolean).join(path.delimiter);
    }
    if (owner) this.ctx.runAs?.apply?.(owner, env, [readTaskState(this.ctx.filesDir, taskId)?.lastWorkspace?.dir].filter((d): d is string => !!d));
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
      key: st?.params?.OFFICE_TASK_KEY ?? (task ? envKey(task) : String(taskId)),
      ...(st?.workspace ? { workspace: st.workspace } : {}),
      prepared: (st?.prepared ?? []).filter((d) => isPrepared(fd, taskId, d)),
      scripts,
      info: st ? getInfo(fd, taskId) : [],
      params: st?.params ?? {},
      cleanup,
      cleanupFailures: st?.cleanupFailures ?? 0,
      scriptsNewer: !!snap && !!latest && contentHash(snap) !== contentHash(latest),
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
  workerWorkspace(who: Pick<KanbanHookCaller, 'floorId' | 'workerId'>): EnvWorkspace | undefined {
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
    return { dir: spec.cwd, repos };
  }

  /** Where a button runs: the task's workspace, else the last one the task's environment used; or why there is none. */
  browserWorkspace(task: KanbanTask): EnvWorkspace | string {
    if (task.workspace) {
      const def = this.ctx.project(task.project);
      if (def) return taskWorkspace(def, task);
    }
    const last = readTaskState(this.ctx.filesDir, task.id)?.lastWorkspace;
    return last ?? `Task #${task.id} has no workspace yet`;
  }

  // --- Runs ---------------------------------------------------------------------------------------

  /**
   * The task's slot, its script set (its snapshot of the project's, or `draft`) and variables for a run in `ws`. The
   * snapshot is FROZEN: once a setup has started with it, it only changes through the version switch of an explicit
   * setup (see run). A draft (the generation task's) is copied over the snapshot every time, so closing the task cleans up
   * what the newest draft made (an earlier draft's leftovers are the newest cleanup's business, as the draft protocol ends with it).
   */
  prepare(task: KanbanTask, ws: EnvWorkspace, draft?: ScriptSet): PreparedEnv | string {
    const slot = allocateSlot(this.ctx.filesDir, task.id);
    if (!slot) return 'All the task environment slots are taken: finish or delete a task that has an environment first';
    let set: ScriptSet;
    if (draft) {
      const have = taskScripts(this.ctx.filesDir, task.id);
      set = have && contentHash(have) === contentHash(draft) ? have : writeSnapshot(this.ctx.filesDir, task.id, draft);
    } else {
      const snap = snapshotFor(this.ctx.filesDir, task.id, task.project);
      if (typeof snap === 'string') return snap;
      set = snap;
    }
    updateTaskState(this.ctx.filesDir, task.id, (s) => {
      s.lastWorkspace = ws;
      s.project = task.project;
    });
    return { slot, set, params: envParams({ filesDir: this.ctx.filesDir, task: taskFields(task), slot, workspace: ws }) };
  }

  /**
   * Starts a script of the task in `ws` and returns its state at once (or why it can't start). A start script
   * first has the setup done for `ws`; a cleanup first stops the apps and any setup. `draft`: the generator's draft instead of the
   * task's snapshot. `explicit`: the setup was asked for (a button, `run setup --force`, a retry after a failure), not run lazily
   * for a new worktree: when the project's scripts have changed and no app runs, the OLD version's cleanup runs first (when a setup
   * has started with it; if it fails, so does this run and the old snapshot stays), then the snapshot is replaced and prepared is
   * reset, then the new setup runs.
   */
  run(task: KanbanTask, scriptId: string, ws: EnvWorkspace, draft?: ScriptSet, explicit = false): EnvRunState | string {
    const p = this.prepare(task, ws, draft);
    if (typeof p === 'string') return p;
    const script = p.set.manifest.scripts.find((s) => s.id === scriptId);
    if (!script) return `There's no script ${scriptId}`;
    const base = { taskId: task.id, set: p.set, workspace: ws.dir, params: p.params };
    if (script.kind === 'cleanup') return this.startCleanup(task.id, p.set, ws.dir, p.params);
    if (script.kind === 'setup' && explicit && !draft) {
      const sw = this.versionSwitch(task, p, base);
      if (sw) return this.runner.run(sw);
    }
    let before: (() => Promise<string | undefined>) | undefined;
    if (script.kind === 'start' && !isPrepared(this.ctx.filesDir, task.id, ws.dir)) {
      const setup = p.set.manifest.scripts.find((s) => s.kind === 'setup');
      if (!setup) return 'The scripts have no setup';
      before = async () => {
        const r = this.runner.run({ ...base, script: setup.id });
        if (typeof r === 'string') return r;
        const got = await this.runner.waitForRun(task.id, setup.id, ws.dir, SETUP_WAIT_MS);
        if (got.status !== 'ok') return `The setup ${got.status === 'failed' ? `failed${got.exitCode === undefined ? '' : ` (exit ${got.exitCode})`}` : 'did not finish'}: see its log (office-tasks env logs ${setup.id})`;
        return isPrepared(this.ctx.filesDir, task.id, ws.dir) ? undefined : 'The setup that ran was for another folder: run this again';
      };
    }
    return this.runner.run({ ...base, script: scriptId, ...(before ? { before } : {}) });
  }

  /** Runs the cleanup of `set`: it stops the task's apps and setups first (`keep`: a setup that must stay), and nothing else starts while it runs. */
  startCleanup(taskId: number, set: ScriptSet, workspace: string, params: Record<string, string>, keep?: string): EnvRunState | string {
    const cleanup = set.manifest.scripts.find((s) => s.kind === 'cleanup');
    if (!cleanup) return 'The scripts have no cleanup';
    return this.runner.run({ taskId, script: cleanup.id, set, workspace, params, before: async () => void (await this.runner.stopAll(taskId, (s) => s.kind !== 'cleanup' && s.id !== keep)) });
  }

  /** The request of a setup that first switches the task to the project's newer scripts, or undefined when nothing switches (same scripts, or an app or a setup is running from the snapshot). */
  private versionSwitch(task: KanbanTask, p: PreparedEnv, base: Pick<EnvRunRequest, 'taskId' | 'set' | 'workspace' | 'params'>): EnvRunRequest | undefined {
    const fd = this.ctx.filesDir;
    const next = projectScripts(fd, task.project);
    if (!next || contentHash(next) === contentHash(p.set)) return undefined;
    if (Object.values(this.runner.states(task.id)).some((s) => s.status === 'running' || s.status === 'ready')) return undefined;
    const setup = next.manifest.scripts.find((s) => s.kind === 'setup')!;
    const old = p.set;
    const req: EnvRunRequest = { ...base, set: next, script: setup.id };
    req.before = async () => {
      const st = readTaskState(fd, task.id);
      const cleanup = old.manifest.scripts.find((s) => s.kind === 'cleanup');
      if (st?.dirty && cleanup) {
        const r = this.startCleanup(task.id, old, st.workspace ?? st.lastWorkspace?.dir ?? base.workspace, st.params ?? base.params, setup.id);
        if (typeof r === 'string') return `The cleanup of the previous scripts could not start (${r}): the previous scripts are kept and nothing was set up`;
        const got = await this.runner.waitFor(task.id, cleanup.id, ['ok', 'failed', 'stopped'], SETUP_WAIT_MS);
        if (got.status !== 'ok') return `The cleanup of the previous scripts ${got.status === 'failed' ? 'failed' : 'did not finish'} (office-tasks env logs ${cleanup.id}): the previous scripts are kept and nothing was set up`;
      }
      const snap = snapshotFor(fd, task.id, task.project, true);
      if (typeof snap === 'string') return snap;
      updateTaskState(fd, task.id, (s) => {
        s.prepared = [];
        s.preparedHash = {};
        delete s.dirty;
      });
      req.set = snap;
      return undefined;
    };
    return req;
  }

  /** Stops the task's running apps (start scripts); resolves when they have ended. */
  stopApps(taskId: number): Promise<void> {
    return this.runner.stopAll(taskId, (s) => s.kind === 'start');
  }

  /**
   * Gives the task's environment up WITHOUT a cleanup: stops everything it runs, removes its folder (scripts, params, logs, info)
   * and so frees its slot. What the scripts made outside it stays and is for the user to remove. The project it belonged to, if known.
   */
  async release(taskId: number): Promise<string | undefined> {
    const project = this.ctx.repo.getTask(taskId)?.project ?? stateProject(readTaskState(this.ctx.filesDir, taskId));
    await this.runner.stopAll(taskId);
    removeTaskEnv(this.ctx.filesDir, taskId);
    this.push(taskId);
    if (project) this.projectChanged?.(project);
    return project;
  }
}
