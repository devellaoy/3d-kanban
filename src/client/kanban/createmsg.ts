// What the New task form sends, worked out without the DOM (create.ts reads the fields, this decides):
// a plain kanban.task.create titled by the description's first line, or, when one of its issues was
// picked by Select issue, kanban.issues.createTask for the first picked one, carrying the form's fields
// (the office then takes the title, the link and the text from that issue, makes it the primary, and
// makes one task per issue). The other issues of the form's list ride either message as `tickets`.

import { KANBAN_LIMITS, type IssueTaskFields, type KanbanClientMsg } from '../../shared/kanban/protocol.js';
import type { KanbanEffort, KanbanTool, ReviewSettings } from '../../shared/kanban/types.js';
import type { TaskTicket } from '../../shared/kanban/tickets.js';
import { ticketsPatch, typed } from './issuelinkmodel';
import { titleFrom } from './office';

type WithoutRid<T> = T extends unknown ? Omit<T, 'rid'> : never;
export type NewTaskMsg = WithoutRid<Extract<KanbanClientMsg, { t: 'kanban.task.create' | 'kanban.issues.createTask' }>>;

/** An issue in the form's list: `picked` when it came from Select issue (one of the project's issues, with its title). */
export interface FormTicket extends TaskTicket {
  picked?: boolean;
  title?: string;
}

/**
 * The list with what stands in the add row's boxes, not yet added, as its last issue: someone who types
 * one key and presses Create gets that issue. Nothing typed, the list as it is; otherwise as `typed`.
 */
export function withTyped(list: readonly FormTicket[], key: string, link: string): FormTicket[] | string {
  return key.trim() || link.trim() ? typed(key, link, list) : [...list];
}

/**
 * The list with its first picked issue at the front: the office makes the task from that one and so
 * makes it the primary, and the form's first chip is the one marked Primary. No picked issue, the list as it is.
 */
export function pickedFirst<T extends FormTicket>(list: readonly T[]): T[] {
  const one = list.find((x) => x.picked);
  return one ? [one, ...list.filter((x) => x !== one)] : [...list];
}

/** The form as it stands: the texts as typed, and the rest as the task takes it. */
export interface NewTaskFields {
  project: string;
  description: string;
  /** The issues, the primary first. */
  tickets: readonly FormTicket[];
  /** Everything else the form sets (type, repositories, plan and review, agent, criteria, tags, files). */
  rest: Omit<IssueTaskFields, 'title' | 'description'>;
  start?: boolean;
  /** The dialog's request key: a resend after no answer gets the first one's answer, not a second task. */
  once?: string;
}

/** A line that is nothing but a Markdown image or link: an attached file, which says nothing as a title. */
const ONLY_LINK = /^!?\[[^\]]*\]\([^)]*\)$/;

/**
 * A task's title from its Markdown description: the first line with words of its own (titleFrom), past
 * the lines that are only an attachment's link, which the form puts in the text. A description of
 * nothing but links is titled by its first one.
 */
export function markdownTitle(description: string): string {
  const said = description.split('\n').filter((l) => l.trim() && !ONLY_LINK.test(l.trim()));
  return titleFrom(said.join('\n')) || titleFrom(description);
}

/**
 * The message for a new task. The first picked issue, wherever it stands in the list, is the one the
 * task is made from, and the rest (typed or picked) are linked besides it; with none picked the task
 * is a plain one with the whole list.
 */
export function newTaskMsg(f: NewTaskFields): { msg: NewTaskMsg } | { error: string } {
  const start = f.start ? { start: true } : {};
  const once = f.once ? { once: f.once } : {};
  const description = f.description.trim() ? { description: f.description } : {};
  const tickets = (list: readonly FormTicket[]) => (list.length ? ticketsPatch(list) : {});
  const [from, ...others] = pickedFirst(f.tickets);
  if (from?.picked) {
    return { msg: { t: 'kanban.issues.createTask', project: f.project, issueKey: from.key, ...start, task: { ...f.rest, ...description, ...tickets(others) }, ...once } };
  }
  const title = markdownTitle(f.description).slice(0, KANBAN_LIMITS.title);
  if (!title) return { error: 'Say what the task is: its first line is the title' };
  return { msg: { t: 'kanban.task.create', task: { project: f.project, title, ...f.rest, ...description, ...tickets(f.tickets) }, ...start, ...once } };
}

/** The form's review fields as they stand. */
export interface ReviewForm {
  useReview: boolean;
  /** "Choose the reviewer" is ticked: the task has a reviewer of its own. */
  choose: boolean;
  /** The number beside "Review rounds". */
  rounds: number;
  /** The project's number of rounds, which the box shows until it is changed. */
  baseRounds: number;
  tool: KanbanTool;
  model: string;
  effort: KanbanEffort | '';
  reReviewLastFix: boolean;
}

/**
 * The task's own review settings, or undefined for none: the project's number of rounds with no
 * reviewer chosen is no override at all (the message is then what it was before the number stood beside
 * its tick box); another number alone is a rounds-only override; a chosen reviewer carries everything.
 */
export function reviewOverride(f: ReviewForm): Partial<ReviewSettings> | undefined {
  if (!f.useReview) return undefined;
  if (!f.choose) return f.rounds === f.baseRounds ? undefined : { rounds: f.rounds };
  const out: Partial<ReviewSettings> = { tool: f.tool, rounds: f.rounds, reReviewLastFix: f.reReviewLastFix };
  if (f.model.trim()) out.model = f.model.trim();
  if (f.effort) out.effort = f.effort;
  return out;
}

/** What the form opens with for a stored override: its rounds (the project's without one), and whether a reviewer was chosen (more than the rounds is stored). */
export function reviewStart(override: Partial<ReviewSettings> | undefined, baseRounds: number): { rounds: number; choose: boolean; ownRounds: boolean } {
  return { rounds: override?.rounds ?? baseRounds, choose: !!override && Object.keys(override).some((k) => k !== 'rounds'), ownRounds: override?.rounds !== undefined };
}
