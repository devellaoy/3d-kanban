// The worktrees a pull-request review's task keeps after its review (the kanban's env plugin writes the records, see
// kanban/integrations/env/store.ts KeptWorkspace), read by `agent-office prune`, which must not take away a worktree a task still uses.
// Only the record's file format is known here, not the plugin: `<office dir>/.agent-office/kanban/env/kept/<task id>.json`.

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { realish, worktreeDir } from './worktree-home.js';

export interface KeptHold {
  /** One entry per kept worktree: the repository it belongs to (the record's project folder, or a repository of its `repos`) and its office/* branch. */
  trees: { repoDir: string; branch: string }[];
  taskId: number;
  /** The folders it holds, absolute and real: the workspace's root (the worktree itself, or the folder holding several) and each worktree. */
  roots: string[];
}

/** The kept worktrees recorded in the offices whose data is in `officeDirs` (see config.ts officeDirsFor), one per task. Empty when there are none. */
export function keptHolds(officeDirs: string[]): KeptHold[] {
  const out: KeptHold[] = [];
  for (const officeDir of officeDirs) out.push(...keptIn(path.join(officeDir, '.agent-office', 'kanban', 'env', 'kept')));
  return out;
}

function keptIn(folder: string): KeptHold[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const out: KeptHold[] = [];
  for (const n of names) {
    const id = /^(\d+)\.json$/.exec(n)?.[1];
    if (!id) continue;
    try {
      type Tree = { path?: string; branch?: string; dir?: string };
      type Space = { worktree?: Tree; repos?: Tree[] };
      const k = JSON.parse(readFileSync(path.join(folder, n), 'utf8')) as Space & { dir?: string; extra?: Space[] };
      if (!k.dir || !k.worktree?.path) continue;
      // The record's own workspace and each leftover of `extra` (a workspace whose environment cleanup failed).
      const hold: KeptHold = { taskId: Number(id), roots: [], trees: [] };
      for (const space of [k, ...(k.extra ?? [])]) {
        if (!space.worktree?.path) continue;
        const trees = [space.worktree, ...(space.repos ?? [])].filter((t) => t.path);
        const abs = trees.map((t) => realish(worktreeDir(k.dir!, t.path!)));
        const repoDirs = [k.dir, ...(space.repos ?? []).map((r) => r.dir ?? k.dir!)];
        hold.roots.push(space.repos?.length ? path.dirname(abs[0]) : abs[0], ...abs);
        hold.trees.push(...trees.flatMap((t, i) => (t.branch ? [{ repoDir: realish(repoDirs[i]), branch: t.branch }] : [])));
      }
      hold.roots = [...new Set(hold.roots)];
      out.push(hold);
    } catch {
      // not a record
    }
  }
  return out;
}

/** The task that keeps `abs` (a kept worktree, its workspace or a worktree made inside it), if one does. */
export function keptTaskOf(holds: KeptHold[], abs: string): number | undefined {
  const real = realish(abs);
  return holds.find((h) => h.roots.some((r) => {
    const rel = path.relative(r, real);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }))?.taskId;
}

/** The task that keeps `branch` of the repository in `repoDir` (a same-named branch of another repository is nobody's). */
export function keptBranchTask(holds: KeptHold[], repoDir: string, branch: string): number | undefined {
  const real = realish(repoDir);
  return holds.find((h) => h.trees.some((t) => t.repoDir === real && t.branch === branch))?.taskId;
}
