// Changing the issues a task is linked to, from its Issue tab (issuetab.ts), whatever the task's status
// but the archive. A row of chips, one per linked issue (the primary first and marked): a chip selects
// the issue the tab shows, its ✕ unlinks it. "Add issue" picks one from the project's issues (the picker
// of the new-task form), "Type a key" adds one by hand (a project may have no issue source, or the issue
// isn't on its list) and "Make primary" moves the selected issue to the front. Every change sends
// kanban.task.update with the whole list; the task the office then broadcasts is what redraws the tab.
//
// The chips, the buttons and the form are built once and live as long as the tab: the task view redraws
// on every update, and what is being typed (and the keyboard's place, by data-focus) has to outlive that.

import './issuelink.css';
import { h, toast } from '../ui/dom';
import { icon, iconButton } from '../ui/icons';
import { btn } from '../ui/kit';
import { confirmDialog } from '../ui/prompt';
import { KANBAN_LIMITS, type KanbanTaskPatch } from '../../shared/kanban/protocol.js';
import { ticketKeys, ticketsOf, type TaskTicket } from '../../shared/kanban/tickets.js';
import type { KanbanTask } from '../../shared/kanban/types.js';
import type { KanbanApi, KanbanOk } from './api';
import { added, asPrimary, canChangeIssue, removed, savedText, ticketsPatch, typed } from './issuelinkmodel';
import { run, textInput } from './ui';

export interface IssueLink {
  /** The linked issues as chips; hidden while there are none. */
  chips: HTMLElement;
  /** The buttons, for the tab's bar: none of them shows on an archived task. */
  buttons: HTMLElement[];
  /** The key-by-hand form, hidden until "Type a key" opens it. */
  form: HTMLElement;
  /** The task as it is now, and the key of the issue the tab shows ('' for none). */
  set(task: KanbanTask, selected: string): void;
}

