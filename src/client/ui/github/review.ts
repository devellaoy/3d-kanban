import { GH_COMMENT_MAX, type GhPull, type GhPullDetail, type GhReviewEvent } from '../../../shared/protocol';
import type { Net } from '../../net';
import { h } from '../dom';
import { icon, type IconName } from '../icons';
import { btn, formField, segmented } from '../kit';
import { modalShell, openShell } from '../shell';
import { ghKey, ghLabel, ghRepoField } from './ghrepo';
import { reviewWaiters } from './api';

// ---- Submit review dialog -----------------------------------------------------------------------

/** Per review event: the choice's and the button's words, the button's icon and what it does on GitHub. */
const EVENTS: Record<GhReviewEvent, { label: string; icon: IconName; title: string }> = {
  APPROVE: { label: 'Approve', icon: 'check', title: 'Submit an approving review on GitHub, with the comment if you wrote one' },
  REQUEST_CHANGES: { label: 'Request changes', icon: 'file-diff', title: 'Submit a review on GitHub that asks for changes before this is merged' },
  COMMENT: { label: 'Comment', icon: 'message-square', title: 'Submit a review on GitHub that only comments, without approving' },
};
const OWN = 'GitHub doesn’t let you approve or request changes on your own pull request';

/** Whether the account the write goes out as wrote the pull request; an unknown account is taken as someone else. */
export const ownPull = (it: GhPull, detail: GhPullDetail) => !!detail.viewer && detail.viewer.toLowerCase() === it.author.toLowerCase();

/** Submits a GitHub review on a PR: approve it, request changes or only comment, with a text. */
export function openSubmitReview(it: GhPull, detail: GhPullDetail, net: Net, onDone: () => void) {
  const key = ghKey('pull', it.number, it.repo);
  const label = ghLabel(it.number, it.repo);
  const own = ownPull(it, detail);
  let event: GhReviewEvent = own ? 'COMMENT' : 'APPROVE';
  let busy = false;
  let timer = 0;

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
  if (own)
    for (const [e, b] of events.buttons)
      if (e !== 'COMMENT') {
        b.disabled = true;
        b.title = OWN;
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
      formField('Review', events.el),
      field,
      result,
    ),
    footerLeft: detail.viewer ? [h('span.gh-compose-who', {}, `Posts to GitHub as @${detail.viewer}`)] : [],
    footerRight: [cancel, go],
  });
  sync();

  const settle = () => {
    reviewWaiters.delete(key);
    clearTimeout(timer);
    busy = false;
  };
  const fail = (why: string) => {
    result.className = 'gh-merge-result error';
    result.replaceChildren(why);
    sync();
  };
  const modal = openShell(shell, { onClose: settle });
  cancel.addEventListener('click', () => modal.close());
  text.addEventListener('input', sync);
  go.addEventListener('click', () => {
    if (busy || missing()) return;
    busy = true;
    sync();
    result.className = 'gh-merge-result';
    result.replaceChildren(h('span.spinner'), 'Submitting the review…');
    reviewWaiters.set(key, (msg) => {
      settle();
      if (msg.error) return fail(msg.error);
      modal.close();
      onDone();
    });
    // Pinned to the head commit that was read, in the repo it's in.
    net.send({ t: 'gh.review', number: it.number, event, body: text.value.trim() || undefined, commit: detail.headRefOid, ...ghRepoField(it.repo) });
    // The office drops messages while it's disconnected, and then no answer comes.
    timer = window.setTimeout(() => {
      settle();
      fail('No answer from the office. Reload the conversation to see whether the review went through before submitting it again.');
    }, 45_000);
  });
}
