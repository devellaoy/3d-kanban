// The worktrees a pull-request review's task keeps after its review, so a person can run the project's environment scripts from
// the task's Environment tab and try the pull requests' code by hand. The task never gets a `workspace` for them (the engine reads
// that as the implementer's worktree in some 25 places): the record is the env plugin's own (store.ts KeptWorkspace), kept beside the
// task's environment folder, and the plugin's lifecycle is what takes the worktrees away once the environment is cleaned up.

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { WorkerInfo } from '../../../../shared/protocol.js';
import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { Worktrees, workspaceOf } from '../../../worktrees.js';
import { realish, worktreeDir } from '../../../worktree-home.js';
import { clearWorkspace, removeNestedWorktrees, removeTrees, workspaceTrees } from '../../../workers/worktree.js';
import type { KanbanContext, KanbanEnvApi } from '../../registry.js';
import type { EnvRunner } from './runner.js';
import { wsDirs, taskWorkspace, type EnvWorkspace } from './params.js';
import { projectScripts, readKept, readTaskState, removeKept, writeKept, type KeptWorkspace } from './store.js';

/** `dir` is `root` or in it. */
const within = (root: string, dir: string) => {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

type Kind = 'tester' | 'reviewer';
type Space = { worktree: NonNullable<WorkerInfo['worktree']>; repos?: WorkerInfo['repos'] };
const spacesOf = (k: KeptWorkspace): Space[] => [{ worktree: k.worktree, ...(k.repos ? { repos: k.repos } : {}) }, ...(k.extra ?? [])];

export class KeptWorkspaces implements KanbanEnvApi {
  /** `runner`: a getter, the runner is made after this (core.ts); what runs in a folder is stopped before the folder goes. */
  constructor(private readonly ctx: KanbanContext, private readonly runner: () => EnvRunner, private readonly clean: (taskId: number, root: string) => Promise<boolean>) {}

  /** The folder a kept workspace is in: its root (the worktree itself, or the folder holding the worktrees of several repositories). */
  private rootOf(dir: string, info: Pick<WorkerInfo, 'worktree' | 'repos'>): string {
    return worktreeDir(dir, workspaceOf(info)!);
  }

  /**
   * Whether a worker's worktrees are worth keeping for the task. A tester's only when its environment last ran in a `pr-<n>` folder it
   * made inside its workspace, which still exists (what the environment set up is there, and a button runs in exactly it); a reviewer's
   * when the project has scripts to run and the task keeps no tester's (those run the code the tester ran).
   */
  wantsKept(taskId: number, info: Pick<WorkerInfo, 'worktree' | 'repos'>, kind: Kind): boolean {
    if (!info.worktree) return false;
    const task = this.ctx.repo.getTask(taskId);
    const dir = task && (this.ctx.floor(task.project)?.dir ?? this.ctx.project(task.project)?.dir);
    if (!task || !dir) return false;
    if (kind === 'reviewer') return !!projectScripts(this.ctx.filesDir, task.project) && readKept(this.ctx.filesDir, taskId)?.kind !== 'tester';
    const last = readTaskState(this.ctx.filesDir, taskId)?.lastWorkspace;
    if (!last) return false;
    const root = realish(this.rootOf(dir, info));
    const own = new Set([info.worktree, ...(info.repos ?? [])].map((w) => realish(worktreeDir(dir, w.path))));
    const dirs = wsDirs(last).map(realish);
    // Somewhere other than the tester's own checkouts (the target branch, never run silently), inside its workspace.
    return dirs.every((d) => existsSync(d) && within(root, d)) && dirs.some((d) => d !== root && !own.has(d));
  }

  /** Records a worker's worktrees as the task's kept ones; an earlier record of other worktrees is dropped first. */
  async keep(taskId: number, info: Pick<WorkerInfo, 'worktree' | 'repos'>, kind: Kind): Promise<void> {
    const task = this.ctx.repo.getTask(taskId);
    const dir = task && (this.ctx.floor(task.project)?.dir ?? this.ctx.project(task.project)?.dir);
    if (!task || !dir || !info.worktree) return;
    if (readKept(this.ctx.filesDir, taskId)?.worktree.path !== info.worktree.path) await this.dropKept(taskId);
    // What could not be dropped (its environment's cleanup failed there) stays on record beside the new one.
    const rest = readKept(this.ctx.filesDir, taskId);
    const extra = rest ? (rest.worktree.path === info.worktree.path ? rest.extra ?? [] : spacesOf(rest)) : [];
    writeKept(this.ctx.filesDir, taskId, { kind, project: task.project, dir, worktree: info.worktree, ...(info.repos?.length ? { repos: info.repos } : {}), ...(extra.length ? { extra } : {}) });
  }

  /**
   * A worker's worktrees are about to be removed (a replaced tester or reviewer, one that leaves with nothing to keep): the task's apps
   * and setups are stopped and awaited, and when the task's environment is dirty in them its cleanup runs first (it needs the folder).
   * 'all': they may go. 'keep': the cleanup failed or did not finish, so they stay, on record (prune and the lifecycle's later cleanup
   * know them) and the worker goes home with 'keep'. The environment of the active task stays, clean, as after a cleanup button.
   */
  async retire(taskId: number, info: Pick<WorkerInfo, 'worktree' | 'repos'>): Promise<'all' | 'keep'> {
    await this.runner().stopAll(taskId, (s) => s.kind !== 'cleanup').catch(() => undefined);
    const task = this.ctx.repo.getTask(taskId);
    const dir = task && (this.ctx.floor(task.project)?.dir ?? this.ctx.project(task.project)?.dir);
    if (!task || !dir || !info.worktree) return 'all';
    if (await this.clean(taskId, this.rootOf(dir, info))) return 'all';
    const space: Space = { worktree: info.worktree, ...(info.repos?.length ? { repos: info.repos } : {}) };
    const k = readKept(this.ctx.filesDir, taskId);
    if (!k) writeKept(this.ctx.filesDir, taskId, { kind: 'leftover', project: task.project, dir, ...space });
    else if (!spacesOf(k).some((x) => x.worktree.path === space.worktree.path)) writeKept(this.ctx.filesDir, taskId, { ...k, extra: [...(k.extra ?? []), space] });
    return 'keep';
  }

  /** Whether the task has a kept workspace (of this kind, when given). */
  has(taskId: number, kind?: Kind): boolean {
    const k = readKept(this.ctx.filesDir, taskId);
    return !!k && (!kind || k.kind === kind);
  }

  /**
   * Removes the kept worktrees (the `pr-<n>` ones the tester made inside them first), their office/* branches and the record; only
   * the one of `kind` when it is given. Never throws: what could not be removed stays on record (so the lifecycle tries again) and is logged.
   * The task's apps and setups are stopped and awaited first, with or without a record: called as a review's worktree is replaced, an
   * interrupted tester or reviewer that never had one kept may have an app running in a folder that is about to be removed (a live start
   * script is joined by the next Run whatever its folder). Only a record of another `kind` (the tester's, kept while the review runs) leaves everything alone.
   */
  async dropKept(taskId: number, kind?: Kind): Promise<void> {
    const k = readKept(this.ctx.filesDir, taskId);
    if (k && kind && k.kind !== kind) return;
    // All the task's non-cleanup runs, not only those in these folders: a review task runs in nothing else.
    await this.runner().stopAll(taskId, (s) => s.kind !== 'cleanup').catch(() => undefined);
    if (!k) return;
    // Each workspace goes only when its environment is clean there (retire); one that stays keeps the record.
    const left: Space[] = [];
    for (const space of spacesOf(k)) if (!(await this.removeSpace(taskId, k.dir, space))) left.push(space);
    if (!left.length) return removeKept(this.ctx.filesDir, taskId);
    const main = left[0].worktree.path === k.worktree.path;
    writeKept(this.ctx.filesDir, taskId, { kind: main ? k.kind : 'leftover', project: k.project, dir: k.dir, worktree: left[0].worktree, ...(left[0].repos ? { repos: left[0].repos } : {}), ...(left.length > 1 ? { extra: left.slice(1) } : {}) });
  }

  /** Removes one kept workspace after its environment's cleanup, when it needs one there; false when it stays (the cleanup failed, or a worktree could not be removed). */
  private async removeSpace(taskId: number, dir: string, space: Space): Promise<boolean> {
    try {
      const root = this.rootOf(dir, space);
      if (!(await this.clean(taskId, root))) return false;
      const trees = workspaceTrees(dir, new Worktrees(dir), space);
      await removeNestedWorktrees(trees, root);
      const errors = await removeTrees(trees, 'all');
      if (errors.length) console.error(`agent-office: task #${taskId}'s kept worktrees weren't all removed: ${errors.join('; ')}`);
      clearWorkspace(root);
      // A worktree that is still there is tried again; one that is gone (its branch with it, or already deleted) has nothing left to keep a record for.
      return !trees.some((t) => existsSync(worktreeDir(t.dir, t.ref.path!)));
    } catch (err) {
      console.error(`agent-office: task #${taskId}'s kept worktrees couldn't be removed: ${(err as Error).message}`);
      return false;
    }
  }

  /** A kept reviewer's workspace as a button runs in it (the shape of the task's own, see taskWorkspace), when its folders are there. */
  reviewerWorkspace(task: Pick<KanbanTask, 'id' | 'project' | 'repoIds'>): EnvWorkspace | undefined {
    const k = readKept(this.ctx.filesDir, task.id);
    const def = k?.kind === 'reviewer' ? this.ctx.project(task.project) : undefined;
    if (!k || !def) return undefined;
    const ws = taskWorkspace(def, { repoIds: task.repoIds, workspace: { worktree: k.worktree, ...(k.repos ? { repos: k.repos } : {}) } });
    return wsDirs(ws).every((d) => existsSync(d)) ? ws : undefined;
  }
}
