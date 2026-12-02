// The browser's side of the environment scripts: the kanban.env.* WebSocket messages. Anyone signed in
// may look at a task's environment and run its scripts; making the scripts and the suggestion about the
// instructions are for admins (visitors are denied every kanban.env.* message before it gets here).

import type { TaskEnvView } from '../../../../shared/kanban/env.js';
import type { KanbanClient, KanbanPlugin } from '../../registry.js';
import { envKey } from './params.js';
import type { EnvCore } from './core.js';
import type { EnvGenerator } from './generate.js';
import type { EnvLifecycle } from './lifecycle.js';
import { getInfo, hasTaskEnv, readLog, readTaskState, taskScripts } from './store.js';
import { fail, ok } from '../util.js';

const ADMIN = 'Only an admin can change that';

/** The view of a task's environment, or an empty one (no scripts, nothing run) so a tab can always be drawn. */
export function viewOrEmpty(core: EnvCore, taskId: number): TaskEnvView | undefined {
  const view = core.view(taskId);
  if (view) return view;
  const task = core.ctx.repo.getTask(taskId);
  if (!task) return undefined;
  return { taskId, slot: 0, key: envKey(task), prepared: [], scripts: [], info: getInfo(core.ctx.filesDir, taskId), params: {}, cleanup: { status: 'idle' }, cleanupFailures: 0, scriptsNewer: false };
}

export function envWs(core: EnvCore, gen: EnvGenerator, lifecycle: EnvLifecycle): NonNullable<KanbanPlugin['ws']> {
  const { ctx } = core;
  const reply = (c: KanbanClient, rid: string | undefined, taskId: number) => {
    const view = viewOrEmpty(core, taskId);
    if (!view) return fail(c, rid, `There's no task #${taskId}`);
    c.send({ t: 'kanban.env', ...(rid ? { rid } : {}), taskId, view });
  };
  const replyProject = (c: KanbanClient, rid: string | undefined, project: string) => c.send({ t: 'kanban.envProject', ...(rid ? { rid } : {}), project, status: gen.status(project) });

  /**
   * Whether a run request means the task's own cleanup. The browser's retry names the cleanup of the project's
   * current scripts, which a regeneration may have renamed since the task's snapshot was taken: an id the
   * snapshot doesn't know counts as its cleanup too, an id of another of its scripts never does.
   */
  const asksCleanup = (taskId: number, script: string): boolean => {
    const scripts = taskScripts(ctx.filesDir, taskId)?.manifest.scripts;
    if (!scripts) return false;
    const named = scripts.find((s) => s.id === script);
    return named ? named.kind === 'cleanup' : true;
  };

  return {
    'kanban.env.get': (c, m) => reply(c, m.rid, m.task),
    'kanban.env.run': (c, m) => {
      const task = ctx.repo.getTask(m.task);
      if (!task) {
        // A task whose row is gone but whose environment is kept (a failed cleanup): its cleanup can be tried again, nothing else can run.
        if (!hasTaskEnv(ctx.filesDir, m.task) || !asksCleanup(m.task, m.script)) return fail(c, m.rid, `There's no task #${m.task}`);
        if (!readTaskState(ctx.filesDir, m.task)?.params) return fail(c, m.rid, `Task #${m.task}'s environment has no recorded variables to clean up with: release it instead`);
        void lifecycle.reconcile(m.task, true, true);
        return ok(c, m.rid);
      }
      // The cleanup of a task that has ended is the lifecycle's: when it succeeds the environment is removed and its slot freed, as at the task's end.
      if (lifecycle.ended(task) && hasTaskEnv(ctx.filesDir, task.id) && asksCleanup(task.id, m.script)) {
        void lifecycle.reconcile(task.id, false, true);
        return reply(c, m.rid, task.id);
      }
      const ws = core.browserWorkspace(task);
      if (typeof ws === 'string') return fail(c, m.rid, ws);
      // Asking for the setup is the explicit way to move to newer project scripts.
      const r = core.run(task, m.script, ws, undefined, true);
      if (typeof r === 'string') return fail(c, m.rid, r);
      reply(c, m.rid, task.id);
    },
    'kanban.env.release': async (c, m) => {
      if (!c.admin) return fail(c, m.rid, ADMIN);
      await core.release(m.task);
      ok(c, m.rid);
    },
    'kanban.env.stop': (c, m) => {
      if (!ctx.repo.getTask(m.task)) return fail(c, m.rid, `There's no task #${m.task}`);
      core.runner.stop(m.task, m.script);
      reply(c, m.rid, m.task);
    },
    'kanban.env.log': (c, m) => {
      if (!ctx.repo.getTask(m.task)) return fail(c, m.rid, `There's no task #${m.task}`);
      c.send({ t: 'kanban.envLog', ...(m.rid ? { rid: m.rid } : {}), ...readLog(ctx.filesDir, m.task, m.script, m.from) });
    },
    'kanban.env.generate': async (c, m) => {
      if (!c.admin) return fail(c, m.rid, ADMIN);
      const err = await gen.generate(m.project, c);
      if (err) return fail(c, m.rid, err);
      replyProject(c, m.rid, m.project);
    },
    'kanban.env.project.get': (c, m) => {
      if (!ctx.project(m.project)) return fail(c, m.rid, `There's no project ${m.project}`);
      replyProject(c, m.rid, m.project);
    },
    'kanban.env.proposal.get': (c, m) => {
      if (!c.admin) return fail(c, m.rid, ADMIN);
      c.send({ t: 'kanban.envProposal', ...(m.rid ? { rid: m.rid } : {}), ...gen.proposal(m.project) });
    },
    'kanban.env.proposal.dismiss': (c, m) => {
      if (!c.admin) return fail(c, m.rid, ADMIN);
      gen.dismissProposal(m.project);
      ok(c, m.rid);
    },
  };
}
