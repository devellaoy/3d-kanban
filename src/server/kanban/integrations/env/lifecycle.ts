// A task's environment follows its card: set up in the background once the task has a workspace, apps
// stopped when it goes on hold, cleaned up (and the environment folder removed) when it is done,
// archived, reset or deleted. reconcile() decides from the card and the files alone, so it is cheap and
// idempotent, and runs one at a time per task.

import type { KanbanTask } from '../../../../shared/kanban/types.js';
import type { EnvCore } from './core.js';
import { taskWorkspace } from './params.js';
import { hasTaskEnv, isPrepared, projectScripts, readTaskState, removeTaskEnv, stateProject, taskScripts, updateTaskState } from './store.js';

const ACTIVE = new Set(['in_progress', 'waiting', 'review']);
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
    return task.status === 'done' || task.status === 'archived' || (task.status === 'todo' && !task.workspace);
  }

  private async step(taskId: number, retry: boolean): Promise<void> {
    const { ctx } = this.core;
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
    if (scripts && ACTIVE.has(task.status) && task.workspace && task.id !== this.core.genTaskId(task.project)) this.autoSetup(task);
  }

  /** Starts the setup for the task's workspace unless it ran there, is running, failed or was stopped there already (a button retries). */
  private autoSetup(task: KanbanTask) {
    const def = this.core.ctx.project(task.project);
    if (!def) return;
    const ws = taskWorkspace(def, task);
    const st = readTaskState(this.core.ctx.filesDir, task.id);
    if (isPrepared(this.core.ctx.filesDir, task.id, ws.dir)) return;
    const set = taskScripts(this.core.ctx.filesDir, task.id) ?? projectScripts(this.core.ctx.filesDir, task.project);
    const setup = set?.manifest.scripts.find((s) => s.kind === 'setup');
    const cleanup = set?.manifest.scripts.find((s) => s.kind === 'cleanup');
    if (!setup || !cleanup) return;
    const last = st?.runs[setup.id];
    // Cleaned up by hand since the last setup: it stays so until the setup is asked for again.
    const cleaned = st?.runs[cleanup.id];
    if (cleaned?.status === 'ok' && cleaned.startedAt && last?.startedAt && cleaned.startedAt > last.startedAt) return;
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
    // A cleanup that failed waits for the office's next start or its button.
    if (script && !retry && st?.runs[script.id]?.status === 'failed') return;
    this.cleaning.add(taskId);
    // From here nothing but a cleanup starts for the task (a version switch waiting for the cleanup it shares ends instead of setting up),
    // until its environment is removed or its cleanup has failed.
    runner.setClosing(taskId, true);
    try {
      if (snap && script && st?.params) {
        const r = this.core.startCleanup(taskId, snap, st.workspace ?? st.lastWorkspace?.dir ?? ctx.filesDir, st.params);
        if (typeof r === 'string') throw new Error(r);
        const got = await runner.waitRun(taskId, r.runId, CLEANUP_WAIT_MS);
        // Released meanwhile: nothing to keep or count.
        if (!hasTaskEnv(ctx.filesDir, taskId)) return;
        if (got.status !== 'ok') {
          const msg = `The cleanup of task #${taskId}'s environment ${got.status === 'failed' ? 'failed' : 'did not finish'}; its environment is kept until a cleanup succeeds or it is released (see the Environment tab, the project's settings or ${script.file})`;
          console.error(`agent-office: ${msg}`);
          if (project) ctx.toast(project, msg, 'error');
          this.core.push(taskId);
          if (project) this.core.projectChanged?.(project);
          return;
        }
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
