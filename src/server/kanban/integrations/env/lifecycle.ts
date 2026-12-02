// A task's environment follows its card: set up in the background once the task has a workspace, apps
// stopped when it goes on hold, cleaned up (and the environment folder removed) when it is done,
// archived, reset or deleted. reconcile() decides from the card and the files alone, so it is cheap and
// idempotent, and runs one at a time per task.

import type { KanbanTask } from '../../../../shared/kanban/types.js';
import type { EnvCore } from './core.js';
import { taskWorkspace } from './params.js';
import { hasTaskEnv, projectScripts, readTaskState, removeTaskEnv, taskScripts, updateTaskState } from './store.js';

const ACTIVE = new Set(['in_progress', 'waiting', 'review']);
/** Longest a task's cleanup is waited for (the runner ends it after 30 minutes anyway). */
const CLEANUP_WAIT_MS = 31 * 60_000;
/** After this many failed cleanups the folder and the slot are released anyway. */
export const CLEANUP_ATTEMPTS = 3;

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

  private async step(taskId: number, retry: boolean): Promise<void> {
    const { ctx } = this.core;
    const task = ctx.repo.getTask(taskId);
    const hasEnv = hasTaskEnv(ctx.filesDir, taskId);
    const project = task?.project ?? readTaskState(ctx.filesDir, taskId)?.params?.OFFICE_PROJECT_ID;
    const scripts = project ? projectScripts(ctx.filesDir, project) : undefined;
    if (!hasEnv && !scripts) return;
    // The row is the truth: a removal message for a task that is back (or was never gone) changes nothing.
    if (!task) {
      if (hasEnv) await this.cleanup(taskId, project, retry);
      return;
    }
    if (task.status === 'done' || task.status === 'archived' || (task.status === 'todo' && !task.workspace)) {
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
    if (st?.prepared.includes(ws.dir)) return;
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
   * Stops the apps, runs the cleanup from the task's own snapshot with the variables of its last run (the
   * task may be gone, the project's scripts changed), and removes the environment folder. A cleanup that
   * fails leaves the folder and its state (the Environment tab shows it), is counted and tells the user; it
   * is tried again only when the office starts (`retry`) or by its button. After CLEANUP_ATTEMPTS failures
   * the folder and the slot are released anyway, and the user is told it may need cleaning by hand.
   * An environment with no snapshot (the generation task's draft one, whose protocol ran the cleanup) is just removed.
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
    try {
      await runner.stopAll(taskId);
      if (snap && script && st?.params) {
        const r = runner.run({ taskId, script: script.id, set: snap, workspace: st.workspace ?? st.lastWorkspace?.dir ?? ctx.filesDir, params: st.params });
        if (typeof r === 'string') throw new Error(r);
        const got = await runner.waitFor(taskId, script.id, ['ok', 'failed', 'stopped'], CLEANUP_WAIT_MS);
        if (got.status !== 'ok') {
          const failures = (updateTaskState(ctx.filesDir, taskId, (s) => void (s.cleanupFailures = (s.cleanupFailures ?? 0) + 1))?.cleanupFailures ?? 1);
          const what = `The cleanup of task #${taskId}'s environment ${got.status === 'failed' ? 'failed' : 'did not finish'}`;
          if (failures < CLEANUP_ATTEMPTS) {
            const msg = `${what}; its folder is kept (see the Environment tab or ${script.file})`;
            console.error(`agent-office: ${msg}`);
            if (project) ctx.toast(project, msg, 'error');
            return;
          }
          const msg = `${what} ${failures} times: its folder and slot are released anyway, so it may need cleaning up by hand (see ${script.file})`;
          console.error(`agent-office: ${msg}`);
          if (project) ctx.toast(project, msg, 'error');
        }
      }
      removeTaskEnv(ctx.filesDir, taskId);
      this.core.push(taskId);
    } finally {
      this.cleaning.delete(taskId);
    }
  }
}
