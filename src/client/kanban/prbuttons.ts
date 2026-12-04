// The buttons of the task view's PRs tab: the two that send an agent to the task's open pull requests
// (Fix PRs, Resolve conflicts), Fetch review comments, Find PRs, and a row's unlink.

import { toast } from '../ui/dom';
import { iconButton } from '../ui/icons';
import { btn } from '../ui/kit';
import { confirmDialog } from '../ui/prompt';
import type { KanbanPrLink, KanbanTask } from '../../shared/kanban/types.js';
import type { KanbanServerMsg } from '../../shared/kanban/protocol.js';
import { canFixPrs, type PrMode } from '../../shared/kanban/prs.js';
import type { KanbanApi } from './api';
import { openFindWindow } from './prfind';
import { foundToasts, goneToast } from './prfindmodel';
import { run } from './ui';

type Req = (msg: Parameters<KanbanApi['request']>[0], button?: HTMLButtonElement, done?: string) => unknown;

/**
 * One of the two buttons that send the agent to the open PRs, greyed out (with why) while the task is
 * busy. Whether the task offers it at all is taskactions.ts's.
 */
export function prModeButton(task: KanbanTask, id: 'fix-prs' | 'resolve-conflicts', req: Req): HTMLButtonElement {
  const can = canFixPrs(task);
  const mode: Exclude<PrMode, 'create'> = id === 'fix-prs' ? 'fix' : 'conflicts';
  const [label, title] =
    id === 'fix-prs'
      ? ['Fix PRs', 'The agent addresses the review comments and failing checks on the task’s open PRs; it doesn’t merge']
      : ['Resolve conflicts', 'The agent merges each open PR’s target branch into its branch, resolves any conflicts and pushes; it doesn’t merge'];
  const b = btn(label, { icon: id === 'fix-prs' ? 'wrench' : 'git-merge', attrs: { disabled: !can.ok, title: can.ok ? title : can.reason, 'data-focus': `act-${id}` } });
  b.addEventListener('click', () => void req({ t: 'kanban.task.pr', id: task.id, mode }, b, 'An agent is on the pull requests'));
  return b;
}

/**
 * Fetch review comments: the implementer lists the open PRs' unresolved comments and judges each (the list is taskprcomments.ts's).
 * Greyed out, with why, like the two above.
 */
export function fetchCommentsButton(task: KanbanTask, req: Req): HTMLButtonElement {
  const can = canFixPrs(task);
  const title = 'The implementer reads every unresolved review comment on the task’s open PRs and judges each; it changes no code, and a new fetch replaces the list below';
  const b = btn('Fetch review comments', { icon: 'message-square-text', attrs: { disabled: !can.ok, title: can.ok ? title : can.reason, 'data-focus': 'act-fetch-pr-comments' } });
  b.addEventListener('click', () => void req({ t: 'kanban.pr.comments.fetch', taskId: task.id }, b, 'The implementer reads the review comments'));
  return b;
}

/** Find PRs' tooltip, and what it says while the button is greyed out for a search. */
const FIND = 'Look for this task’s pull requests by its branches and tickets, and link them here';
const FINDING = 'Looking for the pull requests…';

/** Tasks being searched, kept here because the PRs tab is drawn anew on every update: its button stays off meanwhile. */
const finding = new Set<number>();

/** Find PRs: links the PRs of the task's branches, asks about the ones that only mention one of its tickets. Not for an archived task. */
export function findPrsButton(task: KanbanTask, api: KanbanApi): HTMLButtonElement | null {
  if (task.status === 'archived') return null;
  const b = btn('Find PRs', { icon: 'search', attrs: { class: 'kb-find-prs', disabled: finding.has(task.id), title: finding.has(task.id) ? FINDING : FIND, 'data-task': String(task.id), 'data-focus': 'act-find-prs' } });
  // Only this task's buttons (the view may be mounted twice, and the tab is redrawn on updates).
  const mine = () => document.querySelectorAll<HTMLButtonElement>(`button.kb-find-prs[data-task="${task.id}"]`);
  b.addEventListener('click', async () => {
    finding.add(task.id);
    mine().forEach((x) => ((x.disabled = true), (x.title = FINDING)));
    const found = await run(() => api.request<Extract<KanbanServerMsg, { t: 'kanban.prFound' }>>({ t: 'kanban.pr.find', project: task.project, taskId: task.id }));
    finding.delete(task.id);
    mine().forEach((x) => ((x.disabled = false), (x.title = FIND)));
    if (!found) return;
    // The reply may come after the task view was closed or switched to another task: then no window opens over it.
    const shown = mine().length > 0;
    for (const t of foundToasts(found, shown ? undefined : task.id)) toast(t.text, t.kind);
    if (!found.candidates.length) return;
    if (shown) openFindWindow(api, task, found.candidates);
    else toast(goneToast(task.id, found.candidates.length));
  });
  return b;
}

/** The unlink button at the end of a PR's row: takes the link off the task, by its repoId (older links have no repo). `name`: the repository as the PRs table shows it. */
export function unlinkButton(task: KanbanTask, p: KanbanPrLink, req: Req, name?: string): HTMLButtonElement {
  const what = `${p.repo ?? name ?? ''}#${p.number}`;
  const b = iconButton('unlink', `Unlink ${what} from the task`, { class: 'sm kb-unlink', 'data-focus': `unlink-${p.repoId}-${p.number}` }, 15);
  b.addEventListener('click', () => confirmDialog(`Unlink ${what}?`, 'The pull request itself is not touched. Find PRs can link it again.', 'Unlink', () => void req({ t: 'kanban.pr.unlink', project: task.project, taskId: task.id, repoId: p.repoId, ...(p.repo ? { repo: p.repo } : {}), number: p.number }, b, 'Unlinked')));
  return b;
}
