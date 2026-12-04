// The floor's GitHub boards: issues, pull requests, and what the office does to them.

import type { IssueSourceKind } from '../kanban/types.js';
import type { HostKind } from '../hosting/remote.js';

/** A GitHub label; `color` is a CSS color ("#d73a4a"). */
export interface GhLabel {
  name: string;
  color: string;
  /** What it's for, in the repo's list of labels (the label picker's /api/gh/labels). */
  description?: string;
}

export interface GhIssue {
  number: number;
  title: string;
  state: string;
  url: string;
  author: string;
  labels: GhLabel[];
  assignees: string[];
  createdAt: string;
  updatedAt: string;
  body: string;
  comments: number;
  /** owner/name of the repository it's in, on a project with several (see Floor.pullsState). */
  repo?: string;
  /** The ticket key, for a card from the project's issue sources (number is 0 for one that isn't a GitHub issue). */
  key?: string;
  /** The issue source it came from. */
  source?: IssueSourceKind;
  /** The id of the issue source it came through: its actions go through that source's Jira connection. */
  sourceId?: string;
  /** The source's own status (Jira's "In Progress", a project's column). */
  status?: string;
  /** The kanban task already made from it. */
  taskId?: number;
}

export interface GhPull {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  url: string;
  author: string;
  labels: GhLabel[];
  reviewDecision: string;
  headRefName: string;
  /** The commit its branch is at on GitHub (for a merged PR, the last one merged). */
  headRefOid?: string;
  /** Its head is in another repository (a fork's): somebody else's branch, not the project's own. */
  isCrossRepository?: boolean;
  baseRefName: string;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  checks: 'pass' | 'fail' | 'pending' | 'none';
  body: string;
  /** Issues it closes ("closes #12" in its description), as GitHub links them. */
  closes: number[];
  /** Who the office's "Opened from Agent Office by" line names, read before the body is cut (see shared/officepr.ts). */
  openedBy?: string;
  /** Logins whose review is requested (teams left out), for the PR board's 👀 filter. */
  reviewRequests?: string[];
  /** owner/name of the repository it's in, on a project with several (see Floor.pullsState). */
  repo?: string;
}

export interface GhState<T> {
  items: T[];
  error?: string;
  fetchedAt: number;
  loading: boolean;
  /** The PR board's repositories (owner/name) on a project with several, PRs or not (see Floor.pullsState). */
  repos?: string[];
  /** The project isn't a git repository: nothing on GitHub to show or refresh (`error` says so). */
  notGit?: true;
  /** Where the repository is when it isn't on GitHub (Azure DevOps, Bitbucket): the boards name it, and hide what only GitHub has. */
  host?: HostKind;
  /** Something to know that isn't an error (a host whose issues come from the issue sources). */
  note?: string;
  /** Who the office's own gh is signed in as (the PR board's "mine" on the shared password); missing when unknown. */
  viewer?: string;
}

export type GhMergeMethod = 'squash' | 'merge' | 'rebase';

/** Why an issue was closed, as GitHub records it. */
export type GhCloseReason = 'completed' | 'not planned';

/** How the repository lets pull requests be merged. */
export interface GhRepoInfo {
  nameWithOwner: string;
  methods: GhMergeMethod[];
}

/** A comment on an issue or on a PR's conversation, or a submitted review. */
export interface GhComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url?: string;
  /** Reviews only: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED. */
  state?: string;
}

/** A comment on a line of a PR's diff. */
export interface GhReviewComment {
  id: number;
  /** The first comment of the thread this one answers. */
  replyTo?: number;
  author: string;
  body: string;
  createdAt: string;
  url: string;
  path: string;
  /** The line it's on now, or null when the code under it changed since (outdated). */
  line: number | null;
  /** LEFT is the old file's line numbers, RIGHT the new file's. */
  side: 'LEFT' | 'RIGHT';
}

/**
 * One step of a pull request's history, in the order GitHub lists them. `at` is when it happened
 * (a commit's committed date), used only to place what the list doesn't name.
 */
export type GhTimelineEvent =
  /** Where a conversation comment or a review stands in the order: `id` is its GhComment.id. */
  | { kind: 'ref'; at: string; id: string }
  | { kind: 'commit'; at: string; oid: string; headline: string; author: string; url: string }
  | { kind: 'force-push'; at: string; actor: string; before?: string; after?: string }
  | { kind: 'state'; at: string; actor: string; what: 'merged' | 'closed' | 'reopened' | 'ready' | 'draft' }
  | { kind: 'review-request'; at: string; actor: string; reviewer: string; removed?: boolean }
  | { kind: 'label'; at: string; actor: string; label: string; removed?: boolean }
  | { kind: 'assign'; at: string; actor: string; assignee: string; removed?: boolean }
  | { kind: 'rename'; at: string; actor: string; from: string; to: string }
  | { kind: 'base'; at: string; actor: string; from: string; to: string }
  | { kind: 'branch'; at: string; actor: string; what: 'deleted' | 'restored'; name?: string };

/** A thread of line comments as GitHub groups it, and whether it is resolved. */
export interface GhThread {
  /** GraphQL node id: what gh.resolve takes. */
  id: string;
  /** GhReviewComment.id of the thread's first comment. */
  rootId: number;
  resolved: boolean;
  /** Who resolved it. */
  resolvedBy?: string;
  /** The review the thread came with: that review's GhComment.id. */
  review?: string;
  /** When the thread's first comment was published (a review's comments are drafted before that). */
  at?: string;
}

