// The shared task view: one task in full, as the kanban page's task window and the 3D office's windows
// show it (docs/kanban-coupling.md, "The shared task view"), built from the window shell's parts
// (ui/shell.ts): a rich header (id, status, phase, the tools and, in a window of its own, the ✕; the
// title; the tabs), a body whose Overview has the details rail beside it, and a footer with the task's
// actions on every tab. Tabs: Overview (what it waits for, description, criteria, reports,
// attachments), Conversation (write at the top, newest first), Plan (its versions), Runs (every phase it
// ran), Terminal (the kanban page only: the 3D worker window has its own), Changes (the task's Changes
// view, changesview.ts; not in the worker window, whose header has Changes for it), Images (the
// before/after pictures of its UI changes, taskimages.ts), Environment (taskenv.ts; only for a task that has one), Pull requests and Issue.
//
// As a window of its own (openTaskModal) the view's root is the modal itself, so the header's ✕ is the
// window's; mounted in another window (mountTaskView: the worker window's Task tab) it has no ✕.
//
// It fetches the task with kanban.task.get on the connection's kanban bus (api.ts) and follows the
// kanban.task / kanban.comment / kanban.run / kanban.plan deltas for it. On the kanban page those come
// from the page's own subscription; anywhere else it asks for its project's deltas with api.watch(),
// which subscribes the connection for as long as a view needs it and never fights a page's filter.
// Its panes are taskoverview.ts (and taskdetails.ts, the rail), taskconv.ts, taskplan.ts, taskruns.ts
// and taskprs.ts; the buttons are taskactionbar.ts's, from the lists in taskactions.ts.
// Its styles (taskview.css) are scoped under .kb-tv and load with this module, so the 3D page gets
// them only when it uses the view.

import './taskview.css';
import { h, openModal, toast, type Modal } from '../ui/dom';
import { icon } from '../ui/icons';
import { btn, phaseBadge as phasePill, pill } from '../ui/kit';
import { shellHead } from '../ui/shell';
import { store } from '../state';
import type { Net } from '../net';
import type { KanbanServerMsg } from '../../shared/kanban/protocol.js';
import type { KanbanProjectInfo, KanbanSettings, KanbanTask, KanbanTaskCard, TaskStatus } from '../../shared/kanban/types.js';
import { isRunning } from '../../shared/kanban/moves.js';
import { ticketsOf } from '../../shared/kanban/tickets.js';
import { kanbanApi, type KanbanApi, type KanbanOk } from './api';
import { attachBox } from './attachbox';
import { REVIEW_DEFAULTS } from './defaults';
import { phaseBadge, showIn3dLink, tabFor, visibleTabs, type TaskTab } from './model';
import { kstore } from './store';
import { onSendKey } from './sendkey';
import { mountChangesView, type ChangesViewHandle } from './changesview';
import { mountIssueTab } from './issuetab';
import { mountTaskImages, type TaskImages } from './taskimages';
import { mountTaskEnv, type TaskEnv } from './taskenv';
import { run, tabCount, tabStrip, textArea } from './ui';
import { Conversation, COMMENTS_PAGE } from './taskconv';
import { footerButtons } from './taskactionbar';
import type { Detail, FileBox, TaskCtx, TaskViewOptions } from './taskctx';
import { detailsPane } from './taskdetails';
import { overviewPane } from './taskoverview';
import { planPane } from './taskplan';
import { PrComments } from './taskprcomments';
import { prsPane } from './taskprs';
import { Reports } from './taskreports';
import { runsPane, terminalPane } from './taskruns';
import { RETRY_ATTR, retryText } from './taskwaiting';

export type { TaskViewOptions } from './taskctx';

const TAB_NAMES: Record<TaskTab, string> = { overview: 'Overview', conversation: 'Conversation', plan: 'Plan', runs: 'Runs', terminal: 'Terminal', changes: 'Changes', images: 'Images', env: 'Environment', prs: 'Pull requests', issue: 'Issue' };

export interface TaskViewHandle {
  destroy(): void;
}

/** What the kanban page drives on top of destroy(). */
export interface TaskView extends TaskViewHandle {
  readonly taskId: number;
  readonly tab: TaskTab;
  setTab(tab: TaskTab): void;
  render(): void;
}

/** What's typed in a task's answer and plan boxes, kept across redraws and across windows opened again. */
const drafts = new Map<number, Map<string, string>>();
/** Under this width the details rail drops under the content. */
const NARROW = 900;

