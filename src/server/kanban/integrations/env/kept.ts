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
  /** `clean`: the environment's cleanup in a folder that is about to go (core.ts cleanIn), false when the folder has to stay. */
  constructor(private readonly ctx: KanbanContext, private readonly clean: (taskId: number, root: string) => Promise<boolean>) {}

  /** The last change of each task's record that is still under way. */
  private queue = new Map<number, Promise<void>>();

  /**
   * One change of a task's record at a time: each reads the record, awaits a cleanup or git, and writes it back, and a cleanup that
   * succeeds inside one starts another in the background (core.ts changed: dropLeftovers), which must not write over what the first
   * wrote since. Never await another serialized call from inside `fn`.
   */
  private serial<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
    const run = (this.queue.get(taskId) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.queue.set(taskId, tail);
    void tail.then(() => {
      if (this.queue.get(taskId) === tail) this.queue.delete(taskId);
    });
    return run;
  }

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
  keep(taskId: number, info: Pick<WorkerInfo, 'worktree' | 'repos'>, kind: Kind): Promise<void> {
    return this.serial(taskId, () => this.keepNow(taskId, info, kind));
  }

  private async keepNow(taskId: number, info: Pick<WorkerInfo, 'worktree' | 'repos'>, kind: Kind): Promise<void> {
    const task = this.ctx.repo.getTask(taskId);
    const dir = task && (this.ctx.floor(task.project)?.dir ?? this.ctx.project(task.project)?.dir);
    if (!task || !dir || !info.worktree) return;
    // Only an earlier record of ANOTHER workspace is dropped (its environment's cleanup stops the task's runs: the first keep must not stop an app of the workspace it keeps).
    const prev = readKept(this.ctx.filesDir, taskId);
    if (prev && prev.worktree.path !== info.worktree.path) await this.drop(taskId, prev, false);
    // What could not be dropped (its environment's cleanup failed there) stays on record beside the new one.
    const rest = readKept(this.ctx.filesDir, taskId);
    const extra = rest ? (rest.worktree.path === info.worktree.path ? rest.extra ?? [] : spacesOf(rest)) : [];
    writeKept(this.ctx.filesDir, taskId, { kind, project: task.project, dir, worktree: info.worktree, ...(info.repos?.length ? { repos: info.repos } : {}), ...(extra.length ? { extra } : {}) });
  }

  /**
   * A worker's worktrees are about to be removed (a replaced tester or reviewer, one that leaves with nothing to keep): when the task's
   * environment is dirty in them, what runs there is stopped and its cleanup runs first (it needs the folder); apps in other folders are left alone.
   * 'all': they may go. 'keep': the cleanup failed or did not finish, so they stay, on record (prune and the lifecycle's later cleanup
   * know them) and the worker goes home with 'keep'. The environment of the active task stays, clean, as after a cleanup button.
   */
  retire(taskId: number, info: Pick<WorkerInfo, 'worktree' | 'repos'>): Promise<'all' | 'keep'> {
    return this.serial(taskId, () => this.retireNow(taskId, info));
  }

  private async retireNow(taskId: number, info: Pick<WorkerInfo, 'worktree' | 'repos'>): Promise<'all' | 'keep'> {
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

  /**
   * The folders of the task's workspaces that could not be removed because their environment's cleanup failed (see retire): they are for
   * that cleanup only. Absolute and real; empty when there are none.
   */
  leftovers(taskId: number): string[] {
    const k = readKept(this.ctx.filesDir, taskId);
    if (!k) return [];
    return (k.kind === 'leftover' ? spacesOf(k) : k.extra ?? []).map((s) => realish(this.rootOf(k.dir, s)));
  }

  /** Whether the task has a kept workspace (of this kind, when given). */
  has(taskId: number, kind?: Kind): boolean {
    const k = readKept(this.ctx.filesDir, taskId);
    return !!k && (!kind || k.kind === kind);
  }

  /**
   * Removes the kept worktrees (the `pr-<n>` ones the tester made inside them first), their office/* branches and the record; only
   * the one of `kind` when it is given. Never throws: what could not be removed stays on record (so the lifecycle tries again) and is logged.
   * What runs in a workspace that goes is stopped by its environment's cleanup (core.ts cleanIn); a record of another `kind` (the tester's,
   * kept while the review runs) leaves everything alone.
   */
  dropKept(taskId: number, kind?: Kind): Promise<void> {
    return this.serial(taskId, async () => {
      const k = readKept(this.ctx.filesDir, taskId);
      if (k && (!kind || k.kind === kind)) await this.drop(taskId, k, false);
    });
  }

  /** Removes the workspaces a failed cleanup left, once the environment is clean (its cleanup succeeded since); the kept one stays. */
  dropLeftovers(taskId: number): Promise<void> {
    return this.serial(taskId, async () => {
      // Read here, in its turn: a change that was under way when this was asked for may have taken them away already.
      const k = readKept(this.ctx.filesDir, taskId);
      if (k && this.leftovers(taskId).length) await this.drop(taskId, k, true);
    });
  }

  /** Inside `serial` only. Each workspace goes only when its environment is clean there (retire); one that stays keeps the record. `onlyLeftovers`: the kept one is not touched. */
  private async drop(taskId: number, k: KeptWorkspace, onlyLeftovers: boolean): Promise<void> {
    const all = spacesOf(k).map((space, i) => ({ space, left: k.kind === 'leftover' || i > 0 }));
    const stay: { space: Space; left: boolean }[] = [];
    for (const x of all) if ((onlyLeftovers && !x.left) || !(await this.removeSpace(taskId, k.dir, x.space))) stay.push(x);
    if (!stay.length) return removeKept(this.ctx.filesDir, taskId);
    const main = stay[0].space.worktree.path === k.worktree.path;
    writeKept(this.ctx.filesDir, taskId, { kind: main ? k.kind : 'leftover', project: k.project, dir: k.dir, worktree: stay[0].space.worktree, ...(stay[0].space.repos ? { repos: stay[0].space.repos } : {}), ...(stay.length > 1 ? { extra: stay.slice(1).map((x) => x.space) } : {}) });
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