export interface GhCheck {
  name: string;
  state: 'pass' | 'fail' | 'pending' | 'skip';
  url?: string;
}

/** Everything the PR window shows beyond the board card: GET /api/gh/pull?number=N */
export interface GhPullDetail {
  number: number;
  body: string;
  state: string;
  isDraft: boolean;
  reviewDecision: string;
  headRefName: string;
  baseRefName: string;
  /** MERGEABLE, CONFLICTING or UNKNOWN (GitHub still working it out). */
  mergeable: string;
  /** CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE, DRAFT, HAS_HOOKS or UNKNOWN. */
  mergeStateStatus: string;
  commits: number;
  comments: GhComment[];
  reviews: GhComment[];
  reviewComments: GhReviewComment[];
  checks: GhCheck[];
  repo: GhRepoInfo;
  /** Who gh is signed in as on the server, and so who comments from the office appear from ('' if unknown). */
  viewer: string;
  /** GitHub only: the head commit as it was read just now (the board card's may be a poll old); a review is pinned to it. */
  headRefOid?: string;
  /** GitHub only: what happened to the PR, its comments and reviews included as `ref`s, in GitHub's order. */
  events?: GhTimelineEvent[];
  /** GitHub only: the line-comment threads and whether each is resolved. */
  threads?: GhThread[];
  /** Why `events` and `threads` are missing, when GitHub didn't give them; the rest of the answer stands. */
  historyError?: string;
  /** The PR has more events or threads than were read. */
  historyCut?: boolean;
}

/** GET /api/gh/issue?number=N */
export interface GhIssueDetail {
  number: number;
  /** OPEN or CLOSED. */
  state: string;
  body: string;
  comments: GhComment[];
  /** See GhPullDetail.viewer. */
  viewer: string;
}

/** GitHub turns away comments longer than this. */
export const GH_COMMENT_MAX = 65536;
/** Longer than any label name: GitHub stops at 50 characters, and JS counts an emoji as two. */
export const GH_LABEL_MAX = 100;

/** What a review submitted from the PR window says (GitHub's review events). */
export type GhReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
export const GH_REVIEW_EVENTS: readonly GhReviewEvent[] = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'];

export type GitHubClientMsg =
  | { t: 'gh.refresh' }
  /** Merge a pull request; the answer comes back as gh.merged. */
  // `repo` (owner/name) for a PR or issue in another of the project's repositories.
  | { t: 'gh.merge'; number: number; repo?: string; method: GhMergeMethod; deleteBranch: boolean; auto?: boolean }
  /** Comment on an issue or a PR's conversation, as the server's gh account; answered with gh.commented. */
  | { t: 'gh.comment'; kind: 'issue' | 'pull'; number: number; repo?: string; body: string }
  /** Answer a thread of line comments on a PR (`to`: the id of its first comment); answered with gh.replied. */
  | { t: 'gh.reply'; number: number; repo?: string; to: number; body: string }
  /** Resolve a thread of line comments (GhThread.id), or reopen it; answered with gh.resolved. */
  | { t: 'gh.resolve'; number: number; repo?: string; thread: string; resolved: boolean }
  /** Close an issue, or a pull request without merging it; the answer comes back as gh.closed. */
  | { t: 'gh.close'; kind: 'issue' | 'pull'; number: number; repo?: string; comment?: string; reason?: GhCloseReason; deleteBranch?: boolean }
  /** Submit a review on a PR (approve it, request changes, or only comment), as whoever asks; answered with gh.reviewed. `commit` is the head commit that was looked at; `id` names this one request, and the answer echoes it. */
  | { t: 'gh.review'; number: number; repo?: string; id?: string; event: GhReviewEvent; body?: string; commit?: string }
  /** Put labels on an issue or PR and take others off, as the server's gh account; answered with gh.labeled. */
  | { t: 'gh.labels'; kind: 'issue' | 'pull'; number: number; repo?: string; add: string[]; remove: string[] };

export type GitHubServerMsg =
  | { t: 'gh.issues'; state: GhState<GhIssue> }
  | { t: 'gh.pulls'; state: GhState<GhPull> }
  /** Sent to whoever asked for the merge. */
  // `repo` echoes the request's, for a PR in another of the project's repositories.
  | { t: 'gh.merged'; number: number; repo?: string; error?: string }
  /** Sent to whoever commented: the comment as GitHub saved it, or why it wasn't. */
  | { t: 'gh.commented'; kind: 'issue' | 'pull'; number: number; repo?: string; comment?: GhComment; error?: string }
  /** Sent to whoever answered the thread: the reply as GitHub saved it, or why it wasn't. `to` echoes the request's. */
  | { t: 'gh.replied'; number: number; repo?: string; to: number; reply?: GhReviewComment; error?: string }
  /** Sent to whoever asked: how the thread stands now, or why it didn't change. `thread` echoes the request's. */
  | { t: 'gh.resolved'; number: number; repo?: string; thread: string; resolved?: boolean; error?: string }
  /** Sent to whoever asked to close it. */
  | { t: 'gh.closed'; kind: 'issue' | 'pull'; number: number; repo?: string; error?: string }
  /** Sent to whoever submitted the review. `id` echoes the request's: two reviews of one PR can be on their way at once. */
  | { t: 'gh.reviewed'; number: number; repo?: string; id?: string; error?: string }
  /** Sent to whoever changed them: the labels it has now, or why they didn't change. */
  | { t: 'gh.labeled'; kind: 'issue' | 'pull'; number: number; repo?: string; labels?: GhLabel[]; error?: string };