/** Mounts a task's view into `container` (appended to it); destroy() takes it out and stops its subscriptions. */
export function mountTaskView(container: HTMLElement, opts: TaskViewOptions): TaskView {
  const view = new View(opts, false);
  container.append(view.root);
  return view;
}

/**
 * A task in a window of its own (the 3D office, the 2D view, a #123 link in an embedded view): the
 * view as a modal, with the ✕ at the right of its header; ✕ and Esc close it (and, in the 3D office, put you
 * straight back into mouse-look, as every upstream window does).
 */
export function openTaskWindow(net: Net, taskId: number): Modal {
  return openTaskModal(net, taskId, { embedded: true }).modal;
}

/**
 * A task window with the page's own options: the kanban page opens it not embedded (so it keeps Show
 * in 3D, VS Code, the Terminal and Changes tabs) and with its hooks. `onClosed` hears every close.
 */
export function openTaskModal(net: Net, taskId: number, opts: Omit<TaskViewOptions, 'net' | 'taskId' | 'onClose'> & { onClosed?(): void } = {}): { modal: Modal; view: TaskView } {
  const { onClosed, ...viewOpts } = opts;
  let modal: Modal | null = null;
  // Drawn first, so the header's ✕ is there before openModal looks for a window's own.
  const view = new View({ ...viewOpts, net, taskId, onClose: () => modal?.close() }, true);
  const el = view.root;
  modal = openModal(el, {
    onClose: () => {
      view.destroy();
      onClosed?.();
    },
    backdropCloses: true,
    doing: `reading task #${taskId}`,
    reading: true,
  });
  setTimeout(() => el.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.focus({ preventScroll: true }), 30);
  return { modal, view };
}

class View implements TaskView {
  readonly taskId: number;
  private api: KanbanApi;
  private embedded: boolean;
  private changesTab: boolean;
  readonly root: HTMLElement;
  /** The open tab's panel (the shell's main), the details rail beside it and the row that holds both: kept across redraws, so their scroll stays. */
  private body = h('div.shell-main.kb-detail-body', { role: 'tabpanel' });
  private rail = h('aside.shell-rail.hidden', { 'aria-label': 'Details' });
  private row = h('div.shell-body.solo', {}, this.body, this.rail);
  private head: HTMLElement | null = null;
  private foot: HTMLElement | null = null;
  private d: Detail | null = null;
  private error = '';
  private current: TaskTab;
  /** The answer and change-request boxes, kept across redraws so their uploaded files stay. */
  private fileBoxes = new Map<string, FileBox>();
  private refetch: ReturnType<typeof setTimeout> | undefined;
  private strip: ReturnType<typeof tabStrip<TaskTab>> | null = null;
  private card: KanbanTaskCard | undefined;
  private projects: KanbanProjectInfo[];
  private settings: KanbanSettings | null;
  private offs: (() => void)[] = [];
  private unwatch: (() => void) | null = null;
  private destroyed = false;
  /** The Changes tab's view: mounted the first time the tab opens, taken down when another tab does. */
  private issue: ReturnType<typeof mountIssueTab> | null = null;
  private changes: { host: HTMLElement; view: ChangesViewHandle } | null = null;
  private reports: Reports;
  /** The Pull requests tab's review comments: read with the task, like the reports. */
  private prComments: PrComments;
  /** The Images tab: its list is read with the task (for the tab's count), its pictures drawn once and kept. */
  private images: TaskImages;
  /** The Environment tab (taskenv.ts): in the strip only when the task has one. */
  private env: TaskEnv;
  private conv: Conversation;
  /** What the panes see of this view. */
  private c: TaskCtx;

