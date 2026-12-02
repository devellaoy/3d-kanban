// Releasing a task's environment without its cleanup (kanban.env.release, admins): the one question asked
// before it, from the task's Environment tab and from the project's list of environments that could not be
// cleaned up. What the question says is envmodel.ts's.

import { closeAllModals } from '../ui/dom';
import { confirmDialog } from '../ui/prompt';
import type { KanbanApi } from './api';
import { RELEASE_CONFIRM, dismissClosesWindows } from './envmodel';
import { run } from './ui';

/** The question's way out by ✕ or Esc: in the 3D office the windows behind it go too (the player is back in mouse-look), nothing is released. */
export const closeBehind = () => {
  if (dismissClosesWindows(!!document.getElementById('scene'))) closeAllModals();
};

/** Asks, and on a yes releases the environment of task `taskId`; `after` hears that the office did it. */
export function askRelease(api: Pick<KanbanApi, 'request'>, taskId: number, after: () => void) {
  confirmDialog(
    RELEASE_CONFIRM.title,
    RELEASE_CONFIRM.body,
    RELEASE_CONFIRM.label,
    () => void run(() => api.request({ t: 'kanban.env.release', task: taskId }), null, `The environment of task #${taskId} was released`).then((ok) => ok && after()),
    { id: `#${taskId}`, onDismiss: closeBehind },
  );
}
