// A task's environment follows its card: set up in the background once the task has a workspace, apps
// stopped when it goes on hold, cleaned up (and the environment folder removed) when it is done,
// archived, reset or deleted. reconcile() decides from the card and the files alone, so it is cheap and
// idempotent, and runs one at a time per task.

import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { ENV_ACTIVE, taskEnded, type EnvCore } from './core.js';
import { wsDirs, type EnvWorkspace } from './params.js';
import { hasTaskEnv, isPrepared, projectScripts, readTaskState, removeTaskEnv, stateProject, taskScripts } from './store.js';

/** Longest a task's cleanup is waited for (the runner ends it after 30 minutes anyway). */
const CLEANUP_WAIT_MS = 31 * 60_000;

export class EnvLifecycle {
  private chains = new Map<number, Promise<void>>();
  /** Tasks whose cleanup is under way: what it writes must never start another. */
  private cleaning = new Set<number>();

  constructor(private readonly core: EnvCore) {}

  /**
   * The task's card (or its removal) went out. Resolves when what it called for has been started (a setup is not waited for) or done.
   * `retry`: the office has just started, a cleanup that failed is tried again (otherwise it waits for its button).
   */
  reconcile(taskId: number, _removed = false, retry = false): Promise<void> {
    const next = (this.chains.get(taskId) ?? Promise.resolve()).then(() => this.step(taskId, retry)).catch((e) => console.error(`agent-office: the environment of task #${taskId} couldn't follow its card: ${(e as Error).message}`));
    this.chains.set(taskId, next);
    void next.then(() => {
      if (this.chains.get(taskId) === next) this.chains.delete(taskId);
    });
    return next;
  }

  /** Resolves when everything asked so far has settled (for tests and shutdown). */
  async idle(): Promise<void> {
    while (this.chains.size) await Promise.all([...this.chains.values()]);
  }

  /** The task's card calls for its environment to be cleaned up and removed (done, archived, or back in To do without a workspace). */
  ended(task: KanbanTask): boolean {
    return taskEnded(task);
  }

  /**
   * Gives the task's environment up without a cleanup (EnvCore.release), in step with what follows its card: nothing starts for the
   * task meanwhile, and what the lifecycle was doing for it has ended before it may.
   */
  release(taskId: number): Promise<string | undefined> {
    return this.core.release(taskId, async () => {
      while (this.chains.has(taskId)) await this.chains.get(taskId);
    });
  }

  private async step(taskId: number, retry: boolean): Promise<void> {
    const { ctx } = this.core;
    if (this.core.runner.isReleasing(taskId)) return;
    const task = ctx.repo.getTask(taskId);
    const hasEnv = hasTaskEnv(ctx.filesDir, taskId);
    const project = task?.project ?? stateProject(readTaskState(ctx.filesDir, taskId));
    const scripts = project ? projectScripts(ctx.filesDir, project) : undefined;
    if (!hasEnv && !scripts) return;
    // The row is the truth: a removal message for a task that is back (or was never gone) changes nothing.
    if (!task) {
      if (hasEnv) await this.cleanup(taskId, project, retry);
      return;
    }
    if (this.ended(task)) {
      if (hasEnv) await this.cleanup(taskId, project, retry);
      return;
    }
    if (task.status === 'on_hold') {
      if (hasEnv && Object.values(this.core.runner.states(taskId)).some((s) => s.status === 'running' || s.status === 'ready')) await this.core.stopApps(taskId);
      return;
    }
    // A folder project's task has no workspace of its own: it is set up in the project's folder.
    const ws = scripts && ENV_ACTIVE.has(task.status) && task.id !== this.core.genTaskId(task.project) ? this.core.ownWorkspace(task) : undefined;
    if (ws) this.autoSetup(task, ws);
  }

  /** Starts the setup for the task's workspace unless it ran there, is running, failed or was stopped there already (a button retries). */
  private autoSetup(task: KanbanTask, ws: EnvWorkspace) {
    const st = readTaskState(this.core.ctx.filesDir, task.id);
    if (isPrepared(this.core.ctx.filesDir, task.id, ws.dir, wsDirs(ws))) return;
    const set = taskScripts(this.core.ctx.filesDir, task.id) ?? projectScripts(this.core.ctx.filesDir, task.project);
    const setup = set?.manifest.scripts.find((s) => s.kind === 'setup');
    const cleanup = set?.manifest.scripts.find((s) => s.kind === 'cleanup');
    if (!setup || !cleanup) return;
    const last = st?.runs[setup.id];
    // A cleanup was run by hand since the last setup (it takes the prepared marks away when it starts, however it ends): the task stays
    // without a setup until one is asked for.
    const cleaned = st?.runs[cleanup.id];
    if (cleaned?.startedAt && last?.startedAt && cleaned.startedAt > last.startedAt) return;
    if (last && last.workspace === ws.dir && (last.status === 'failed' || last.status === 'stopped' || last.status === 'running')) return;
    const r = this.core.run(task, setup.id, ws);
    if (typeof r === 'string') console.error(`agent-office: the environment setup of task #${task.id} didn't start: ${r}`);
  }

