// The DOM-free part of the issue actions (issueactions.ts): which cards get them, what kind of key an
// issue has, the Jira "me" pinned per site, and how the status choices are listed.

import type { IssuePerson, IssueTransition } from '../../shared/kanban/issueops.js';
import { toast } from '../ui/dom';

/** What the panel needs to know of the issue: from the kanban's list, or a 3D card. */
export interface ActionIssue {
  key: string;
  url?: string;
  status?: string;
  assignee?: string;
  /** The issue source it was listed or opened through: its actions go through that source's Jira connection. */
  sourceId?: string;
}

/** The name the issue's comment box keeps across redraws (its data-focus): the issue's own, so the box of another issue the task is linked to next is another box (the large editor follows a field by this name, ui/textexpand.ts). */
export const commentFocus = (issue: Pick<ActionIssue, 'key' | 'sourceId'>) => `issue-comment:${issue.sourceId ?? ''}:${issue.key}`;

/**
 * The comments being written in a task's Issue tab, by task and issue (`id`): the tab shows one issue
 * at a time and builds its comment box again when another is selected, so what was typed under an
 * issue is kept here and put back when that issue is shown again. An empty box (a sent comment
 * empties it) keeps nothing. They live as long as the task's window.
 */
export function commentDrafts() {
  const held = new Map<string, string>();
  return {
    keep: (id: string, text: string) => void (text.trim() ? held.set(id, text) : held.delete(id)),
    of: (id: string) => held.get(id) ?? '',
    /** A comment was posted: its draft goes, unless a newer one was typed meanwhile. */
    sent: (id: string, text: string) => void (held.get(id)?.trim() === text.trim() && held.delete(id)),
  };
}

/** A link from a source, only when it's http(s): nothing else goes into an href. */
export function safeUrl(url: string | undefined): string {
  return url && /^https?:\/\//i.test(url) ? url : '';
}

/** The panel's view of an issue from the kanban's list (one assignee) or a 3D card (its assignees). */
export function actionIssue(i: { key?: string; url: string; status?: string; assignee?: string; assignees?: string[]; sourceId?: string }): ActionIssue {
  const assignee = i.assignee ?? (i.assignees?.join(', ') || undefined);
  return { key: i.key ?? '', url: safeUrl(i.url) || undefined, status: i.status, assignee, ...(i.sourceId ? { sourceId: i.sourceId } : {}) };
}

/**
 * The status to show: the choices' own `current` when they named one (a board's Status option, in the
 * choices' words), else the issue's (a repository copy says OPEN while its board says "In Review").
 */
export const shownStatus = (issueStatus: string | undefined, current: string | undefined) => current ?? issueStatus ?? '—';

/** Whether a move is GitHub's close or reopen, which changes the issue itself (its window fetches it again). */
export const closesOrReopens = (transitionId: string) => transitionId.startsWith('gh:');

/** Whether the key is a GitHub one (`gh:owner/repo#5`, `ghp:owner/1#item`); anything else is Jira's or Azure Boards' (`ab:org/project#5`), where "me" is pinned per site. */
export const isGithubKey = (key: string) => /^ghp?:/.test(key);

/** Where a card's actions go: its key on the floor's project, or nowhere (a card with no key is upstream's own issue, and has none). */
export function actionsTarget(card: { key?: string }, project: string | null | undefined): { project: string; key: string } | undefined {
  return card.key && project ? { project, key: card.key } : undefined;
}

/** A comment on a card, by its key (put on its task by the office); undefined: upstream's gh.comment, for a card without a key. */
export function keyedComment(card: { key?: string }, project: string | null | undefined, text: string) {
  const to = actionsTarget(card, project);
  return to ? { t: 'kanban.issue.comment' as const, project: to.project, issueKey: to.key, text } : undefined;
}

/** The Jira site an issue is on, from its link (the pinned "me" is per site). */
export function jiraSite(url: string | undefined): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

const PIN_KEY = (site: string) => `kb-jira-me:${site}`;

/** The person pinned as "me" on a Jira site, if any. */
export function pinnedMe(site: string): IssuePerson | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(PIN_KEY(site)) ?? 'null') as IssuePerson | null;
    return v && typeof v.id === 'string' && typeof v.name === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

export function setPinnedMe(site: string, who: IssuePerson | undefined) {
  try {
    if (who) localStorage.setItem(PIN_KEY(site), JSON.stringify({ id: who.id, name: who.name }));
    else localStorage.removeItem(PIN_KEY(site));
  } catch {
    toast('This browser can’t remember who you are (storage is off)', 'warn');
  }
}

/** A transition's line in the list: its name, where it leads when that isn't the same, and what it needs. */
export function transitionLabel(t: IssueTransition): string {
  const to = t.to && t.to !== t.name ? ` → ${t.to}` : '';
  return `${t.name}${to}${t.needs?.length ? ` (needs ${t.needs.join(', ')})` : ''}${t.current ? ' ✓' : ''}`;
}

/** The transitions by group, in the order the groups first come. */
export function groupTransitions(ts: readonly IssueTransition[]): [string, IssueTransition[]][] {
  const groups = new Map<string, IssueTransition[]>();
  for (const t of ts) {
    const g = t.group ?? '';
    const list = groups.get(g);
    if (list) list.push(t);
    else groups.set(g, [t]);
  }
  return [...groups];
}

/**
 * The read of a task's issue (kanban.issue.get). `source` is the issue source the issue shown came
 * through: a later read names it, so a key two Jira sites both have is read from the same site again
 * (and the actions panel, which keeps to that source, stays in step with what is shown).
 */
export function issueGetMsg(project: string, issueKey: string, o: { source?: string; fresh?: boolean } = {}) {
  return { t: 'kanban.issue.get' as const, project, issueKey, ...(o.source ? { source: o.source } : {}), ...(o.fresh ? { fresh: true } : {}) };
}

/** How much of a body the office's issues list carries (LIST_BODY in the server's issues module): a plain cut, no marker. */
export const LIST_BODY = 4000;

/**
 * The body to keep when the issues list (cut at LIST_BODY) has the issue again; `whole` says the
 * held body was read whole (kanban.issue.get), whatever its length. A listed body shorter than the
 * cut is whole and wins. A full-length one may be cut: over a body held whole the held one stays,
 * and `stale` says the listed copy is not its start (the source changed, or grew past the cut), so
 * the whole body is to be read again. A held body that is a list copy itself gives way to the newer copy.
 */
export function listedBody(held: string, whole: boolean, listed: string): { body: string; whole: boolean; stale: boolean } {
  if (listed.length < LIST_BODY) return { body: listed, whole: true, stale: false };
  if (!whole) return { body: listed, whole: false, stale: false };
  return { body: held, whole: true, stale: !held.startsWith(listed) };
}
