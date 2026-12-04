// "Compare to" in the task's Changes view (changesview.ts): the branch the repository on screen is
// measured against. Default is the repository's own base (what the office answers when asked for
// none); any other branch of the repository (GET /api/kanban/tasks/<id>/branches?repo=) makes the
// view read its HTTP answers against that one. The choice is this browser's, per task and repository
// (and per office visited), not the task's: it's how you look at it.

import type { KanbanBranchList } from '../../shared/kanban/types.js';
import { apiUrl, visiting } from '../multiplayer/visit';
import { h } from '../ui/dom';
import { pref, savePref } from '../ui/github/prefs';
import { getJson } from './api';
import { LatestReads, baseChoice, baseKey, withBaseChoice } from './changesmodel';
import { select } from './ui';

const KEY = 'agent-office.changes-base';
const TITLE = 'The branch this repository’s changes are compared against';

/** The branch picked in this browser for a task's repository ('' for none). */
export function storedBase(taskId: number, repo: string): string {
  return baseChoice(pref<unknown>(KEY, null), baseKey(visiting(), taskId, repo));
}

/** Remembers the pick ('' forgets it: back to the default). */
export function saveBase(taskId: number, repo: string, branch: string) {
  savePref(KEY, withBaseChoice(pref<unknown>(KEY, null), baseKey(visiting(), taskId, repo), branch));
}

export interface BasePickerState {
  /** The repository on screen; none (or one with nothing to compare) hides the picker. */
  repo?: string;
  /** What the default measures against (origin/main), when known. */
  defaultLabel?: string;
  /** The task's own branch there: not offered. */
  own?: string;
  /** The branch picked ('' for the default). */
  value: string;
}

/** The picker: one element for the view's life, so a redraw of the bar never closes its open list. */
export class BasePicker {
  private sel = select<string>([['', 'Default']], '', { 'aria-label': 'Compare to', title: TITLE });
  readonly el = h('label.kb-cv-base.hidden', {}, h('span', {}, 'Compare to'), this.sel);
  /** Each repository's branches, read once (and again after forget()); 'loading' while on their way. */
  private lists = new Map<string, KanbanBranchList | 'loading' | 'failed'>();
  private state: BasePickerState = { value: '' };
  /** The options last drawn: the same ones aren't drawn again. */
  private drawn = '';
  /** The latest read of each repository's branches: an older one's answer, or one forgotten since, is dropped. */
  private reads = new LatestReads();
  private gone = false;

  constructor(
    private taskId: number,
    onPick: (branch: string) => void,
  ) {
    this.sel.addEventListener('change', () => onPick(this.sel.value));
  }

  /** Shows the picker for `s` (called at every draw of the bar). */
  update(s: BasePickerState) {
    this.state = s;
    this.el.classList.toggle('hidden', !s.repo);
    if (!s.repo) return;
    if (!this.lists.has(s.repo)) void this.load(s.repo);
    const list = this.lists.get(s.repo);
    const branches = typeof list === 'object' ? list.branches.filter((b) => b !== s.own) : [];
    const options: [string, string][] = [['', s.defaultLabel ? `Default (${s.defaultLabel})` : 'Default']];
    // A branch picked before that the list no longer has (deleted, or past the list's cut) stays on show.
    if (s.value && !branches.includes(s.value)) options.push([s.value, s.value]);
    for (const b of branches) options.push([b, b]);
    const key = JSON.stringify(options);
    if (key !== this.drawn) {
      this.drawn = key;
      this.sel.replaceChildren(...options.map(([value, label]) => h('option', { value }, label)));
    }
    if (this.sel.value !== s.value) this.sel.value = s.value;
    this.sel.title = typeof list === 'object' && list.truncated ? `${TITLE}. Only the ${list.branches.length} branches committed to most recently are listed.` : list === 'failed' ? `${TITLE}. The branches couldn’t be read: Refresh tries again.` : TITLE;
  }

  /** Reads the branches again (the view's Refresh). */
  forget() {
    this.lists.clear();
    // A read still on its way is of the old state: its answer must not come back as the fresh list.
    this.reads.clear();
  }

  destroy() {
    this.gone = true;
  }

  private async load(repo: string) {
    const token = this.reads.start(repo);
    this.lists.set(repo, 'loading');
    let got: KanbanBranchList | 'failed';
    try {
      got = await getJson<KanbanBranchList>(apiUrl(`/api/kanban/tasks/${this.taskId}/branches?repo=${encodeURIComponent(repo)}`));
    } catch {
      got = 'failed';
    }
    // Forgotten or read again meanwhile (a refresh): only the read started last has a say, whichever answers first.
    if (!this.reads.take(repo, token) || this.gone) return;
    this.lists.set(repo, got);
    if (this.state.repo === repo) this.update(this.state);
  }
}
