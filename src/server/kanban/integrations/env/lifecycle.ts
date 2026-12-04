// A task's environment follows its card: set up in the background once the task has a workspace, apps
// stopped when it goes on hold, cleaned up (and the environment folder removed) when it is done,
// archived, reset or deleted. reconcile() decides from the card and the files alone, so it is cheap and
// idempotent, and runs one at a time per task.

import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { ENV_ACTIVE, cleanupDir, taskEnded, type EnvCore } from './core.js';
import { wsDirs, type EnvWorkspace } from './params.js';
import { hasTaskEnv, isPrepared, projectScripts, readTaskState, removeTaskEnv, stateProject, taskScripts } from './store.js';

/** Longest a task's cleanup is waited for (the runner ends it after 30 minutes anyway). */
const CLEANUP_WAIT_MS = 31 * 60_000;

export class EnvLifecycle {
  private chains = new Map<number, Promise<void>>();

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
      // Still inside the release: no run may start in a kept worktree that is going, and the view pushed after it has no folder to run in.
      await this.core.kept.dropKept(taskId);
    });
  }

  private async step(taskId: number, retry: boolean): Promise<void> {
    const { ctx } = this.core;
    if (this.core.runner.isReleasing(taskId)) return;
    const task = ctx.repo.getTask(taskId);
    const hasEnv = hasTaskEnv(ctx.filesDir, taskId);
    const project = task?.project ?? stateProject(readTaskState(ctx.filesDir, taskId));
    const scripts = project ? projectScripts(ctx.filesDir, project) : undefined;
    // A pull-request review's kept worktrees follow the task as an environment does: they go with the task, and with its environment's cleanup.
    const keeps = this.core.kept.has(taskId);
    if (!hasEnv && !scripts && !keeps) return;
    // The row is the truth: a removal message for a task that is back (or was never gone) changes nothing.
    if (!task || this.ended(task)) {
      if (hasEnv) await this.cleanup(taskId, project, retry);
      else if (keeps) await this.core.kept.dropKept(taskId);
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
    const set = this.core.scripts(task)?.set;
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
   * The end of a task's environment: its apps and any setup are stopped, what it made is undone by the cleanup of its own snapshot
   * with its own variables (the task may be gone, the project's scripts changed), and its folder is removed, which frees its slot.
   * Only an environment that may exist (dirty) has something to undo; a clean one is just removed. A cleanup that fails keeps the
   * environment whole (the runner has counted the failure) and tells the user; it is tried again when the office starts (`retry`)
   * or by its button, and the environment goes only when a cleanup succeeds or a user releases it (release).
   */
  private async cleanup(taskId: number, project: string | undefined, retry: boolean): Promise<void> {
    const { ctx, runner } = this.core;
    // A cleanup that runs now (whoever asked for it, a draft's too) is the one to wait for: a second one must not start next to it.
    const live = runner.liveCleanupRunId(taskId);
    // A cleanup that failed waits for the office's next start or its button; the task has ended all the same, so nothing of it goes on running.
    if (!live && !retry && readTaskState(ctx.filesDir, taskId)?.cleanupFailures) return runner.stopAll(taskId, (s) => s.kind !== 'cleanup');
    // From here nothing but a cleanup starts for the task, until its environment is removed or its cleanup has failed.
    runner.setClosing(taskId, true);
    try {
      if (live && (await this.kept(taskId, project, live))) return;
      const st = readTaskState(ctx.filesDir, taskId);
      const snap = taskScripts(ctx.filesDir, taskId);
      if (st?.dirty && st.params && snap) {
        const r = this.core.startCleanup(taskId, snap, cleanupDir(st, ctx.filesDir), st.params);
        if (typeof r === 'string') throw new Error(r);
        if (await this.kept(taskId, project, r.runId)) return;
      } else await runner.stopAll(taskId);
      removeTaskEnv(ctx.filesDir, taskId);
      await this.core.kept.dropKept(taskId); // only now: the cleanup runs in the folder
      this.core.push(taskId);
      if (project) this.core.projectChanged?.(project);
    } finally {
      runner.setClosing(taskId, false);
    }
  }

  /** Waits for a cleanup by its run id; true when the environment stays (the cleanup did not succeed, or the environment was released meanwhile). */
  private async kept(taskId: number, project: string | undefined, runId: string): Promise<boolean> {
    const { ctx, runner } = this.core;
    const got = await runner.waitRun(taskId, runId, CLEANUP_WAIT_MS);
    if (!hasTaskEnv(ctx.filesDir, taskId) || runner.isReleasing(taskId)) return true; // released: nothing to keep, count or tell
    if (got.status === 'ok') return false;
    const msg = `The cleanup of task #${taskId}'s environment ${got.status === 'failed' ? 'failed' : 'did not finish'}; its environment is kept until a cleanup succeeds or it is released (see its log on the task's Environment tab, or the project's settings)`;
    console.error(`agent-office: ${msg}`);
    if (project) ctx.toast(project, msg, 'error');
    this.core.push(taskId);
    if (project) this.core.projectChanged?.(project);
    return true;
  }
}
