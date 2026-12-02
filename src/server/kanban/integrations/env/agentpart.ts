// The part of an agent's instructions block that tells it its environment is set up by the office's
// scripts (fixed English text; only present when the task's project has published scripts).

import type { KanbanTask } from '../../../../shared/kanban/types.js';
import { projectScripts, readProjectRecord, readTaskState, taskScripts } from './store.js';

/**
 * '' when the project has no scripts, or the task is the one that makes them. The scripts named are the ones `office-tasks env` runs
 * for the task: its own snapshot while its environment may exist (the scripts are frozen from a setup to a successful cleanup), else the project's.
 */
export function envPromptPart(filesDir: string, task: Pick<KanbanTask, 'id' | 'project'>): string {
  const published = projectScripts(filesDir, task.project);
  if (!published || readProjectRecord(filesDir, task.project)?.genTaskId === task.id) return '';
  // As EnvCore.scripts: the task's own snapshot while its environment may exist, else the project's newest.
  const set = (readTaskState(filesDir, task.id)?.dirty ? taskScripts(filesDir, task.id) : undefined) ?? published;
  const setup = set.manifest.scripts.find((s) => s.kind === 'setup')?.id ?? 'setup';
  const list = set.manifest.scripts.map((s) => `- ${s.id} (${s.kind}): ${s.label}`).join('\n');
  return `## The environment

This project's environment (dependencies, configuration, databases, the apps to run) is set up, run and cleaned up by scripts of the office, not by hand. They get the same variables whoever runs them: OFFICE_ENV_SLOT (your task's number N: every port is its default + 100 x N), OFFICE_TASK_KEY (unique to your task: for database and prefix names), OFFICE_WORKSPACE_DIR (your worktree) and OFFICE_REPO_<ID>_DIR / OFFICE_REPO_<ID>_MAIN_DIR for each repository. Scripts:
${list}

Commands (from your terminal):
- \`office-tasks env list\`: the scripts with their state and the variables; \`office-tasks env status\`, \`office-tasks env logs <id>\`, \`office-tasks env show <id>\` (the script's source).
- \`office-tasks env run <id>\`: runs a script and follows it (waits up to 100 s; exit 0 = ok or ready, 1 = failed, 3 = still running: then \`office-tasks env wait <id>\`). Apps (start scripts) keep running after it returns, and a call joins an app that is already running (the reply says when it runs from another worktree than yours: stop it first to run it from yours): stop them with \`office-tasks env stop <id>\` when you are done.
- The scripts run in your own worktree. To run another checkout you made inside it (a pull request's head in a worktree of its own, to test that code and not your worktree's): stop the app, then \`office-tasks env run <id> --in <that folder>\` (the setup runs there first); without \`--in\` you are back in your own worktree.
- The setup runs by itself when your task starts, in the background. \`office-tasks env run ${setup}\` joins one that is running and, in a worktree that is set up already, does nothing and says so (\`--force\` runs it again, only when something it depends on changed): wait for it before testing, and do not set the environment up by hand or follow manual setup, start or cleanup steps in other instructions where a script covers them.
- Write down the logins and addresses you make for testing with \`office-tasks env info-set "<label>" "<value>" [--secret]\`; people see them on the task's Environment tab.`;
}
