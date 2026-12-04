// The worktrees a pull-request review's task keeps after its review, so a person can run the project's environment scripts from
// the task's Environment tab and try the pull requests' code by hand. The task never gets a `workspace` for them (the engine reads
// that as the implementer's worktree in some 25 places): the record is the env plugin's own (store.ts KeptWorkspace), kept beside the
// task's environment folder, and the plugin's lifecycle is what takes the worktrees away once the environment is cleaned up.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkerInfo } from '../../../../shared/protocol.js';
import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { Worktrees, workspaceOf } from '../../../worktrees.js';
import { realish, worktreeDir } from '../../../worktree-home.js';
import { clearWorkspace, removeTrees, workspaceTrees, type WorkspaceTree } from '../../../workers/worktree.js';
import type { KanbanContext, KanbanEnvApi } from '../../registry.js';
import type { EnvRunner } from './runner.js';
import { wsDirs, taskWorkspace, type EnvWorkspace } from './params.js';
import { projectScripts, readKept, readTaskState, removeKept, writeKept, type KeptWorkspace } from './store.js';

const execFileP = promisify(execFile);

/** `dir` is `root` or in it. */
const within = (root: string, dir: string) => {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

type Kind = KeptWorkspace['kind'];

export class KeptWorkspaces implements KanbanEnvApi {
  /** `runner`: a getter, the runner is made after this (core.ts); what runs in a folder is stopped before the folder goes. */
  constructor(private readonly ctx: KanbanContext, private readonly runner: () => EnvRunner) {}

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
    const prev = readKept(this.ctx.filesDir, taskId);
    if (prev && prev.worktree.path !== info.worktree.path) await this.dropKept(taskId);
    writeKept(this.ctx.filesDir, taskId, { kind, project: task.project, dir, worktree: info.worktree, ...(info.repos?.length ? { repos: info.repos } : {}) });
  }

  /** Whether the task has a kept workspace (of this kind, when given). */
  has(taskId: number, kind?: Kind): boolean {
    const k = readKept(this.ctx.filesDir, taskId);
    return !!k && (!kind || k.kind === kind);
  }

  /**
   * Removes the kept worktrees (the `pr-<n>` ones the tester made inside them first), their office/* branches and the record; only
   * the one of `kind` when it is given. Never throws: what could not be removed stays on record (so the lifecycle tries again) and is logged.
   */
  async dropKept(taskId: number, kind?: Kind): Promise<void> {
    const k = readKept(this.ctx.filesDir, taskId);
    if (!k || (kind && k.kind !== kind)) return;
    try {
      // An app or setup that runs in the folders (or waits for them) is stopped and awaited first: a live start script is joined by the next Run whatever its folder.
      // All the task's non-cleanup runs, not only those in these folders: a kept workspace is the only one such a task runs in.
      await this.runner().stopAll(taskId, (s) => s.kind !== 'cleanup');
      const trees = workspaceTrees(k.dir, new Worktrees(k.dir), k);
      const root = this.rootOf(k.dir, k);
      await this.removeNested(trees, root);
      const errors = await removeTrees(trees, 'all');
      if (errors.length) console.error(`agent-office: task #${taskId}'s kept worktrees weren't all removed: ${errors.join('; ')}`);
      clearWorkspace(root);
      // A worktree that is still there is tried again; one that is gone (its branch with it, or already deleted) has nothing left to keep a record for.
      if (trees.some((t) => existsSync(worktreeDir(t.dir, t.ref.path!)))) return;
    } catch (err) {
      console.error(`agent-office: task #${taskId}'s kept worktrees couldn't be removed: ${(err as Error).message}`);
      return;
    }
    removeKept(this.ctx.filesDir, taskId);
  }

  /**
   * The worktrees the tester made inside the workspace (`git worktree add --detach ./pr-<n>`, in whichever repository): git knows them
   * by the repository they were made from, so each repository is asked, and those inside the workspace go (with --force: the folder is the office's).
   */
  private async removeNested(trees: WorkspaceTree[], root: string): Promise<void> {
    const own = new Set(trees.map((t) => realish(worktreeDir(t.dir, t.ref.path!))));
    const realRoot = realish(root);
    for (const dir of new Set(trees.map((t) => t.dir))) {
      let listed: string;
      try {
        listed = (await execFileP('git', ['worktree', 'list', '--porcelain'], { cwd: dir, encoding: 'utf8', timeout: 15_000 })).stdout;
      } catch {
        continue;
      }
      for (const line of listed.split('\n')) {
        if (!line.startsWith('worktree ')) continue;
        const abs = realish(line.slice('worktree '.length).trim());
        if (own.has(abs) || !within(realRoot, abs)) continue;
        await execFileP('git', ['worktree', 'remove', '--force', '--force', abs], { cwd: dir, timeout: 30_000 }).catch(() => undefined);
      }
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
