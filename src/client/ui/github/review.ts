import { GH_COMMENT_MAX, type GhPull, type GhPullDetail, type GhReviewEvent } from '../../../shared/protocol';
import type { Net } from '../../net';
import { h, toast } from '../dom';
import { icon, type IconName } from '../icons';
import { btn, formField, segmented } from '../kit';
import { modalShell, openShell } from '../shell';
import { ghLabel, ghRepoField } from './ghrepo';
import { reviewWaiters } from './api';
import { ownPull } from './review-model';

// ---- Submit review dialog -----------------------------------------------------------------------

/** Per review event: the choice's and the button's words, the button's icon and what it does on GitHub. */
const EVENTS: Record<GhReviewEvent, { label: string; icon: IconName; title: string }> = {
  APPROVE: { label: 'Approve', icon: 'check', title: 'Submit an approving review on GitHub, with the comment if you wrote one' },
  REQUEST_CHANGES: { label: 'Request changes', icon: 'file-diff', title: 'Submit a review on GitHub that asks for changes before this is merged' },
  COMMENT: { label: 'Comment', icon: 'message-square', title: 'Submit a review on GitHub that only comments, without approving' },
};
const OWN = 'GitHub doesn’t let you approve or request changes on your own pull request';

const UNREAD = 'The diff on screen isn’t known to be of this pull request’s latest commit: it is still being read, or the pull request changed meanwhile';

/**
 * Submits a GitHub review on a PR: approve it, request changes or only comment, with a text. `head` is
 * the commit the window shows (reviewedHead), which the review is pinned to; without one it can only comment.
 * ✕ and Esc leave the pull request altogether (`leave` closes its window and, in the office, what it was
 * opened from, so one closing puts you back in mouse-look); Cancel goes back to it, and a review that went through shows it again, reloaded.
 */
export function openSubmitReview(it: GhPull, detail: GhPullDetail, head: string, net: Net, onDone: () => void, leave: () => void) {
  const label = ghLabel(it.number, it.repo);
  const own = ownPull(it, detail);
  let event: GhReviewEvent = own || !head ? 'COMMENT' : 'APPROVE';
  /** How long an answer is waited for: the office gives gh 30 s. */
  const WAIT_MS = 45_000;
  let busy = false;
  let timer = 0;
  /** The review on its way, by its request's id. */
  let sent = '';
  /** Set by ✕ and Esc: the pull request's window goes too. */
  let leaving = false;

  const goText = h('span');
  const go = h('button.btn.lg', { type: 'button' }) as HTMLButtonElement;
  const text = h('textarea.inp', { rows: 5, maxlength: GH_COMMENT_MAX, placeholder: 'Leave a comment', 'aria-label': 'Review comment', autofocus: true }) as HTMLTextAreaElement;
  const field = formField('Comment', text, { optional: true });
  const missing = () => event !== 'APPROVE' && !text.value.trim();
  const sync = () => {
    const e = EVENTS[event];
    goText.textContent = e.label;
    go.replaceChildren(icon(e.icon), goText);
    go.classList.toggle('danger', event === 'REQUEST_CHANGES');
    go.classList.toggle('primary', event !== 'REQUEST_CHANGES');
    go.disabled = busy || missing();
    go.title = missing() ? 'Write the comment first' : e.title;
    field.querySelector('.field-opt')?.classList.toggle('hidden', event !== 'APPROVE');
  };
  const events = segmented<GhReviewEvent>((Object.keys(EVENTS) as GhReviewEvent[]).map((e) => [e, EVENTS[e].label] as const), event, (e) => ((event = e), sync()), 'Review');
  // Your own pull request takes a comment only: the other two stay in view, switched off.
  // A verdict (approving, requesting changes) is about the commit that was read, so there is none while that isn't known:
  // unpinned, GitHub would put it on a newer commit nobody looked at.
  for (const [e, b] of events.buttons)
    if ((own || !head) && e !== 'COMMENT') {
      b.disabled = true;
      b.title = own ? OWN : UNREAD;
    }
  const result = h('div.gh-merge-result.hidden');
  const cancel = btn('Cancel', { kind: 'quiet' });

  const shell = modalShell({
    cls: 'gh-merge',
    icon: 'circle-check',
    title: 'Submit review',
    id: label,
    label: `Submit review on pull request ${label}`,
    body: h(
      'div.gh-merge-body',
      {},
      h('p.gh-merge-title', {}, it.title, h('small', {}, `${it.headRefName} into ${it.baseRefName}`)),
      own ? h('p.gh-note', {}, icon('info', { size: 16 }), h('span', {}, `${OWN}. Sign in to your own GitHub under Your sign-ins to review the office’s pull requests.`)) : null,
      !own && !head ? h('p.gh-note', {}, icon('info', { size: 16 }), h('span', {}, `${UNREAD}. Refresh the window and look again before you approve it or request changes.`)) : null,
      formField('Review', events.el),
      field,
      result,
    ),
    footerLeft: detail.viewer ? [h('span.gh-compose-who', {}, `Posts to GitHub as @${detail.viewer}`)] : [],
    footerRight: [cancel, go],
  });
  sync();

  const settle = () => {
    reviewWaiters.delete(sent);
    clearTimeout(timer);
    busy = false;
  };
  const fail = (why: string) => {
    result.className = 'gh-merge-result error';
    result.replaceChildren(why);
    sync();
  };
  // Before openShell hears the ✕ itself.
  shell.close.addEventListener('click', () => (leaving = true));
  const modal = openShell(shell, {
    onClose: (byEsc) => {
      clearTimeout(timer);
      // A review still on its way goes on: its answer is heard here rather than by a dialog opened after this one,
      // and so is its silence (the office drops messages while it's disconnected).
      if (busy) {
        const gone = leaving || byEsc;
        const id = sent;
        const quiet = window.setTimeout(() => {
          reviewWaiters.delete(id);
          toast(`No answer from the office about the review of PR ${label}: look at the pull request before submitting it again`, 'warn');
        }, WAIT_MS);
        reviewWaiters.set(id, (msg) => {
          reviewWaiters.delete(id);
          clearTimeout(quiet);
          if (msg.error) return void toast(`The review of PR ${label} didn’t go through: ${msg.error}`, 'error');
          if (!gone) onDone();
        });
      }
      if (leaving || byEsc) leave();
    },
  });
  cancel.addEventListener('click', () => modal.close());
  text.addEventListener('input', sync);
  go.addEventListener('click', () => {
    if (busy || missing()) return;
    busy = true;
    sync();
    result.className = 'gh-merge-result';
    result.replaceChildren(h('span.spinner'), 'Submitting the review…');
    // Not crypto.randomUUID: an office reached over plain http on the network has none.
    const id = (sent = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
    reviewWaiters.set(id, (msg) => {
      settle();
      if (msg.error) return fail(msg.error);
      modal.close();
      onDone();
    });
    // Pinned to the commit the window shows, in the repo it's in.
    net.send({ t: 'gh.review', number: it.number, id, event, body: text.value.trim() || undefined, commit: head || undefined, ...ghRepoField(it.repo) });
    // The office drops messages while it's disconnected, and then no answer comes.
    timer = window.setTimeout(() => {
      settle();
      fail('No answer from the office. Reload the conversation to see whether the review went through before submitting it again.');
    }, WAIT_MS);
  });
}
