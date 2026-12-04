// A task's Issue tab: its linked issues as a row of chips (issuelink.ts), and under them the selected
// one (the primary until another chip is picked) as the issue window shows it (issueview.ts), read
// through kanban.issue.get. The task view redraws on every update, so the tab keeps its host and the
// view inside (a comment being written survives) and only reloads when the selected issue changes;
// a comment being written under an issue is then kept, and put back when that issue is selected again.
//
// The chips and the bar also change which issues those are (issuelink.ts): add, type a key by hand,
// unlink, make primary, at any status but the archive (where the buttons are gone). The chips, the bar
// and the key form stay in the host across every state (no issue, loading, shown, could not be read),
// so what is typed there outlives a redraw too.

import { h, toast } from '../ui/dom';
import { btn, outLink } from '../ui/kit';
import type { KanbanServerMsg } from '../../shared/kanban/protocol.js';
import { ticketsOf, type TaskTicket } from '../../shared/kanban/tickets.js';
import type { KanbanTask, NormalizedIssue } from '../../shared/kanban/types.js';
import type { KanbanApi } from './api';
import { commentDrafts, issueGetMsg, safeUrl } from './issueactionsmodel';
import { issueLink } from './issuelink';
import { issueKeyOf, selectedTicket } from './issuelinkmodel';
import { issueView, type IssueView } from './issueview';

type Detail = Extract<KanbanServerMsg, { t: 'kanban.issueDetail' }>;

export function mountIssueTab(api: KanbanApi, openTask: (id: number) => void): { host: HTMLElement; setTask(task: KanbanTask): void; destroy(): void } {
  /** The task as last given, and the key of the issue a chip (or an add) asked to see: the primary's stands in while it isn't linked. */
  let task: KanbanTask | null = null;
  let wanted = '';
  const link = issueLink(api, (k) => {
    wanted = k;
    if (task) setTask(task);
  });
  const bar = h('div.kb-iw-bar');
  const host = h('div.kb-tv-issue', {}, link.chips, bar, link.form);
  /** The bar (floating beside the issue, or `miss`: a box that says why there is none to show) and what is under the form. */
  let own: (Node | string)[] = [];
  /** The bar's own content, then the link buttons the task has now (none in the archive); a bar with nothing in it is not shown. */
  const fillBar = () => {
    // A button of the bar that had the keyboard keeps it: the bar is filled again around it.
    const active = document.activeElement;
    const shown = link.buttons.filter((b) => !b.classList.contains('hidden'));
    bar.replaceChildren(...own, ...shown);
    bar.classList.toggle('hidden', !own.length && !shown.length);
    if (active instanceof HTMLElement && active !== document.activeElement && bar.contains(active)) active.focus({ preventScroll: true });
  };
  const put = (miss: boolean, inBar: (Node | string)[], ...content: Node[]) => {
    bar.className = miss ? 'kb-iw-miss' : 'kb-iw-bar';
    own = inBar;
    fillBar();
    while (link.form.nextSibling) link.form.nextSibling.remove();
    host.append(...content);
  };
  /** Why the issue shown couldn't be read, while its box (which shows the task's own link) is up. */
  let failed: { why: string; url: string } | null = null;
  let key = '';
  let view: IssueView | null = null;
  let gone = false;
  let drawn = false;
  // The issue source the issue shown came through, for the reads after the first.
  let source: string | undefined;
  const current = (k: string) => !gone && key === k;
  // The comment being written under each issue, by task and issue; `shownId` is the view's own.
  const drafts = commentDrafts();
  let shownId = '';
  const commentBox = () => view?.el.querySelector<HTMLTextAreaElement>('textarea[data-focus^="issue-comment:"]');
  /** Takes the view away, keeping the comment being written in it for when its issue is shown again. */
  const dropView = () => {
    const box = commentBox();
    if (box) drafts.keep(shownId, box.value);
    view?.destroy();
    view = null;
  };
  // The task this issue was made for is the viewer's own; a ticket may have several tasks.
  const plain = (i: NormalizedIssue): NormalizedIssue => ({ ...i, taskId: undefined });

  const load = async (project: string, ticket: TaskTicket, fresh: boolean): Promise<NormalizedIssue | undefined> => {
    const k = key;
    const msg = await api.request<Detail>(issueGetMsg(project, ticket.key, { source, fresh }));
    if (!current(k)) return undefined;
    source ??= msg.issue.sourceId;
    return plain(msg.issue);
  };
  const fail = (project: string, ticket: TaskTicket, why: string) => {
    const url = safeUrl(ticket.url);
    failed = { why, url };
    const again = btn('Retry', { icon: 'rotate-cw', size: 'sm', attrs: { 'data-focus': 'issue-retry', title: 'Read the issue from its source again' } });
    again.addEventListener('click', () => show(project, ticket, true));
    put(true, [url ? outLink(ticket.key, url, { class: 'kb-iw-key', title: 'Open it at the source' }) : h('span.kb-iw-key', {}, ticket.key), h('p.kb-muted', {}, why), again]);
  };
  const show = (project: string, ticket: TaskTicket, fresh: boolean) => {
    const k = key;
    const id = `${task?.id ?? ''}\n${k}`;
    dropView();
    failed = null;
    put(false, [], h('p.kb-muted', {}, 'Loading the issue…'));
    load(project, ticket, fresh).then(
      (issue) => {
        if (!issue || !current(k)) return;
        const refresh = btn('Refresh', { icon: 'refresh-cw', size: 'sm', attrs: { title: 'Read the issue from its source again', 'data-focus': 'issue-refresh' } });
        const reload = () => load(project, ticket, true);
        view = issueView(api, project, issue, openTask, { reload, title: true, whole: true, onCommentSent: (text) => {
          drafts.sent(id, text);
          // Shown again before the answer came: the box was refilled from the draft, so it is emptied too (newer text stays).
          const box = shownId === id ? commentBox() : null;
          if (box && box.value.trim() === text.trim()) box.value = '';
        } });
        shownId = id;
        const box = commentBox();
        if (box) box.value = drafts.of(id);
        refresh.addEventListener('click', () => {
          refresh.disabled = true;
          reload()
            .then((i) => i && view?.set(i, true))
            .catch((e: Error) => toast(e.message || 'The issue could not be read', 'error'))
            .finally(() => (refresh.disabled = false));
        });
        put(false, [refresh], view.el);
      },
      (err: Error) => current(k) && fail(project, ticket, err.message || 'The issue could not be read'),
    );
  };

  const setTask = (next: KanbanTask) => {
    task = next;
    const sel = selectedTicket(ticketsOf(next), wanted);
    link.set(next, sel?.key ?? '');
    const nextKey = issueKeyOf(next.project, sel?.key);
    if (nextKey === key && (key || drawn)) {
      // The same issue: what is shown stays (a comment being written too). Only the box of one that
      // couldn't be read shows the issue's own link, and the bar's buttons go with the archive.
      if (failed && sel && failed.url !== safeUrl(sel.url)) fail(next.project, sel, failed.why);
      else fillBar();
      return;
    }
    key = nextKey;
    drawn = true;
    failed = null;
    source = undefined;
    dropView();
    if (!sel) put(true, [h('p.kb-muted', {}, 'No issue is linked to this task.')]);
    else show(next.project, sel, false);
  };

  return {
    host,
    setTask,
    destroy() {
      gone = true;
      view?.destroy();
      view = null;
    },
  };
}
