// Parts of the task's Changes view (changesview.ts) that draw from what they are given: the commit
// list of Per commit, and the footer in its two kinds: upstream's live one (what's uncommitted and
// ahead, commit, discard, open a PR) and the read-only one of the office's HTTP answers.

import type { ChangesState } from '../../shared/protocol';
import type { KanbanCommitList, KanbanRepoChanges, KanbanRepoChangesInfo } from '../../shared/kanban/types.js';
import { h, timeAgo } from '../ui/dom';
import { icon, withIcon } from '../ui/icons';
import { btn } from '../ui/kit';
import { openPrompt } from '../ui/prompt';
import { plusMinus } from '../ui/changes';
import { prHostName } from './changesmodel';
import { fmtTime } from './labels';

const SOURCE_NAME: Record<KanbanRepoChangesInfo['source'], string> = { worktree: 'from the task’s worktree', checkout: 'from the project’s checkout' };

const spans = (bits: (string | HTMLElement)[]) => bits.filter(Boolean).map((b) => (typeof b === 'string' ? h('span', {}, b) : b));

/** The commit list last drawn, and the commit picked then: unchanged, it isn't drawn again. */
export type CommitsDrawn = { list: unknown; picked?: string } | null;

/** Draws the commits (Per commit) over the files, or hides their box; what it drew, for the next call. */
export function paintCommitList(o: { box: HTMLElement; head: HTMLElement; ol: HTMLElement; list: KanbanCommitList | string | undefined; picked: string | undefined; drawn: CommitsDrawn; onPick: (hash: string) => void }): CommitsDrawn {
  const { list, picked } = o;
  const show = typeof list === 'object' && !list.error && list.commits.length > 0;
  o.box.classList.toggle('hidden', !show);
  if (!show) {
    o.ol.replaceChildren();
    return null;
  }
  if (o.drawn?.list === list && o.drawn.picked === picked) return o.drawn;
  o.head.textContent = `${list.commits.length} commit${list.commits.length > 1 ? 's' : ''}`;
  o.ol.replaceChildren(
    ...list.commits.map((c) => {
      const at = Date.parse(c.date);
      return h(
        'li',
        { class: c.hash === picked ? 'on' : '', role: 'option', 'aria-selected': String(c.hash === picked), tabindex: -1, title: c.subject, onclick: () => {
            if (c.hash !== picked) o.onPick(c.hash);
          } },
        h('code', {}, c.hash.slice(0, 7)),
        h('span.subj', {}, c.subject),
        h('small', { title: fmtTime(at) }, `${c.author} · ${timeAgo(at)}`),
      );
    }),
  );
  o.ol.querySelector('li.on')?.scrollIntoView({ block: 'nearest' });
  return { list, picked };
}

/** The read-only footer: the files and commits of the answers at hand, the branch and what it's measured against, where it was read. */
export function httpFooter(summary: HTMLElement, info: KanbanRepoChangesInfo, whole: KanbanRepoChanges | string | undefined, commits: KanbanCommitList | string | undefined) {
  const bits: (string | HTMLElement)[] = [];
  if (typeof whole === 'object' && !whole.error) {
    const n = whole.files.length;
    bits.push(`${n} file${n === 1 ? '' : 's'}`);
    if (n) bits.push(plusMinus(whole.files.reduce((a, f) => a + f.additions, 0), whole.files.reduce((a, f) => a + f.deletions, 0)));
  }
  if (typeof commits === 'object' && !commits.error) bits.push(`${commits.commits.length} commit${commits.commits.length === 1 ? '' : 's'}`);
  if (info.branch) bits.push(info.base ? `${info.branch} vs ${info.base}` : info.branch);
  bits.push(SOURCE_NAME[info.source]);
  if (info.headCommit) bits.push(h('code', { title: info.headCommit }, info.headCommit.slice(0, 7)));
  summary.append(...spans(bits));
}

type LiveSend = (msg: { t: 'changes.pr'; title: string; body: string }) => void;

/** Upstream's footer, as its window has it: what's uncommitted and ahead, commit, discard, open a PR. */
export function liveFooter(o: { state: ChangesState | null; uncommitted: number; summary: HTMLElement; discardBtn: HTMLButtonElement; commitBtn: HTMLButtonElement; prSlot: HTMLElement; send: LiveSend }) {
  const { state: s, uncommitted } = o;
  const busy = !!s?.busy;
  if (busy) o.summary.append(h('span.spinner'), h('span', {}, s!.busy!));
  else if (s && !s.error) {
    const bits: (string | HTMLElement)[] = [];
    if (s.files.length) bits.push(plusMinus(s.files.reduce((n, f) => n + f.additions, 0), s.files.reduce((n, f) => n + f.deletions, 0)));
    bits.push(uncommitted ? `${uncommitted} uncommitted` : s.files.length ? 'all committed' : '');
    if (s.ahead) bits.push(`${s.ahead} commit${s.ahead > 1 ? 's' : ''} ahead of ${s.base}`);
    if (!s.dir) bits.push(h('span', { title: "This worker works in the project folder itself, so this is everything uncommitted there — everyone's edits, not just its own." }, ...withIcon('folder', 'shared project folder')));
    else bits.push(h('span', { title: `Its own worktree at ${s.dir}` }, ...withIcon('folder', s.dir)));
    o.summary.append(...spans(bits));
  }
  o.discardBtn.disabled = busy || !uncommitted;
  o.commitBtn.disabled = busy || !uncommitted;
  o.commitBtn.replaceChildren(...withIcon('check', uncommitted ? `Commit ${uncommitted} file${uncommitted > 1 ? 's' : ''}…` : 'Commit…'));
  if (!s) return;
  if (s.pr) o.prSlot.append(h('a.btn.primary.lg', { href: s.pr.url, target: '_blank', rel: 'noopener', title: `Open on ${prHostName(s.pr.url)}` }, ...withIcon('git-pull-request', `PR #${s.pr.number}`), icon('external-link', { size: 14 })));
  else if (s.prBase) {
    const why = busy ? '' : uncommitted ? 'Commit first' : !s.ahead ? `Nothing on ${s.branch} that ${s.prBase} lacks yet` : '';
    const pr = btn('Open PR…', { kind: 'primary', icon: 'git-pull-request', attrs: { title: why || `Push ${s.branch} and open a pull request against ${s.prBase}` } });
    pr.disabled = busy || !!why;
    pr.addEventListener('click', () =>
      openPrompt({
        title: 'Open a pull request',
        subtitle: `Pushes ${s.branch} to origin and opens a PR against ${s.prBase}. The first line is the title; the rest is the description.`,
        initial: s.subject ?? '',
        placeholder: 'Title',
        submitLabel: 'Open PR',
        onSubmit: (text) => {
          const [first, ...rest] = text.split('\n');
          o.send({ t: 'changes.pr', title: first.trim(), body: rest.join('\n').trim() });
        },
      }),
    );
    o.prSlot.append(pr);
  }
}