/** `select` hears the key of the issue to show: a chip was clicked, or an issue was just added. */
export function issueLink(api: KanbanApi, select: (key: string) => void): IssueLink {
  let task: KanbanTask | null = null;
  let shown = '';
  /** What the chips were drawn from: they are only built again when it changes (a chip with the keyboard keeps it). */
  let drawn = '';
  const chips = h('div.kb-il-chips.hidden', { role: 'group', 'aria-label': 'Linked issues' });
  const add = btn('Add issue', { size: 'sm', icon: 'plus', attrs: { title: 'Link one more of the project’s issues to this task', 'data-focus': 'issue-pick' } });
  const type = btn('Type a key', { size: 'sm', icon: 'keyboard', attrs: { title: 'Add an issue by typing its key and link by hand', 'aria-expanded': 'false', 'data-focus': 'issue-type' } });
  const primary = btn('Make primary', { kind: 'quiet', size: 'sm', icon: 'star', attrs: { title: 'Make the issue shown the task’s primary one (the first of its issues)', 'data-focus': 'issue-primary' } });
  const key = textInput('', { maxlength: KANBAN_LIMITS.ticket, placeholder: 'UYT-1415 / gh:owner/repo#12', 'aria-label': 'Issue key', 'data-focus': 'issue-key' });
  const link = textInput('', { maxlength: KANBAN_LIMITS.url, placeholder: 'https://… (optional)', type: 'url', 'aria-label': 'Issue link', 'data-focus': 'issue-link' });
  const saveBtn = btn('Add', { kind: 'primary', size: 'sm', attrs: { type: 'submit', title: 'Link the issue with this key to the task', 'data-focus': 'issue-save' } });
  const cancel = btn('Cancel', { kind: 'quiet', size: 'sm', attrs: { 'data-focus': 'issue-cancel' } });
  const form = h('form.kb-il-form.hidden', { 'aria-label': 'The issue’s key and link' }, key, link, saveBtn, cancel) as HTMLFormElement;

  const opened = () => !form.classList.contains('hidden');
  const open = (on: boolean) => {
    form.classList.toggle('hidden', !on);
    type.setAttribute('aria-expanded', String(on));
    if (!on) return;
    key.value = link.value = '';
    key.focus();
  };

  /** Sends the list for the task shown now; true once the office has taken it. */
  const save = async (list: readonly TaskTicket[], button: HTMLButtonElement, done: string): Promise<boolean> => {
    const t = task;
    if (!t || !canChangeIssue(t)) return false;
    const patch: KanbanTaskPatch = ticketsPatch(list);
    return !!(await run(() => api.request<KanbanOk>({ t: 'kanban.task.update', id: t.id, patch }), button, done));
  };
  /** Adds what `build` makes of the list as it is now (or says why not), then shows the new issue. */
  const addWith = async (build: (list: TaskTicket[]) => TaskTicket[] | string, button: HTMLButtonElement, complain: (why: string) => void): Promise<void> => {
    const next = build(ticketsOf(task ?? undefined));
    if (typeof next === 'string') return complain(next);
    const one = next[next.length - 1].key;
    if (!(await save(next, button, savedText('added', one)))) return;
    open(false);
    select(one);
  };

  add.addEventListener('click', () => {
    const t = task;
    if (!t) return;
    // The picker opens over the task's window and closes back onto it: the keyboard returns to the button.
    void import('./issues').then(
      (m) => m.openIssuePicker(api, t.project, (issue) => void (task?.id === t.id && addWith((list) => added(list, issue), add, (why) => toast(why, 'warn'))), () => add.focus(), ticketKeys(t)),
      (err: Error) => toast(err.message, 'error'),
    );
  });
  type.addEventListener('click', () => open(!opened()));
  cancel.addEventListener('click', () => {
    open(false);
    type.focus();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void addWith(
      (list) => typed(key.value, link.value, list),
      saveBtn,
      (why) => {
        toast(why, 'warn');
        (/link/i.test(why) ? link : key).focus();
      },
    );
  });
  primary.addEventListener('click', () => shown && void save(asPrimary(ticketsOf(task ?? undefined), shown), primary, savedText('primary', shown)));
  const unlink = (k: string, button: HTMLButtonElement) => {
    const t = task;
    if (!t) return;
    confirmDialog(`Unlink ${k} from task #${t.id}?`, 'The issue itself is not touched, and it can be linked again afterwards.', 'Unlink', () => void (task?.id === t.id && save(removed(ticketsOf(task), k), button, savedText('removed', k))));
  };

  const chip = (x: TaskTicket, first: boolean, can: boolean) => {
    const on = x.key === shown;
    const pick = h(
      'button.kb-il-pick',
      { type: 'button', 'aria-pressed': String(on), title: `${x.key}${first ? ' (the primary issue)' : ''}`, 'data-focus': `issue-chip-${x.key}`, onclick: () => select(x.key) },
      icon('ticket', { size: 12 }),
      h('span.kb-il-key', {}, x.key),
      first ? h('span.check-chip-tag', {}, 'Primary') : null,
    );
    const drop = can ? iconButton('x', `Unlink ${x.key}`, { class: 'xs', 'data-focus': `issue-unlink-${x.key}` }, 12) : null;
    drop?.addEventListener('click', () => unlink(x.key, drop));
    return h('span.kb-il-chip', { class: `${on ? 'on' : ''}${first ? ' primary' : ''}` }, pick, drop);
  };

  return {
    chips,
    buttons: [add, type, primary],
    form,
    set(next, selected) {
      const other = !!task && task.id !== next.id;
      task = next;
      shown = selected;
      const can = canChangeIssue(next);
      const list = ticketsOf(next);
      add.classList.toggle('hidden', !can);
      type.classList.toggle('hidden', !can);
      primary.classList.toggle('hidden', !can || !selected || list[0]?.key === selected);
      // Another task under the form, or the task went to the archive: what it held is stale.
      if (opened() && (other || !can)) open(false);
      const sig = JSON.stringify([next.id, list.map((x) => x.key), selected, can]);
      if (sig === drawn) return;
      drawn = sig;
      const focus = chips.contains(document.activeElement) ? (document.activeElement as HTMLElement).getAttribute('data-focus') : null;
      chips.replaceChildren(...list.map((x, i) => chip(x, i === 0, can)));
      chips.classList.toggle('hidden', !list.length);
      // The chip that had the keyboard keeps it; one that was unlinked hands it to the chip shown.
      if (focus) (chips.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focus)}"]`) ?? chips.querySelector<HTMLElement>('.kb-il-chip.on .kb-il-pick'))?.focus({ preventScroll: true });
    },
  };
}