  /** `asWindow`: the view is the modal itself (openTaskModal), else a part of another window. */
  constructor(
    private o: TaskViewOptions,
    asWindow: boolean,
  ) {
    this.taskId = o.taskId;
    this.embedded = !!o.embedded;
    this.changesTab = o.changesTab ?? true;
    this.api = kanbanApi(o.net);
    this.current = tabFor(o.tab, this.embedded, this.changesTab);
    this.root = asWindow ? h('div.modal.shell.kb-tv.kb-task-window', { role: 'dialog', 'aria-modal': 'true', 'aria-label': `Task #${o.taskId}` }) : h('div.shell.kb-tv');
    this.root.append(this.row);
    this.card = kstore.tasks.get(o.taskId);
    this.projects = kstore.projects;
    this.settings = kstore.settings;
    const ui = { agentOpen: false };
    const view = this;
    this.c = {
      o,
      ui,
      api: this.api,
      taskId: this.taskId,
      embedded: this.embedded,
      get detail() {
        return view.d;
      },
      settings: () => this.settings,
      project: (id) => this.projectOf(id),
      review: (task) => this.reviewSettings(task),
      req: (msg, button, done) => this.req(msg, button, done),
      openTask: (id) => this.openTask(id),
      setTab: (tab) => this.setTab(tab),
      paint: (onlyOn) => {
        if (this.destroyed || (onlyOn && this.current !== onlyOn)) return;
        const restore = this.focusMark();
        this.paintBody();
        restore();
      },
      focusBox: (key) => void setTimeout(() => this.root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`)?.focus(), 0),
      drafts: () => this.drafts(),
      fileBox: (key, attrs) => this.fileBox(key, attrs),
      alive: () => !this.destroyed,
    };
    this.reports = new Reports(this.c);
    this.prComments = new PrComments(this.c);
    this.images = mountTaskImages(this.taskId, () => this.render(), () => this.projectOf(this.task?.project ?? this.card?.project ?? '')?.repos ?? []);
    this.env = mountTaskEnv(this.api, this.taskId, () => this.render(), () => !!this.task?.workspace);
    this.conv = new Conversation(this.c);
    this.offs.push(
      this.api.on((msg) => this.onMsg(msg)),
      // A worker's name and state (Terminal) come from the floor's workers.
      store.on('workers', () => this.workersChanged()),
    );
    // The retry countdown of the Overview's banner.
    const timer = setInterval(() => {
      for (const el of this.root.querySelectorAll<HTMLElement>(`[${RETRY_ATTR}]`)) el.textContent = retryText(Number(el.getAttribute(RETRY_ATTR)));
    }, 1000);
    this.offs.push(() => clearInterval(timer));
    // The rail drops under the content by the view's own width: in a worker's window it is narrower than the page.
    if (typeof ResizeObserver !== 'undefined') {
      const sized = new ResizeObserver(() => this.root.classList.toggle('narrow', this.root.clientWidth < NARROW));
      sized.observe(this.root);
      this.offs.push(() => sized.disconnect());
    }
    this.render();
    void this.load();
  }

  get tab(): TaskTab {
    return this.current;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.refetch);
    for (const off of this.offs) off();
    this.unwatch?.();
    this.dropChanges();
    this.dropIssue();
    this.images.destroy();
    this.env.destroy();
    this.root.remove();
  }

  setTab(tab: TaskTab) {
    const to = tabFor(tab, this.embedded, this.changesTab);
    if (to === this.current) return;
    this.current = to;
    this.strip?.set(to);
    this.paintBody();
    this.o.onTab?.(to);
  }

  private get task(): KanbanTask | undefined {
    return this.d?.task;
  }

  private projectOf(id: string): KanbanProjectInfo | undefined {
    return this.projects.find((p) => p.id === id);
  }

  private openTask(id: number) {
    if (this.o.openTask) this.o.openTask(id);
    else openTaskWindow(this.o.net, id);
  }

  private async load(): Promise<boolean> {
    if (this.destroyed) return false;
    try {
      const d = await this.api.request<Detail>({ t: 'kanban.task.get', id: this.taskId, comments: COMMENTS_PAGE });
      if (this.destroyed) return false;
      // Older pages already loaded stay, under the fresh newest page.
      const prev = this.d;
      const older = prev ? prev.comments.filter((c) => c.id < (d.comments[0]?.id ?? Infinity)) : [];
      this.d = { ...d, comments: [...older, ...d.comments], commentsMore: older.length && prev ? prev.commentsMore : d.commentsMore };
      this.error = '';
      // Its project's deltas (a no-op where a page's own subscription already brings them).
      this.unwatch ??= this.api.watch(d.task.project);
      const key = `${d.task.status}:${d.task.phase ?? ''}:${d.task.runState}`;
      this.reports.follow(key);
      this.prComments.follow(key);
      // An agent saves its pictures without a word to the board: read with every fresh copy of the task.
      this.images.refresh();
      if (this.env.shown) this.env.refresh();
    } catch (err) {
      if (this.destroyed) return false;
      this.error = (err as Error).message;
      this.render();
      return false;
    }
    this.render();
    return true;
  }

  /** A burst of changes is one fetch, a moment later. */
  private later() {
    clearTimeout(this.refetch);
    this.refetch = setTimeout(() => void this.load(), 250);
  }

  private onMsg(msg: KanbanServerMsg) {
    if (this.destroyed) return;
    const d = this.d;
    const replace = <T extends { id: number }>(list: T[], item: T) => {
      const i = list.findIndex((x) => x.id === item.id);
      if (i >= 0) list[i] = item;
      else list.push(item);
    };
    switch (msg.t) {
      case 'kanban.snapshot': {
        this.projects = msg.projects;
        this.settings = msg.settings;
        this.card = msg.tasks.find((c) => c.id === this.taskId) ?? this.card;
        // A (re)subscription: whatever happened before it is in the task, fetched again.
        if (d && (msg.project === null || msg.project === d.task.project)) this.later();
        else this.render();
        return;
      }
      case 'kanban.projects':
        this.projects = msg.projects;
        return this.render();
      case 'kanban.settings':
        this.settings = msg.settings;
        return this.render();
      case 'kanban.task':
        if (msg.task.id !== this.taskId) return;
        this.card = msg.task;
        return this.later();
      case 'kanban.task.removed':
        if (msg.id !== this.taskId) return;
        // Also what a subscriber without the archive hears when the task is archived: gone only if the office says so.
        void this.load().then((ok) => {
          if (ok || this.destroyed) return;
          toast(`Task #${this.taskId} was deleted`, 'warn');
          this.o.onClose?.();
        });
        return;
      case 'kanban.comment':
        if (!d || msg.comment.taskId !== this.taskId) return;
        replace(d.comments, msg.comment);
        d.comments.sort((a, b) => a.id - b.id);
        break;
      case 'kanban.run':
        if (!d || msg.run.taskId !== this.taskId) return;
        replace(d.runs, msg.run);
        break;
      case 'kanban.plan':
        if (!d || msg.plan.taskId !== this.taskId) return;
        replace(d.plans, msg.plan);
        break;
      default:
        return;
    }
    this.render();
  }

  // --- Frame ------------------------------------------------------------------------------------
  render() {
    if (this.destroyed) return;
    const restore = this.focusMark();
    const id = this.taskId;
    const card = this.card;
    const task = this.task;
    const title = task?.title ?? card?.title ?? '';
    const status: TaskStatus | undefined = task?.status ?? card?.status;
    const running = task ? isRunning(task) : card ? isRunning(card) : false;
    const badge = card ? phaseBadge(card) : task ? phaseBadge({ ...task, reviewRounds: this.reviewSettings(task).rounds }) : null;
    const waitingReason = task?.waitingReason ?? card?.waitingReason;
    const tools: HTMLElement[] = [];
    if (task && !this.embedded) {
      const w = task.workerId ? store.workers.get(task.workerId) : undefined;
      tools.push(h('a.btn.quiet.sm', { href: showIn3dLink(task.project, task.workerId, w?.deskId), title: 'The 3D office, at this task’s worker (or on its floor)', 'data-focus': 'tool-3d' }, icon('map-pin'), 'Show in 3D'));
      // The 3D worker window has its own VS Code in its header (kanban/vscode), so only here.
      if (kstore.me.admin) {
        const code = btn('VS Code', { kind: 'quiet', size: 'sm', icon: 'code-xml', attrs: { title: 'Open this task’s folder in VS Code on the office’s computer: its worktree, or all its repositories’ worktrees in one window', 'data-focus': 'tool-code' } });
        code.addEventListener('click', () => void this.req({ t: 'kanban.task.vscode', id: task.id }, code, 'Opening VS Code…'));
        tools.push(code);
      }
    }
    if (task && this.embedded && !this.o.onKanban) {
      tools.push(h('a.btn.quiet.sm', { href: `/kanban?project=${encodeURIComponent(task.project)}&task=${id}${this.current !== 'overview' ? `&tab=${this.current}` : ''}`, title: 'Open this task on the kanban board’s page', 'data-focus': 'tool-kanban' }, icon('square-kanban'), 'Open in the kanban'));
    }
    const d = this.d;
    const planWaits = status === 'waiting' && waitingReason === 'plan_approval';
    const counts: Partial<Record<TaskTab, number>> = d ? { conversation: card?.commentCount ?? d.comments.length, plan: d.plans.length, runs: d.runs.length, images: this.images.count, prs: d.task.prs.length, issue: ticketsOf(d.task).length } : {};
    this.strip = tabStrip(
      visibleTabs(this.embedded, this.changesTab, this.env.shown || this.current === 'env').map((tab) => ({ id: tab, label: [TAB_NAMES[tab], tabCount(counts[tab], tab === 'plan' && planWaits)] })),
      this.current,
      (tab) => {
        this.current = tab;
        this.paintBody();
        this.o.onTab?.(tab);
      },
      'Task',
    );
    const { head, close } = shellHead({
      kind: 'rich',
      title: title || 'Loading…',
      id: `#${id}`,
      pill: status ? pill(status) : null,
      meta: [
        running ? h('span.kb-pulse', { title: 'Running' }) : null,
        badge ? phasePill(badge.phase, badge.round) : null,
      ],
      tools,
      tabs: this.strip.el,
    });
    // The ✕ is the header's only in a window of the task's own; inside another window that one has it.
    if (this.o.onClose) {
      close.dataset.focus = 'close';
      close.addEventListener('click', () => this.o.onClose?.());
    } else {
      close.remove();
      head.querySelector('.shell-sep')?.remove();
    }
    if (this.head) this.head.replaceWith(head);
    else this.root.prepend(head);
    this.head = head;
    if (this.root.getAttribute('role') === 'dialog') this.root.setAttribute('aria-label', title ? `Task #${id}: ${title}` : `Task #${id}`);
    this.paintBody();
    this.paintFooter();
    restore();
  }

  /** The footer: the task's actions, on every tab (taskactionbar.ts); none while the task isn't loaded, or for a task with nothing to do. */
  private paintFooter() {
    const task = this.task;
    const { left, right } = task ? footerButtons(task, this.c) : { left: [], right: [] };
    const foot = left.length || right.length ? h('footer.shell-foot', {}, h('div.shell-foot-left', {}, ...left), h('div.shell-foot-right', {}, ...right)) : null;
    if (this.foot && foot) this.foot.replaceWith(foot);
    else if (foot) this.root.append(foot);
    else this.foot?.remove();
    this.foot = foot;
  }

  /**
   * Notes which box has the focus (by its data-focus) and where its caret is, and returns how to put
   * them back after a redraw, so a delta arriving mid-sentence doesn't take the keyboard away.
   */
  private focusMark(): () => void {
    const el = document.activeElement as HTMLElement | null;
    const key = el && this.root.contains(el) ? el.dataset.focus : undefined;
    if (!key) return () => {};
    const sel = el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? [el.selectionStart, el.selectionEnd] : null;
    return () => {
      const again = this.root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`);
      if (!again || again === document.activeElement) return;
      again.focus({ preventScroll: true });
      if (sel && (again instanceof HTMLTextAreaElement || again instanceof HTMLInputElement)) again.setSelectionRange(sel[0], sel[1]);
    };
  }

  private drafts(): Map<string, string> {
    let m = drafts.get(this.taskId);
    if (!m) drafts.set(this.taskId, (m = new Map()));
    return m;
  }

  /** A text box whose text outlives the view's redraws. */
  private draftArea(key: string, attrs: Record<string, string | number>): HTMLTextAreaElement {
    const ta = textArea(this.drafts().get(key) ?? '', { ...attrs, 'data-focus': key });
    ta.addEventListener('input', () => this.drafts().set(key, ta.value));
    return ta;
  }

  /** A draft text box with a files box, built once (a redraw reuses it); `go` is whatever the latest draw sends with. */
  private fileBox(key: string, attrs: Record<string, string | number>) {
    let b = this.fileBoxes.get(key);
    if (!b) {
      const ta = this.draftArea(key, attrs);
      const wrap = h('div.kb-answerbox.composite');
      const box = { ta, wrap, attach: attachBox({ target: ta, dropZone: wrap, insertLinks: true }), go: () => {} };
      onSendKey(ta, () => box.go());
      this.fileBoxes.set(key, (b = box));
    }
    b.ta.placeholder = String(attrs.placeholder ?? '');
    b.ta.setAttribute('aria-label', String(attrs['aria-label'] ?? ''));
    return b;
  }

  /** The floor's workers changed: only the tab that shows them is redrawn (the Changes view follows them itself). */
  private workersChanged() {
    if (this.destroyed || this.current !== 'terminal') return;
    const restore = this.focusMark();
    this.paintBody();
    restore();
  }

  private paintBody() {
    const scroll = this.body.scrollTop;
    const keep = this.body.dataset.tab === this.current;
    this.body.dataset.tab = this.current;
    this.body.setAttribute('aria-labelledby', `kbtab-${this.current}`);
    const d = this.d;
    if (!d) {
      const again = btn('Retry', { icon: 'rotate-cw', size: 'sm', attrs: { 'data-focus': 'load-retry', title: 'Ask the office for the task again', onclick: () => void this.load() } });
      this.body.replaceChildren(this.error ? h('div.kb-error.kb-row', { role: 'alert' }, icon('triangle-alert'), h('span.grow', {}, this.error), again) : h('p.kb-muted', {}, 'Loading…'));
      this.showRail(null);
      return;
    }
    // The Changes view draws itself: a redraw only tells it who the worker is now.
    if (this.current === 'changes' && this.changes && this.body.childElementCount === 1 && this.body.firstElementChild === this.changes.host) {
      this.changes.view.setWorker(d.task.workerId);
      return;
    }
    if (this.current === 'issue' && this.issue && this.body.firstElementChild === this.issue.host && this.body.childElementCount === 1) {
      this.issue.setTask(d.task);
      return;
    }
    // The Images tab draws itself too; opening it reads the list again.
    if (this.current === 'images' && this.body.firstElementChild === this.images.host && this.body.childElementCount === 1) return;
    if (this.current === 'images' && !keep) this.images.refresh();
    if (this.current === 'env' && this.body.firstElementChild === this.env.host && this.body.childElementCount === 1) return;
    const content: Record<TaskTab, () => HTMLElement[]> = {
      overview: () => overviewPane(this.c, d, this.reports),
      conversation: () => this.conv.pane(d),
      plan: () => planPane(this.c, d),
      runs: () => runsPane(this.c, d),
      terminal: () => terminalPane(this.c, d.task),
      changes: () => [this.changesPane(d.task)],
      images: () => [this.images.host],
      env: () => [this.env.host],
      prs: () => prsPane(this.c, d.task, this.prComments),
      issue: () => [this.issuePane(d.task)],
    };
    if (this.current !== 'changes') this.dropChanges();
    if (this.current !== 'issue') this.dropIssue();
    this.body.replaceChildren(...content[this.current]());
    this.showRail(this.current === 'overview' ? d : null);
    if (keep) this.body.scrollTop = scroll;
  }

  /** The details rail, beside the Overview only: the other tabs get the whole width. */
  private showRail(d: Detail | null) {
    this.rail.classList.toggle('hidden', !d);
    this.row.classList.toggle('solo', !d);
    this.rail.replaceChildren(...(d ? detailsPane(this.c, d) : []));
  }

  private req(msg: Parameters<KanbanApi['request']>[0], button?: HTMLButtonElement, done?: string) {
    return run(() => this.api.request<KanbanOk>(msg), button, done);
  }

  private reviewSettings(task: KanbanTask) {
    return { ...REVIEW_DEFAULTS, ...this.settings?.review, ...this.settings?.projects[task.project]?.review, ...task.overrides.review };
  }


  /** The task's Changes view, kept across redraws (and following a new worker), so its place and live watch stay. */
  private changesPane(task: KanbanTask): HTMLElement {
    if (!this.changes) {
      const host = h('div.kb-tv-changes');
      const view = mountChangesView(host, { net: this.o.net, taskId: this.taskId, workerId: task.workerId, prs: () => this.task?.prs });
      this.changes = { host, view };
    } else this.changes.view.setWorker(task.workerId);
    return this.changes.host;
  }

  /** Takes the Changes view down (another tab, or the view closing): its live watch ends with it. */
  private dropChanges() {
    this.changes?.view.destroy();
    this.changes = null;
  }

  /** The task's Issue tab, kept across redraws so a comment being written stays; down when another tab opens. */
  private issuePane(task: KanbanTask): HTMLElement {
    this.issue ??= mountIssueTab(this.api, (id) => this.openTask(id));
    this.issue.setTask(task);
    return this.issue.host;
  }

  private dropIssue() {
    this.issue?.destroy();
    this.issue = null;
  }
}
