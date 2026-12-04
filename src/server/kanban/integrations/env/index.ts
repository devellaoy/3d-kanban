// The project's environment scripts: a project's environment and run instructions become scripts (made and
// tested by a generation task), which set up, run and clean up each task's environment, from a button on the
// task or from an agent's `office-tasks env`. The contract is in shared/kanban/env.ts; docs/kanban-architecture.md.

import type { KanbanContext, KanbanPlugin } from '../../registry.js';
import { EnvCore } from './core.js';
import type { EnvRunnerDeps } from './runner.js';
import { EnvGenerator } from './generate.js';
import { envHook } from './hook.js';
import { EnvLifecycle } from './lifecycle.js';
import { envWs } from './routes.js';
import { listKeptIds, listTaskEnvIds } from './store.js';

/** What tests need to reach inside the plugin. */
export interface EnvPlugin extends KanbanPlugin {
  core: EnvCore;
  lifecycle: EnvLifecycle;
  generator: EnvGenerator;
}

export function createEnvPlugin(ctx: KanbanContext, runnerOpts: Partial<EnvRunnerDeps> = {}): EnvPlugin {
  const core = new EnvCore(ctx, runnerOpts);
  const lifecycle = new EnvLifecycle(core);
  const generator = new EnvGenerator(core);
  core.projectChanged = (project) => generator.push(project);
  ctx.env = core.kept;
  return {
    name: 'env',
    core,
    lifecycle,
    generator,
    ws: envWs(core, generator, lifecycle),
    hook: { '/office/tasks/env': envHook(core, generator) },
    start: () => {
      core.runner.recover();
      // A task that ended while the office was off still has its environment to clean up.
      // So does a task whose kept review worktrees outlived it (its row was deleted while the office was off).
      for (const id of new Set([...listTaskEnvIds(ctx.filesDir), ...listKeptIds(ctx.filesDir)])) void lifecycle.reconcile(id, false, true);
    },
    stop: () => core.runner.stopEverything(),
    taskSeen: async (taskId, removed) => {
      await lifecycle.reconcile(taskId, removed);
      // The generation task ended without publishing: Settings must not go on showing Generating (the status is derived from the task).
      const task = ctx.repo.getTask(taskId);
      if (task && core.genTaskId(task.project) === taskId) generator.push(task.project);
      else if (!task) for (const p of ctx.projects()) if (core.genTaskId(p.id) === taskId) generator.push(p.id);
    },
    projectSettingsSaved: (project, who) => generator.onSettingsSaved(project, who),
  };
}
