// The worktrees a pull-request review's task keeps after its review (the kanban's env plugin writes the records, see
// kanban/integrations/env/store.ts KeptWorkspace), read by `agent-office prune`, which must not take away a worktree a task still uses.
// Only the record's file format is known here, not the plugin: `<office dir>/.agent-office/kanban/env/kept/<task id>.json`.

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { realish, worktreeDir } from './worktree-home.js';

export interface KeptHold {
  taskId: number;
  /** The folders it holds, absolute and real: the workspace's root (the worktree itself, or the folder holding several) and each worktree. */
  roots: string[];
  branches: string[];
}

/** The kept worktrees of the office whose project folder is `officeDir`, one per task. Empty when there are none. */
export function keptHolds(officeDir: string): KeptHold[] {
  const folder = path.join(officeDir, '.agent-office', 'kanban', 'env', 'kept');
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
      const k = JSON.parse(readFileSync(path.join(folder, n), 'utf8')) as { dir?: string; worktree?: { path?: string; branch?: string }; repos?: { path?: string; branch?: string }[] };
      if (!k.dir || !k.worktree?.path) continue;
      const trees = [k.worktree, ...(k.repos ?? [])].filter((t) => t.path);
      const abs = trees.map((t) => realish(worktreeDir(k.dir!, t.path!)));
      const root = k.repos?.length ? path.dirname(abs[0]) : abs[0];
      out.push({ taskId: Number(id), roots: [...new Set([root, ...abs])], branches: trees.flatMap((t) => (t.branch ? [t.branch] : [])) });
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
