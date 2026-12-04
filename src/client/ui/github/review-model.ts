import type { GhPull, GhPullDetail } from '../../../shared/protocol';

// What the Submit review dialog (review.ts) decides without the page: whose pull request it is, and
// which commit a review may be pinned to.

/** Whether the account the write goes out as wrote the pull request; an unknown account is taken as someone else. */
export const ownPull = (it: Pick<GhPull, 'author'>, detail: Pick<GhPullDetail, 'viewer'>) => !!detail.viewer && detail.viewer.toLowerCase() === it.author.toLowerCase();

/**
 * The commit a review is pinned to: the head the conversation was read at, when the diff on screen is
 * that commit's too. The two are read separately, so a push between them leaves the window showing one
 * commit's diff under another's head, and then there is none ('' until it is read again).
 */
export function reviewedHead(detailHead: string | undefined, diffHead: string | undefined): string {
  return detailHead && detailHead === diffHead ? detailHead : '';
}
