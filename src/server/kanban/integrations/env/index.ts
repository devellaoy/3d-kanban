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
import { listTaskEnvIds } from './store.js';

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
  return {
    name: 'env',
    core,
    lifecycle,
    generator,
    ws: envWs(core, generator),
    hook: { '/office/tasks/env': envHook(core, generator) },
    start: () => {
      core.runner.recover();
      // A task that ended while the office was off still has its environment to clean up.
      for (const id of listTaskEnvIds(ctx.filesDir)) void lifecycle.reconcile(id, false, true);
    },
    stop: () => core.runner.stopEverything(),
    taskSeen: (taskId, removed) => lifecycle.reconcile(taskId, removed),
    projectSettingsSaved: (project, who) => generator.onSettingsSaved(project, who),
  };
}
