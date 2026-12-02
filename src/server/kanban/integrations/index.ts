// The kanban's integrations: issue sources, task references and the compatibility API, skills,
// the repository's user-skills/ synced to the machine's homes, pull requests across a project's
// repositories, and repositories on Azure DevOps and Bitbucket (office-pr, work items). installKanban
// (../index.ts) registers these.

import type { KanbanContext, KanbanPluginFactory, KanbanPullsApi, KanbanRefsApi } from '../registry.js';
import { createIssues } from './issues/index.js';
import { createPullsParts } from './pulls/index.js';
import { createRefs as createRefsApi, createRefsPlugin } from './refs/index.js';
import { createSkills } from './skills/index.js';
import { createUserSkillsPlugin } from './userskills/index.js';
import { createChangesPlugin } from './changes/index.js';
import { createReportsPlugin } from './reports/index.js';
import { createImagesPlugin } from './images/index.js';
import { createPrCommentsPlugin } from './prcomments/index.js';
import { createHostingPlugin } from './hosting/index.js';
import { createOpenFilePlugin } from '../openfile.js';
import { createInstructionsDraftPlugin } from './instructions-draft/index.js';
import { createEnvPlugin } from './env/index.js';

/** Every integration plugin, in the order they are consulted. */
export const integrationPlugins: KanbanPluginFactory[] = [
  (ctx) => createIssues(ctx).plugin,
  (ctx) => createPullsParts(ctx).plugin,
  (ctx) => createRefsPlugin(ctx),
  (ctx) => createSkills(ctx).plugin,
  (ctx) => createUserSkillsPlugin(ctx),
  (ctx) => createChangesPlugin(ctx),
  (ctx) => createReportsPlugin(ctx),
  (ctx) => createImagesPlugin(ctx),
  (ctx) => createPrCommentsPlugin(ctx),
  // After pulls: a board refresh has set the linked PRs' states before work items follow them.
  (ctx) => createHostingPlugin(ctx),
  (ctx) => createOpenFilePlugin(ctx),
  (ctx) => createInstructionsDraftPlugin(ctx),
  (ctx) => createEnvPlugin(ctx),
];

export function createPulls(ctx: KanbanContext): KanbanPullsApi {
  return createPullsParts(ctx).api;
}

export function createRefs(ctx: KanbanContext): KanbanRefsApi {
  return createRefsApi(ctx);
}

/** For the engine: the {{skills}} line of a task's phase prompt (see skills/index.ts). */
export { skillHint } from './skills/index.js';