  /**
   * Stops the apps and any setup, runs the cleanup from the task's own snapshot with the variables of its last run (the
   * task may be gone, the project's scripts changed), and removes the environment folder. A cleanup that fails keeps
   * the environment whole (folder, slot, snapshot, variables, logs: the resources it made may still exist; the runner has counted the failure) and
   * tells the user; it is tried again when the office starts (`retry`) or by its button, and the environment goes only when a
   * cleanup succeeds or a user releases it (EnvCore.release). An environment with no snapshot is just removed.
   */
  private async cleanup(taskId: number, project: string | undefined, retry: boolean): Promise<void> {
    const { ctx, runner } = this.core;
    if (this.cleaning.has(taskId)) return;
    const st = readTaskState(ctx.filesDir, taskId);
    const snap = taskScripts(ctx.filesDir, taskId);
    const script = snap?.manifest.scripts.find((s) => s.kind === 'cleanup');
    // A cleanup that runs now (a corrected draft's, under another id perhaps) is the one to wait for: a failure of the snapshot's own
    // cleanup is no reason to skip it, and a second cleanup must not start next to it.
    const live = runner.liveCleanupRunId(taskId);
    // A cleanup that failed waits for the office's next start or its button.
    if (!live && script && !retry && st?.runs[script.id]?.status === 'failed') {
      // The task has ended all the same: an app started again since that cleanup failed does not go on running.
      await runner.stopAll(taskId, (s) => s.kind !== 'cleanup');
      return;
    }
    this.cleaning.add(taskId);
    // From here nothing but a cleanup starts for the task (a version switch waiting for the cleanup it shares ends instead of setting up),
    // until its environment is removed or its cleanup has failed.
    runner.setClosing(taskId, true);
    try {
      // Waits for a cleanup by its run id; true when the environment stays (the cleanup did not succeed, or it was released meanwhile).
      const kept = async (runId: string, file: string): Promise<boolean> => {
        const got = await runner.waitRun(taskId, runId, CLEANUP_WAIT_MS);
        if (!hasTaskEnv(ctx.filesDir, taskId) || runner.isReleasing(taskId)) return true; // released (or being released): nothing to keep, count or tell
        if (got.status === 'ok') return false;
        const msg = `The cleanup of task #${taskId}'s environment ${got.status === 'failed' ? 'failed' : 'did not finish'}; its environment is kept until a cleanup succeeds or it is released (see the Environment tab, the project's settings or ${file})`;
        console.error(`agent-office: ${msg}`);
        if (project) ctx.toast(project, msg, 'error');
        this.core.push(taskId);
        if (project) this.core.projectChanged?.(project);
        return true;
      };
      // The cleanup that runs first, by its run id; then the state decides: clean (remove), still dirty (the snapshot's cleanup as usual).
      if (live && (await kept(live, 'the cleanup script'))) return;
      const now = live ? readTaskState(ctx.filesDir, taskId) : st;
      const snapNow = live ? taskScripts(ctx.filesDir, taskId) : snap;
      const scriptNow = snapNow?.manifest.scripts.find((s) => s.kind === 'cleanup');
      if (live && !now?.dirty) {
        // Clean already: nothing left to clean up.
      } else if (snapNow && scriptNow && now?.params) {
        const r = this.core.startCleanup(taskId, snapNow, now.workspace ?? now.lastWorkspace?.dir ?? ctx.filesDir, now.params);
        if (typeof r === 'string') throw new Error(r);
        if (await kept(r.runId, scriptNow.file)) return;
      } else await runner.stopAll(taskId);
      removeTaskEnv(ctx.filesDir, taskId);
      this.core.push(taskId);
      if (project) this.core.projectChanged?.(project);
    } finally {
      this.cleaning.delete(taskId);
      runner.setClosing(taskId, false);
    }
  }
}
