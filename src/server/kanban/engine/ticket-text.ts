// The prompt texts for the issues a task links to: the `Ticket:` lines ({{ticket}}) and the "closes" lines of the
// pull-request prompt ({{closes}}). One line per linked issue; with one issue the text is what it always was.

import { repoRefOf } from '../../../shared/hosting/remote.js';
import { parseAbKey, workItemUrl } from '../../../shared/hosting/workitems.js';
import { closingPr, closingRef, parseGhKey } from '../../../shared/kanban/issuecard.js';
import type { KanbanPromptId } from '../../../shared/kanban/prompts.js';
import { ticketsOf } from '../../../shared/kanban/tickets.js';
import type { KanbanTask } from '../../../shared/kanban/types.js';
import type { KanbanContext } from '../registry.js';
import { jiraReadAdvertised } from '../integrations/issues/agent-read-scope.js';

/** The layered, filled-in kanban prompt (Compose.text). */
export type PromptText = (id: KanbanPromptId, project: string, vars?: Record<string, string | number>) => string;

/** A `Ticket:` line per linked issue, then (once) the line that says how to read them when the office can read a Jira one. */
export function ticketText(ctx: KanbanContext, text: PromptText, task: KanbanTask): string {
  const all = ticketsOf(task);
  const lines = all.map((t) => text('kanban.ticket', task.project, { ticket: t.key, url: t.url ? ` (${t.url})` : '' }));
  const connections = ctx.secrets?.jiraConnections() ?? [];
  const sources = ctx.settings.project(task.project).issueSources;
  if (all.some((t) => jiraReadAdvertised(sources, connections, t.key, t.url))) lines.push(text('kanban.ticket.read', task.project, {}));
  return lines.join('\n');
}

/**
 * The {{closes}} of the pull-request prompt: for each GitHub issue, which of these repositories' pull requests closes it
 * and the line it is to carry; for each Azure Boards item the repositories it is linked from. Empty for any other ticket.
 */
export function closesText(text: PromptText, project: string, tickets: readonly (string | undefined)[], repos: (string | undefined)[], primary: string | undefined): string {
  const one = (ticket: string | undefined): string => {
    // Only the repositories on Azure DevOps in the work item's own organization: AB#n names that organization's own item n.
    const ab = parseAbKey(ticket);
    if (ab) {
      const same = repos.map((r) => repoRefOf(r)).filter((r) => r?.host === 'azure' && r.owner.toLowerCase() === ab.org.toLowerCase());
      return same.length ? text('kanban.pr.workitem', project, { id: ab.id, url: workItemUrl(ab), repos: [...new Set(same.map((r) => `${r!.project}/${r!.name}`))].join(', ') }) : '';
    }
    const gh = parseGhKey(ticket);
    if (!gh) return '';
    const repo = closingPr(ticket, repos.map((repo) => ({ repo })), primary)?.repo;
    return text('kanban.pr.closes', project, { ref: `${gh.repo}#${gh.number}`, repo: repo ?? gh.repo, line: closingRef(ticket, repo) ?? '' });
  };
  return tickets.map(one).filter(Boolean).join('\n');
}
