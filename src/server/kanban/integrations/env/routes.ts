// The browser's side of the environment scripts: the kanban.env.* WebSocket messages. Anyone signed in
// may look at a task's environment and run its scripts; making the scripts and the suggestion about the
// instructions are for admins (visitors are denied every kanban.env.* message before it gets here).

import type { TaskEnvView } from '../../../../shared/kanban/env.js';
import type { KanbanClient, KanbanPlugin } from '../../registry.js';
import { envKey } from './params.js';
import type { EnvCore } from './core.js';
import type { EnvGenerator } from './generate.js';
import { getInfo, readLog } from './store.js';
import { fail, ok } from '../util.js';

const ADMIN = 'Only an admin can change that';

/** The view of a task's environment, or an empty one (no scripts, nothing run) so a tab can always be drawn. */
export function viewOrEmpty(core: EnvCore, taskId: number): TaskEnvView | undefined {
  const view = core.view(taskId);
  if (view) return view;
  const task = core.ctx.repo.getTask(taskId);
  if (!task) return undefined;
  return { taskId, slot: 0, key: envKey(task), prepared: [], scripts: [], info: getInfo(core.ctx.filesDir, taskId), params: {}, cleanup: { status: 'idle' } };
}

export function envWs(core: EnvCore, gen: EnvGenerator): NonNullable<KanbanPlugin['ws']> {
  const { ctx } = core;
  const reply = (c: KanbanClient, rid: string | undefined, taskId: number) => {
    const view = viewOrEmpty(core, taskId);
    if (!view) return fail(c, rid, `There's no task #${taskId}`);
    c.send({ t: 'kanban.env', ...(rid ? { rid } : {}), taskId, view });
  };
  const replyProject = (c: KanbanClient, rid: string | undefined, project: string) => c.send({ t: 'kanban.envProject', ...(rid ? { rid } : {}), project, status: gen.status(project) });

  return {
    'kanban.env.get': (c, m) => reply(c, m.rid, m.task),
    'kanban.env.run': (c, m) => {
      const task = ctx.repo.getTask(m.task);
      if (!task) return fail(c, m.rid, `There's no task #${m.task}`);
      const ws = core.browserWorkspace(task);
      if (typeof ws === 'string') return fail(c, m.rid, ws);
      const r = core.run(task, m.script, ws);
      if (typeof r === 'string') return fail(c, m.rid, r);
      reply(c, m.rid, task.id);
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
