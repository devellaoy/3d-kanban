// Submitting a review of a pull request from the PR window (approve, request changes, comment).
import type { GhReviewEvent } from '../shared/protocol.js';
import { repoApi } from './ghrepo.js';
import type { GhRun } from './github-history.js';

const OWN = "GitHub doesn't let you %s your own pull request: sign in to your own GitHub (Your sign-ins) or leave a comment review";

/** What GitHub itself said: `gh api` prints its answer on stdout and only the headline ("Unprocessable Entity (HTTP 422)") on stderr. */
function reasons(stdout: unknown): string {
  try {
    const answer = JSON.parse(String(stdout ?? ''));
    return (Array.isArray(answer?.errors) ? answer.errors : []).map((e: unknown) => (typeof e === 'string' ? e : String((e as { message?: unknown })?.message ?? ''))).join(' ');
  } catch {
    return '';
  }
}

/**
 * GitHub's refusals as sentences, read from its own reasons only (never from gh's message, which can
 * hold the command line and so the review's text); any other failure as gh put it, with the reasons.
 */
export function reviewError(message: string, stdout?: unknown): string {
  const why = reasons(stdout);
  if (/can ?not approve your own pull request/i.test(why)) return OWN.replace('%s', 'approve');
  if (/can ?not request changes on your own pull request/i.test(why)) return OWN.replace('%s', 'request changes on');
  if (/pending review/i.test(why)) return 'You have a pending review on this pull request: finish or discard it on GitHub first';
  if (/commit_id|not part of the pull request/i.test(why)) return 'The pull request has new commits: refresh and look again';
  return why && !message.includes(why) ? `${message}: ${why}` : message;
}

/**
 * Posts the review. The body goes with -f (a raw string): -F would read `@file` from this machine's disk.
 * `commit` pins the review to the head the reviewer looked at. Returns an error text.
 */
export async function submitReview(run: GhRun, target: string | undefined, n: number, event: GhReviewEvent, body: string, commit: string | undefined, dir: string, env?: Record<string, string>): Promise<string | undefined> {
  const args = ['api', '--method', 'POST', repoApi(target, `pulls/${n}/reviews`), '-f', `event=${event}`];
  if (body.trim()) args.push('-f', `body=${body}`);
  if (commit) args.push('-f', `commit_id=${commit}`);
  try {
    // The default 30 s: the dialog gives up waiting at 45 s, so the office always answers first.
    await run(args, dir, undefined, env);
  } catch (err) {
    return reviewError((err as Error).message, (err as { stdout?: unknown }).stdout);
  }
  return undefined;
}

/**
 * A PR's diff with the head commit it is the diff of. `gh pr diff` doesn't say which commit it read, so the
 * head is asked for before and after: the same answer twice is the diff's commit, and a head that moved
 * in between leaves it out (the window then takes no approval until it is read again).
 */
export async function diffAtHead(board: { pullDiff(n: number): Promise<string>; pullHead(n: number): Promise<string | undefined> }, n: number): Promise<{ diff: string; head?: string }> {
  const before = await board.pullHead(n).catch(() => undefined);
  const diff = await board.pullDiff(n);
  const after = before ? await board.pullHead(n).catch(() => undefined) : undefined;
  return before && before === after ? { diff, head: before } : { diff };
}
