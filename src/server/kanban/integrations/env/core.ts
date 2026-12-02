// What the parts of the env plugin (lifecycle, routes, hook route, generation) share: the runner, the
// environment a script starts from, the view of a task's environment for browsers, and the one place a
// run is prepared (slot, script snapshot, variables) so a button, an agent's call and the lifecycle all
// start a script the same way.

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { EnvRunState, TaskEnvView } from '../../../../shared/kanban/env.js';
import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { workerHostEnv } from '../../../hosting/index.js';
import { worktreeDir } from '../../../worktrees.js';
import { childEnv } from '../../../workers/env.js';
import { kanbanWorkerEnv } from '../../workers.js';
import type { KanbanContext, KanbanHookCaller } from '../../registry.js';
import { envKey, envParams, taskFields, taskWorkspace, type EnvWorkspace } from './params.js';
import { EnvRunner } from './runner.js';
import { allocateSlot, getInfo, projectScripts, readProjectRecord, readTaskState, refreshSnapshot, snapshotFor, taskScripts, updateTaskState, type ScriptSet } from './store.js';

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

  constructor(readonly ctx: KanbanContext, runnerOpts: Partial<ConstructorParameters<typeof EnvRunner>[0]> = {}) {
    this.runner = new EnvRunner({ filesDir: ctx.filesDir, baseEnv: (id) => this.baseEnv(id), onChange: (id) => this.push(id), ...runnerOpts });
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
    const project = task?.project ?? st?.params?.OFFICE_PROJECT_ID;
    const set = taskScripts(fd, taskId) ?? (project ? projectScripts(fd, project) : undefined);
    if (!set || (!st && !task)) return undefined;
    const scripts = set.manifest.scripts.map((s) => ({ ...s, run: this.runner.state(taskId, s.id) }));
    const cleanup = scripts.find((s) => s.kind === 'cleanup')?.run ?? { status: 'idle' as const };
    return {
      taskId,
      slot: st?.slot ?? 0,
      key: st?.params?.OFFICE_TASK_KEY ?? (task ? envKey(task) : String(taskId)),
      ...(st?.workspace ? { workspace: st.workspace } : {}),
      prepared: st?.prepared ?? [],
      scripts,
      info: st ? getInfo(fd, taskId) : [],
      params: st?.params ?? {},
      cleanup,
    };
  }

  /** Tells the browsers of the task's project how its environment stands. */
  push(taskId: number): void {
    const view = this.view(taskId);
    if (!view) return;
    const project = this.ctx.repo.getTask(taskId)?.project ?? readTaskState(this.ctx.filesDir, taskId)?.params?.OFFICE_PROJECT_ID;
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
    for (const r of spec.info.repos ?? []) {
      const id = this.ctx.repos(r.floor).find((x) => x.dir === r.dir)?.id ?? r.name;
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
   * The task's slot, its script set (its snapshot of the project's, or `draft`) and variables for a run in `ws`.
   * When a setup is about to run (`scriptId` is the setup, or a start script that needs it first) and none of the
   * task's apps is running, the snapshot is first brought up to the project's published scripts: a retry after the
   * scripts were made again uses the new ones. While apps run the snapshot stays, they were started from it.
   */
  prepare(task: KanbanTask, ws: EnvWorkspace, draft?: ScriptSet, scriptId?: string): PreparedEnv | string {
    const slot = allocateSlot(this.ctx.filesDir, task.id);
    if (!slot) return 'All the task environment slots are taken: finish or delete a task that has an environment first';
    let set = draft;
    if (!set) {
      if (scriptId && this.setupAhead(task, ws, scriptId) && !Object.values(this.runner.states(task.id)).some((s) => s.status === 'running' || s.status === 'ready')) refreshSnapshot(this.ctx.filesDir, task.id, task.project);
      const snap = snapshotFor(this.ctx.filesDir, task.id, task.project);
      if (typeof snap === 'string') return snap;
      set = snap;
    }
    updateTaskState(this.ctx.filesDir, task.id, (s) => void (s.lastWorkspace = ws));
    return { slot, set, params: envParams({ filesDir: this.ctx.filesDir, task: taskFields(task), slot, workspace: ws }) };
  }

  /** Whether running `scriptId` in `ws` means a setup runs: it is the setup, or a start script in a workspace that isn't set up. */
  private setupAhead(task: KanbanTask, ws: EnvWorkspace, scriptId: string): boolean {
    const set = taskScripts(this.ctx.filesDir, task.id);
    const kind = set?.manifest.scripts.find((s) => s.id === scriptId)?.kind;
    return kind === 'setup' || (kind === 'start' && !readTaskState(this.ctx.filesDir, task.id)?.prepared.includes(ws.dir));
  }

  /**
   * Starts a script of the task in `ws` and returns its state at once (or why it can't start). A start script
   * first has the setup done for `ws`; a cleanup first stops the apps. `draft`: the generator's draft instead of the task's snapshot.
   */
  run(task: KanbanTask, scriptId: string, ws: EnvWorkspace, draft?: ScriptSet): EnvRunState | string {
    const p = this.prepare(task, ws, draft, scriptId);
    if (typeof p === 'string') return p;
    const script = p.set.manifest.scripts.find((s) => s.id === scriptId);
    if (!script) return `There's no script ${scriptId}`;
    const base = { taskId: task.id, set: p.set, workspace: ws.dir, params: p.params };
    let before: (() => Promise<string | undefined>) | undefined;
    if (script.kind === 'start' && !readTaskState(this.ctx.filesDir, task.id)?.prepared.includes(ws.dir)) {
      const setup = p.set.manifest.scripts.find((s) => s.kind === 'setup');
      if (!setup) return 'The scripts have no setup';
      before = async () => {
        const r = this.runner.run({ ...base, script: setup.id });
        if (typeof r === 'string') return r;
        const got = await this.runner.waitFor(task.id, setup.id, ['ok', 'failed', 'stopped'], SETUP_WAIT_MS);
        if (got.status !== 'ok') return `The setup ${got.status === 'failed' ? `failed${got.exitCode === undefined ? '' : ` (exit ${got.exitCode})`}` : 'did not finish'}: see its log (office-tasks env logs ${setup.id})`;
        return readTaskState(this.ctx.filesDir, task.id)?.prepared.includes(ws.dir) ? undefined : 'The setup that ran was for another folder: run this again';
      };
    } else if (script.kind === 'cleanup') {
      before = async () => void (await this.stopApps(task.id));
    }
    return this.runner.run({ ...base, script: scriptId, ...(before ? { before } : {}) });
  }

  /** Stops the task's running apps (start scripts); resolves when they have ended. */
  stopApps(taskId: number): Promise<void> {
    return this.runner.stopAll(taskId, (s) => s.kind === 'start');
  }
}
