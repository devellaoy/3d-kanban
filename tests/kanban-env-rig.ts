// A rig for the env plugin's tests: a context with one project whose folder is real, tiny sh scripts that
// leave marks in a file, and helpers to publish them and to make tasks with a workspace.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EnvManifest } from '../src/shared/kanban/env.js';
import type { KanbanTask } from '../src/shared/kanban/types.js';
import { createEnvPlugin, type EnvPlugin } from '../src/server/kanban/integrations/env/index.js';
import { publishScripts } from '../src/server/kanban/integrations/env/store.js';
import { worktreeDir } from '../src/server/worktrees.js';
import { def, makeCtx, type TestCtx } from './kanban-integrations-ctx.js';

export interface DraftOpts {
  tag?: string;
  cleanupExit?: number;
  setupExit?: number;
  app?: string;
  /** A line the cleanup runs before it ends (a slow one, say). */
  cleanup?: string;
  /** A line the setup runs before it ends (a slow one, say). */
  setup?: string;
  /** The body of a start script `dep` that `app` needs. */
  dep?: string;
  /** Node scripts (.mjs, which run on every platform) instead of sh ones: only `tag` and the exit codes are supported, the app is ready at once and runs until stopped. */
  node?: boolean;
}

export interface EnvRig {
  ctx: TestCtx;
  plugin: EnvPlugin;
  root: string;
  /** Where the scripts leave their marks, one line each. */
  marks: string;
  project: string;
  /** The marks so far. */
  seen(): string[];
  /** Publishes scripts as the project's; `tag` shows in their marks (setup:tag), `app` is the start script's body. */
  publish(opts?: DraftOpts): void;
  /** Writes a draft (env.json and its scripts) into `dir`; the manifest. */
  draft(dir: string, opts?: DraftOpts): EnvManifest;
  /** A task with a workspace (worktree folder `wt/<name>`); `status` default in_progress. */
  task(opts?: { status?: KanbanTask['status']; wt?: string | null }): KanbanTask;
  /** Moves a task's workspace. */
  moveTo(id: number, wt: string | null): void;
  wsDir(wt: string): string;
  /** The Node-script draft (see DraftOpts.node). */
  nodeDraft(dir: string, tag: string, setupExit: number, cleanupExit: number): EnvManifest;
}

export function envRig(t: { after(fn: () => void): void }, runner: Parameters<typeof createEnvPlugin>[1] = {}): EnvRig {
  const root = mkdtempSync(path.join(os.tmpdir(), 'env-rig-'));
  const checkout = path.join(root, 'app');
  mkdirSync(checkout, { recursive: true });
  const ctx = makeCtx([def('app', checkout)]);
  const plugin = createEnvPlugin(ctx, { aliveMs: 50, killGraceMs: 300, ...runner });
  const marks = path.join(root, 'marks');
  writeFileSync(marks, '');
  t.after(() => {
    plugin.stop?.();
    rmSync(root, { recursive: true, force: true });
    rmSync(ctx.tmp, { recursive: true, force: true });
  });
  // The folder is made when it is first named: a setup or an app is not started in a folder that isn't there.
  const named = new Set<string>();
  const wsDir = (wt: string) => {
    const dir = worktreeDir(checkout, `wt/${wt}`);
    if (!named.has(wt)) mkdirSync(dir, { recursive: true });
    named.add(wt);
    return dir;
  };
  const rig: EnvRig = {
    ctx,
    plugin,
    root,
    marks,
    project: 'app',
    wsDir,
    seen: () => readFileSync(marks, 'utf8').split('\n').filter(Boolean),
    draft: (dir, { tag = 'v1', cleanupExit = 0, setupExit = 0, app = 'echo up; exec sleep 60', setup = '', cleanup = '', dep, node = false } = {}) => {
      mkdirSync(dir, { recursive: true });
      if (node) return rig.nodeDraft(dir, tag, setupExit, cleanupExit);
      const files: Record<string, string> = {
        'setup.sh': `echo "setup:${tag}:$OFFICE_WORKSPACE_DIR" >> ${marks}\n${setup}\nexit ${setupExit}`,
        ...(dep ? { 'dep.sh': dep } : {}),
        'app.sh': app,
        'cleanup.sh': `echo "cleanup:${tag}:$OFFICE_TASK_ID:$OFFICE_ENV_SLOT:$OFFICE_WORKSPACE_DIR" >> ${marks}\n${cleanup}\nexit ${cleanupExit}`,
      };
      for (const [name, body] of Object.entries(files)) {
        writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
        chmodSync(path.join(dir, name), 0o755);
      }
      const manifest: EnvManifest = {
        version: 1,
        scripts: [
          { id: 'setup', kind: 'setup', file: 'setup.sh', label: 'Set up' },
          ...(dep ? [{ id: 'dep', kind: 'start' as const, file: 'dep.sh', label: 'Dep', ready: { log: 'dep up', timeoutSec: 30 } }] : []),
          { id: 'app', kind: 'start', file: 'app.sh', label: 'App', ready: { log: 'up', timeoutSec: 30 }, ...(dep ? { needs: ['dep'] } : {}) },
          { id: 'cleanup', kind: 'cleanup', file: 'cleanup.sh', label: 'Clean up' },
        ],
      };
      writeFileSync(path.join(dir, 'env.json'), JSON.stringify(manifest));
      return manifest;
    },
    nodeDraft: (dir, tag, setupExit, cleanupExit) => {
      mkdirSync(dir, { recursive: true });
      const mark = (what: string) => `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(marks)}, ${JSON.stringify(what)} + ':' + process.env.OFFICE_WORKSPACE_DIR + '\\n'); process.exit(${what.startsWith('setup') ? setupExit : cleanupExit});`;
      writeFileSync(path.join(dir, 'setup.mjs'), mark(`setup:${tag}`));
      writeFileSync(path.join(dir, 'cleanup.mjs'), mark(`cleanup:${tag}`));
      writeFileSync(path.join(dir, 'app.mjs'), `console.log('up'); setInterval(() => {}, 1000);`);
      const manifest: EnvManifest = {
        version: 1,
        scripts: [
          { id: 'setup', kind: 'setup', file: 'setup.mjs', label: 'Set up' },
          { id: 'app', kind: 'start', file: 'app.mjs', label: 'App', ready: { log: 'up', timeoutSec: 30 } },
          { id: 'cleanup', kind: 'cleanup', file: 'cleanup.mjs', label: 'Clean up' },
        ],
      };
      writeFileSync(path.join(dir, 'env.json'), JSON.stringify(manifest));
      return manifest;
    },
    publish: (opts = {}) => {
      const dir = path.join(root, `draft-${opts.tag ?? 'v1'}`);
      const r = publishScripts(ctx.filesDir, 'app', rig.draft(dir, opts), dir);
      if (typeof r === 'string') throw new Error(r);
    },
    task: ({ status = 'in_progress', wt = 'a' } = {}) => {
      const task = ctx.repo.createTask({ project: 'app', title: 'T', tool: 'claude', usePlan: false, planApproval: 'auto', useReview: false, createdBy: 'tester', createdByAccount: 'acc1' });
      ctx.repo.updateTask(task.id, { status });
      if (wt) rig.moveTo(task.id, wt);
      return ctx.repo.getTask(task.id)!;
    },
    moveTo: (id, wt) => {
      if (wt) mkdirSync(wsDir(wt), { recursive: true });
      ctx.repo.updateTask(id, { workspace: wt ? { worktree: { path: `wt/${wt}`, branch: `b-${wt}`, base: 'abc' } } : undefined });
    },
  };
  return rig;
}
