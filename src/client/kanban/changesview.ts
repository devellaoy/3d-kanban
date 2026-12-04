// A kanban task's Changes view: upstream's Changes window (ui/changes.ts), its look and its keys,
// for every repository of the task and one commit at a time too. One view, in two frames: a window of
// its own (openTaskChanges in changeswindow.ts: C or 🌿 Changes at a task worker, which upstream's
// openChanges hands over to), and the task view's Changes tab (mountChangesView, on the kanban page and in a task window).
//
// Two sources behind it. While the task's worker is on this page's floor and the repository is in its
// workspace, All changes and Uncommitted are upstream's live data over the WebSocket (changes.watch,
// counted in changeswatch.ts), with its diffs, pictures, commit, discard and PR. Otherwise, and for
// Per commit always, the office reads the task's worktree or its branch over HTTP
// (GET /api/kanban/tasks/<id>/changes|commits|commit, integrations/changes): read-only, with ↻.
// When the worker goes, the view carries on from the HTTP side; when it comes, it goes live again.
// Compare to (changesbase.ts) picks the branch a repository is measured against: with one picked, the
// repository is the HTTP view against it (live or not), until Default is picked again.

import './changesview.css';
import { changedImageType, type ChangesState, type ServerMsg } from '../../shared/protocol';
import type { KanbanChangesList, KanbanCommitChanges, KanbanCommitList, KanbanRepoChanges, KanbanRepoChangesInfo, KanbanUncommitted } from '../../shared/kanban/types.js';
import type { Net } from '../net';
import { store } from '../state';
import { h } from '../ui/dom';
import { icon, iconButton } from '../ui/icons';
import { btn } from '../ui/kit';
import { tabStrip } from '../ui/tabs';
import { confirmDialog, openPrompt } from '../ui/prompt';
import { onChangesMessage, plusMinus, renderDiff, renderPreview } from '../ui/changes';
import { getJson } from './api';
import { BasePicker, saveBase, storedBase } from './changesbase';
import { httpFooter, liveFooter, paintCommitList, type CommitsDrawn } from './changesfoot';
import { LatestReads, baseQuery, branchLine, branchMoved, changesModes, httpNeeds, liveFits, liveFloor, liveRow, partsOf, prOfRepo, repoBlocked, repoOfFloor, sortRepos, stepRow, taskRow, uncommittedNow, type ChangeRow, type ChangesMode } from './changesmodel';
import { ChangesFileList } from './changeslist';
import { holdChangesWatch } from './changeswatch';
import { kstore } from './store';
import { apiUrl } from '../multiplayer/visit';

const MODE_NAMES: Record<ChangesMode, string> = { all: 'All changes', commits: 'Per commit', uncommitted: 'Uncommitted' };

/** What the left list and the diff show right now. */
type Listing =
  | { kind: 'loading' }
  | { kind: 'error'; text: string }
  | { kind: 'note'; text: string }
  | { kind: 'rows'; rows: ChangeRow[]; more: number; live: boolean; parts?: Map<string, string>; last?: string; truncated?: boolean; empty: string[] };

export interface ChangesViewOptions {
  net: Net;
  taskId: number;
  /** The task's worker: its live data while it's on this page's floor. */
  workerId?: string;
  /** The repository to open on (ProjectRepo.id; the primary one when not given). */
  repo?: string;
  /** Or upstream's floor id for it (openChanges' `repo`): none for the primary one. */
  floor?: string;
  /** The task's pull requests, for the repository tabs (else the kanban page's card, else the worker's own). */
  prs?: () => readonly { repoId: string; number: number }[] | undefined;
}

/** The view itself; the window around it is changeswindow.ts. */
export class ChangesView {
  /** The repository tabs and the modes are drawn again at every paint, each in its slot; the picker between them stays (its open list too). */
  private reposSlot = h('span.kb-cv-slot');
  private modesSlot = h('span.kb-cv-slot');
  private picker: BasePicker;
  readonly bar = h('nav.changes-tabs.kb-cv-bar', { 'aria-label': 'Repositories and what to show' });
  private commitsHead = h('h4', {}, 'Commits');
  private commitList = h('ol', { role: 'listbox', 'aria-label': 'Commits' });
  private commitsBox = h('div.kb-cv-commits.hidden', {}, this.commitsHead, this.commitList);
  private files = new ChangesFileList((p) => this.select(p));
  private diffHead = h('div.dh');
  private diffBody = h('div.diff-scroll');
  readonly body = h('div.changes-body', {}, h('aside.changes-files', {}, this.commitsBox, this.files.el), h('section.changes-diff', {}, this.diffHead, this.diffBody));
  private summary = h('span.grow');
  private discardBtn = btn('Discard all', { kind: 'quiet-danger', icon: 'trash-2', attrs: { title: 'Throw away every uncommitted change in this checkout' } });
  private commitBtn = btn('Commit…', { icon: 'check', attrs: { title: 'git add -A && git commit' } });
  private prSlot = h('span.pr-slot');

  private workerId: string | undefined;
  private askedRepo: string | undefined;
  private askedFloor: string | undefined;
  private changes: KanbanChangesList | null = null;
  private listError = '';
  private repoId = '';
  private mode: ChangesMode = 'all';
  private live: { workerId: string; floor: string | undefined; state: ChangesState | null; pending?: ChangesState; release: () => void } | null = null;
  private rechecking = false;
  private whole = new Map<string, KanbanRepoChanges | string>();
  private commits = new Map<string, KanbanCommitList | string>();
  /** Live: how many files the worktree has uncommitted against HEAD (git status only). */
  private counts = new Map<string, KanbanUncommitted | string>();
  /** A burst of live updates is one round of HTTP reads, a moment later. */
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private commitsDrawn: CommitsDrawn = null;
  private commit: { key: string; data: KanbanCommitChanges | string } | null = null;
  /** What was read over HTTP that the live checkout has moved past: kept on screen until it's read again. */
  private stale = new Set<string>();
  /** The latest HTTP read of each `whole:<repo>` / `commits:<repo>` / `count:<repo>`: an answer to an older one (or one forgotten since) is dropped. */
  private reads = new LatestReads();
  private picked = new Map<string, string>();
  /** Compare to: the branch picked per repository (none: its default base). With one, the repository is the HTTP view. */
  private bases = new Map<string, string>();
  /** Repositories whose live base is another branch than their default base (liveFits): the HTTP view, until Refresh looks again. */
  private unfit = new Set<string>();
  private selected: string | null = null;
  /** What the diff pane shows; a new one draws it again. */
  private diffKey = '';
  /** The live file signature the shown diff was fetched for, and the one asked for. */
  private shownSig: string | null = null;
  private requestedSig = '';
  private loading = false;
  /** Bumped by every HTTP answer, so a refreshed diff is drawn again. */
  private gen = 0;
  private seq = 0;
  private offs: (() => void)[] = [];
  private destroyed = false;

  constructor(
    private o: ChangesViewOptions,
    readonly foot: HTMLElement,
    /** Something the frame's header shows changed (the window's title and branch). */
    private onChange?: () => void,
  ) {
    this.workerId = o.workerId;
    this.askedRepo = o.repo;
    this.askedFloor = o.floor;
    this.picker = new BasePicker(o.taskId, (b) => this.setBase(b));
    this.bar.append(this.reposSlot, this.picker.el, this.modesSlot);
    foot.append(this.summary, this.discardBtn, this.commitBtn, this.prSlot);
    this.discardBtn.addEventListener('click', () => this.discardAll());
    this.commitBtn.addEventListener('click', () => this.commitAll());
  }

  start() {
    this.offs.push(
      onChangesMessage((msg) => this.onMsg(msg)),
      // The worker coming, going, or opening a PR.
      store.on('workers', () => {
        if (this.sync()) return;
        this.paintBar();
        this.onChange?.();
      }),
    );
    this.paint();
    void this.refresh();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.seq++;
    clearTimeout(this.debounce);
    this.picker.destroy();
    this.live?.release();
    this.live = null;
    for (const off of this.offs) off();
  }

  /** The task's worker changed (a new hire), or went (undefined). */
  setWorker(id: string | undefined) {
    if (id === this.workerId) return;
    this.workerId = id;
    this.sync();
    this.onChange?.();
  }

  /** Upstream's openChanges asked again for this worker: show that repository. */
  showRepo(repo?: string, floor?: string) {
    if (!this.changes) {
      this.askedRepo = repo;
      this.askedFloor = floor;
      return;
    }
    const id = repo ?? repoOfFloor(this.changes.project, floor);
    if (this.changes.repos.some((r) => r.id === id)) this.pickRepo(id);
  }

  worker() {
    return this.workerId ? store.workers.get(this.workerId) : undefined;
  }

  /** The branch line of the window's header. */
  branchText(): string {
    return branchLine(this.live, this.shownInfo());
  }

  // --- Data -------------------------------------------------------------------------------------

  private info(): KanbanRepoChangesInfo | undefined {
    return this.changes?.repos.find((r) => r.id === this.repoId);
  }

  /** The branch picked for the repository on screen ('' for its default base). */
  private chosen(): string {
    return this.bases.get(this.repoId) ?? '';
  }

  /** The repository on screen as the header and footer word it: with a branch picked, as the answer read against it has it. */
  private shownInfo(): KanbanRepoChangesInfo | undefined {
    const info = this.info();
    const base = this.chosen();
    if (!info || !base) return info;
    const [a, b] = [this.whole.get(this.repoId), this.commits.get(this.repoId)];
    const got = this.mode === 'commits' ? [b, a] : [a, b];
    return got.find((x): x is KanbanRepoChanges | KanbanCommitList => typeof x === 'object') ?? { ...info, base, error: undefined };
  }

  private base = (): string => apiUrl(`/api/kanban/tasks/${this.o.taskId}`);

  /** Reads the task's repositories again, and whatever is on screen (the first time, and with ↻). */
  private async refresh() {
    const seq = ++this.seq;
    this.whole.clear();
    this.commits.clear();
    this.counts.clear();
    this.reads.clear();
    this.stale.clear();
    this.unfit.clear();
    this.picker.forget();
    this.commit = null;
    this.gen++;
    try {
      const list = await getJson<KanbanChangesList>(`${this.base()}/changes`);
      if (seq !== this.seq) return;
      this.changes = { ...list, repos: sortRepos(list.repos) };
      this.bases = new Map(list.repos.map((r) => [r.id, storedBase(this.o.taskId, r.id)] as const).filter((e) => e[1]));
      this.listError = '';
      const asked = this.askedRepo ?? (this.askedFloor !== undefined || !this.repoId ? repoOfFloor(list.project, this.askedFloor) : undefined);
      this.askedRepo = this.askedFloor = undefined;
      const repos = this.changes.repos;
      if (asked && repos.some((r) => r.id === asked)) this.repoId = asked;
      else if (!repos.some((r) => r.id === this.repoId)) this.repoId = (repos.find((r) => !r.error) ?? repos[0])?.id ?? '';
    } catch (err) {
      if (seq !== this.seq) return;
      this.listError = (err as Error).message;
    }
    if (this.sync()) return;
    this.paint();
    void this.fetchShown();
  }

  /**
   * Follows the worker's checkout live when it can show the repository on screen, and stops when it
   * can't (another repository, the worker gone or on another floor) or shouldn't (a branch picked in
   * Compare to, or a live base that isn't the repository's own: both are the HTTP view). True when that
   * changed (and the view was drawn again).
   */
  private sync(): boolean {
    if (this.destroyed) return false;
    const project = this.changes?.project;
    const lf = project && this.repoId && !this.chosen() && !this.unfit.has(this.repoId) ? liveFloor(this.worker(), project, this.repoId) : null;
    const want = lf && this.workerId ? { workerId: this.workerId, floor: lf.floor } : null;
    const cur = this.live;
    if (cur && want && cur.workerId === want.workerId && cur.floor === want.floor) return false;
    if (!cur && !want) return false;
    cur?.release();
    this.live = want ? { ...want, state: null, release: holdChangesWatch(this.o.net, want.workerId, want.floor) } : null;
    // What was read over HTTP before (or before following it live) may be long out of date: read it again.
    this.forget(this.repoId);
    this.shownSig = null;
    this.loading = false;
    this.diffKey = '';
    this.paint();
    void this.fetchShown();
    return true;
  }

  /** Fetches what the repository and mode on screen need over HTTP, when it isn't there yet. */
  private async fetchShown() {
    const repo = this.repoId;
    const picked = this.chosen();
    if (this.destroyed || !repo || repoBlocked(this.info(), !!picked)) return;
    const q = baseQuery(repo, picked);
    const load = async <T>(name: 'whole' | 'commits' | 'count', map: Map<string, T | string>, url: string) => {
      const key = `${name}:${repo}`;
      // One on its way already: its answer comes, and a stale mark left meanwhile reads again after it.
      if (this.reads.pending(key)) return;
      if (map.has(repo) && !this.stale.delete(key)) return;
      const token = this.reads.start(key);
      let got: T | string;
      try {
        got = await getJson<T>(url);
      } catch (err) {
        got = (err as Error).message;
      }
      if (!this.reads.take(key, token) || this.destroyed) return;
      map.set(repo, got);
      this.gen++;
      if (repo === this.repoId) this.paint();
      if (this.stale.has(key)) this.later();
    };
    const needs = httpNeeds(this.mode, !!this.live);
    if (needs.count && this.sameCheckout()) void load('count', this.counts, `${this.base()}/uncommitted?${baseQuery(repo)}`);
    if (needs.commits) {
      await load('commits', this.commits, `${this.base()}/commits?${q}`);
      const list = this.commits.get(repo);
      if (repo !== this.repoId || typeof list !== 'object') return;
      // The newest commit, until another is picked (and again when the picked one is gone, say after a rebase).
      const had = this.picked.get(repo);
      if ((!had || !list.commits.some((c) => c.hash === had)) && list.commits.length) this.picked.set(repo, list.commits[0].hash);
      const hash = this.picked.get(repo);
      if (hash && this.commit?.key !== `${repo}:${hash}`) void this.pickCommit(hash);
    } else if (needs.whole) await load('whole', this.whole, `${this.base()}/changes?${q}`);
  }

  /** The HTTP reads a burst of live updates made stale, once it's over. */
  private later() {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.fetchShown(), 400);
  }

  /** Whether the office reads the checkout the live data comes from: the task's worktree (a worker in the shared project folder has none). */
  private sameCheckout(): boolean {
    return this.info()?.source === 'worktree' && !!this.live?.state?.dir;
  }

  /** Drops what was read over HTTP for a repository, and the commit picked from it. */
  private forget(repo: string) {
    this.whole.delete(repo);
    this.commits.delete(repo);
    this.counts.delete(repo);
    if (this.commit?.key.startsWith(`${repo}:`)) this.commit = null;
    for (const key of [`whole:${repo}`, `commits:${repo}`, `count:${repo}`]) {
      this.stale.delete(key);
      this.reads.forget(key);
    }
  }

  private async pickCommit(hash: string) {
    const repo = this.repoId;
    const key = `${repo}:${hash}`;
    this.picked.set(repo, hash);
    this.commit = { key, data: '' };
    this.selected = null;
    this.paint();
    let data: KanbanCommitChanges | string;
    try {
      data = await getJson<KanbanCommitChanges>(`${this.base()}/commit?${baseQuery(repo, this.chosen())}&hash=${hash}`);
    } catch (err) {
      data = (err as Error).message;
    }
    if (this.destroyed || this.commit?.key !== key) return;
    this.commit = { key, data };
    this.gen++;
    this.paint();
  }

  /** Uncommitted files in the repository on screen: null without a worktree, undefined while not known yet. */
  private uncommittedCount(): number | null | undefined {
    const repo = this.repoId;
    if (this.live) {
      const c = this.counts.get(repo);
      const againstHead = typeof c === 'object' && !('error' in c) ? c.uncommitted : undefined;
      const key = `count:${repo}`;
      return uncommittedNow({ live: this.live.state, sameCheckout: this.sameCheckout(), againstHead, fresh: !this.stale.has(key) && !this.reads.pending(key) });
    }
    const whole = this.whole.get(repo);
    if (typeof whole === 'object' && !whole.error) return whole.workingTree ? whole.workingTree.files.length : null;
    const commits = this.commits.get(repo);
    if (typeof commits === 'object') return commits.uncommitted;
    return undefined;
  }

  /** The modes on offer now, and the uncommitted count they go by. */
  private modesNow(): { modes: ChangesMode[]; count: number | null | undefined } {
    const count = this.uncommittedCount();
    return { modes: changesModes(count === undefined ? (this.mode === 'uncommitted' ? 0 : null) : count, this.mode), count };
  }

  private where(): string {
    return this.live?.state?.dir ? this.live.state.dir : 'the project folder';
  }

  private name(): string {
    return this.worker()?.name ?? 'The worker';
  }

  private listing(): Listing {
    if (!this.changes) return this.listError ? { kind: 'error', text: this.listError } : { kind: 'loading' };
    const info = this.info();
    if (!info) return { kind: 'note', text: 'This task has no repository to show.' };
    const blocked = repoBlocked(info, !!this.chosen());
    if (this.mode === 'commits') {
      if (blocked) return { kind: 'note', text: info.error! };
      const list = this.commits.get(this.repoId);
      if (list === undefined) return { kind: 'loading' };
      if (typeof list === 'string') return { kind: 'error', text: list };
      if (list.error) return { kind: 'note', text: list.error };
      if (!list.commits.length) return { kind: 'note', text: 'No commits on the branch yet.' };
      const hash = this.picked.get(this.repoId);
      if (!hash) return { kind: 'note', text: 'Pick a commit to see its changes.' };
      const c = this.commit;
      if (!c || c.key !== `${this.repoId}:${hash}` || c.data === '') return { kind: 'loading' };
      if (typeof c.data === 'string') return { kind: 'error', text: c.data };
      return { kind: 'rows', rows: c.data.files.map((f) => taskRow(f)), more: 0, live: false, ...partsOf(c.data), truncated: c.data.truncated, empty: ['This commit changes no files.'] };
    }
    // A worker in the shared project folder: the office has no worktree to read, so Uncommitted is the live list's.
    if (this.live && this.mode === 'uncommitted' && !this.sameCheckout()) {
      const s = this.live.state;
      if (!s) return { kind: 'loading' };
      if (s.error) return { kind: 'error', text: `Couldn't read ${this.where()}: ${s.error}` };
      return { kind: 'rows', rows: s.files.filter((f) => f.uncommitted).map(liveRow), more: 0, live: true, empty: [`Nothing uncommitted in ${this.where()}.`] };
    }
    if (this.live && this.mode === 'all') {
      const s = this.live.state;
      if (!s) return { kind: 'loading' };
      if (s.error) return { kind: 'error', text: `Couldn't read ${this.where()}: ${s.error}` };
      return {
        kind: 'rows',
        rows: s.files.map(liveRow),
        more: s.more,
        live: true,
        empty: [s.base === 'HEAD' ? `Nothing uncommitted in ${this.where()}.` : `${this.name()} hasn't changed anything since ${s.base} yet.`, 'This window follows the checkout as the worker works, so changes show up here as they are made.'],
      };
    }
    if (blocked) return { kind: 'note', text: info.error! };
    const whole = this.whole.get(this.repoId);
    if (whole === undefined) return { kind: 'loading' };
    if (typeof whole === 'string') return { kind: 'error', text: whole };
    if (whole.error) return { kind: 'note', text: whole.error };
    if (this.mode === 'uncommitted') {
      const wt = whole.workingTree;
      if (!wt) return { kind: 'note', text: 'The task has no worktree now, so nothing is uncommitted.' };
      return { kind: 'rows', rows: wt.files.map((f) => taskRow(f, true)), more: 0, live: false, ...partsOf(wt), truncated: wt.truncated, empty: ['Nothing uncommitted in the task’s worktree.'] };
    }
    const vs = whole.branch && whole.base ? `Nothing on ${whole.branch} that ${whole.base} lacks yet.` : 'No changes against the base.';
    return { kind: 'rows', rows: whole.files.map((f) => taskRow(f)), more: 0, live: false, ...partsOf(whole), truncated: whole.truncated, empty: [vs] };
  }

  // --- Actions ----------------------------------------------------------------------------------

  private pickRepo(id: string) {
    if (id === this.repoId) return;
    this.repoId = id;
    this.selected = null;
    this.diffKey = '';
    if (!this.sync()) {
      this.paint();
      void this.fetchShown();
    }
  }

  /** Compare to picked another branch ('' for the default): the choice is kept, and the repository is read again against it. */
  private setBase(branch: string) {
    const repo = this.repoId;
    if (!repo || branch === this.chosen()) return;
    if (branch) this.bases.set(repo, branch);
    else this.bases.delete(repo);
    saveBase(this.o.taskId, repo, branch);
    this.forget(repo);
    this.picked.delete(repo);
    this.selected = null;
    this.diffKey = '';
    if (!this.sync()) {
      this.paint();
      void this.fetchShown();
    }
  }

  private setMode(mode: ChangesMode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.selected = null;
    this.paint();
    void this.fetchShown();
  }

  private select(p: string) {
    if (p === this.selected) return;
    this.selected = p;
    this.paint();
  }

  keydown(e: KeyboardEvent) {
    const down = e.key === 'ArrowDown' || e.key === 'j';
    if (!down && e.key !== 'ArrowUp' && e.key !== 'k') return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) return;
    const l = this.listing();
    if (l.kind !== 'rows') return;
    const next = stepRow(this.files.order(l.rows), this.selected, down ? 1 : -1);
    if (next) {
      this.files.reveal(l.rows, next);
      this.select(next);
    }
    e.preventDefault();
    e.stopPropagation();
  }

  private send(msg: { t: 'changes.discard'; path?: string } | { t: 'changes.commit'; message: string } | { t: 'changes.pr'; title: string; body: string }) {
    const live = this.live;
    if (live) this.o.net.send({ ...msg, workerId: live.workerId, repo: live.floor });
  }

  private discardAll() {
    const s = this.live?.state;
    const n = this.uncommittedCount() ?? 0;
    // The shared project folder: everyone's edits are in it, not just this worker's. Said first, and on the button.
    const shared = !s?.dir;
    confirmDialog(
      shared ? `Discard everyone's uncommitted changes in the shared project folder?` : `Discard all uncommitted changes at ${this.name()}'s desk?`,
      shared
        ? `${this.name()} works in the project folder itself, so this throws away every uncommitted edit there, anyone's, not just its own: ${n} file${n === 1 ? '' : 's'} back to the last commit, and new files deleted. Commits stay.`
        : `This puts ${n} file${n === 1 ? '' : 's'} in ${this.where()} back to the last commit and deletes new files. Commits stay.`,
      shared ? "Discard everyone's changes" : 'Discard everything',
      () => this.send({ t: 'changes.discard' }),
    );
  }

  private commitAll() {
    const s = this.live?.state;
    const n = this.uncommittedCount() ?? 0;
    openPrompt({
      title: `Commit ${n} file${n === 1 ? '' : 's'}`,
      subtitle: `Stages everything in ${this.where()} and commits it${s?.branch ? ` on ${s.branch}` : ''}.`,
      placeholder: 'What changed, and why',
      submitLabel: 'Commit',
      onSubmit: (text) => this.send({ t: 'changes.commit', message: text }),
    });
  }

  // --- Messages ---------------------------------------------------------------------------------

  private requestDiff(row: ChangeRow) {
    const live = this.live;
    if (!live) return;
    this.loading = true;
    this.requestedSig = row.sig ?? '';
    this.o.net.send({ t: 'changes.diff', workerId: live.workerId, path: row.path, repo: live.floor });
  }

  /** Reads the repository list again for the live state waiting on it, and takes or drops that state by it. */
  private async recheck() {
    if (this.rechecking) return;
    this.rechecking = true;
    try {
      for (;;) {
        const live = this.live;
        const state = live?.pending;
        const seq = this.seq;
        if (this.destroyed || !live || !state) return;
        const list = await getJson<KanbanChangesList>(`${this.base()}/changes`).catch(() => null);
        if (this.destroyed || this.live !== live) return;
        // A Refresh, or a newer state, meanwhile: the list has to be the one read after them.
        if (seq !== this.seq || live.pending !== state) continue;
        if (list) this.changes = { ...list, repos: sortRepos(list.repos) };
        live.pending = undefined;
        return this.onMsg({ t: 'changes', state }, true);
      }
    } finally {
      this.rechecking = false;
    }
  }

  private onMsg(msg: ServerMsg, checked = false) {
    const live = this.live;
    if (this.destroyed || !live) return;
    if (msg.t === 'changes' && msg.state.workerId === live.workerId && msg.state.repo === live.floor) {
      // Taken only when it measures from the commit the default base does (what Compare to's Default names, and
      // Per commit goes by): else the HTTP view is the one that does. For a HEAD the repository list wasn't read
      // for (a commit, a rebase), the list is read again first, and the last state taken stays meanwhile.
      const fit = liveFits(msg.state, this.info());
      if (fit === 'unknown' && !checked) {
        live.pending = msg.state;
        return void this.recheck();
      }
      if (fit !== 'fits') {
        this.unfit.add(this.repoId);
        return void this.sync();
      }
      const moved = branchMoved(live.state, msg.state);
      live.state = msg.state;
      // The checkout changed: what was read over HTTP for this repository is old now. It stays on screen
      // until the fresh answer is in (the commit picked, too, is checked against the new list); the
      // count goes by the live flags meanwhile. The commits only when the branch moved.
      const repo = this.repoId;
      if (moved && this.commits.has(repo)) this.stale.add(`commits:${repo}`);
      if (this.whole.has(repo)) this.stale.add(`whole:${repo}`);
      if (this.counts.has(repo)) this.stale.add(`count:${repo}`);
      this.later();
      this.paint();
    } else if (msg.t === 'changes.diff' && msg.workerId === live.workerId && msg.repo === live.floor && msg.path === this.selected && this.diffKey.startsWith('live:')) {
      this.loading = false;
      this.shownSig = this.requestedSig;
      const f = live.state?.files.find((x) => x.path === this.selected);
      const text = msg.error ? h('div.changes-empty', {}, h('p', {}, msg.error)) : renderDiff(msg.diff, msg.truncated);
      const type = f ? changedImageType(f.path) : undefined;
      // A picture's diff only says it differs, so show the picture instead. An SVG is text too: its diff stays below.
      if (f && type) this.diffBody.replaceChildren(renderPreview(live.workerId, live.floor, f), ...(type === 'image/svg+xml' ? [text] : []));
      else this.diffBody.replaceChildren(text);
      // The file changed again while the diff was on its way: fetch the fresh one.
      if (f && f.sig !== this.shownSig) this.requestDiff(liveRow(f));
    }
  }

  // --- Drawing ----------------------------------------------------------------------------------

  paint() {
    if (this.destroyed) return;
    const { modes, count: n } = this.modesNow();
    if (!modes.includes(this.mode)) {
      this.mode = 'all';
      void this.fetchShown();
    }
    const l = this.listing();
    if (l.kind !== 'rows' || !l.rows.some((r) => r.path === this.selected)) this.selected = l.kind === 'rows' ? this.files.first(l.rows, this.repoId) : null;
    this.paintBar(modes, n);
    this.commitsDrawn = paintCommitList({ box: this.commitsBox, head: this.commitsHead, ol: this.commitList, list: this.mode === 'commits' ? this.commits.get(this.repoId) : undefined, picked: this.picked.get(this.repoId), drawn: this.commitsDrawn, onPick: (hash) => void this.pickCommit(hash) });
    this.files.paint({ rows: l.kind === 'rows' ? l.rows : [], more: l.kind === 'rows' ? l.more : 0, selected: this.selected, perCommit: this.mode === 'commits', scope: this.repoId });
    this.paintDiffHead(l);
    this.paintDiff(l);
    this.paintFooter();
    this.onChange?.();
  }

  private paintBar(modes?: ChangesMode[], count?: number | null) {
    if (!modes) ({ modes, count } = this.modesNow());
    const repos = this.changes?.repos ?? [];
    const project = this.changes?.project ?? '';
    const prs = this.o.prs?.() ?? kstore.tasks.get(this.o.taskId)?.prs;
    const w = this.worker();
    const info = this.info();
    this.picker.update({ repo: info?.headCommit ? info.id : undefined, defaultLabel: info?.base, own: info?.branch, value: this.chosen() });
    if (repos.length < 2) this.reposSlot.replaceChildren();
    else {
      const strip = tabStrip(
        repos.map((r) => {
          const pr = prOfRepo(project, r.id, prs, w);
          return { id: r.id, label: [icon('folder', { size: 14 }), r.name, pr ? h('small', {}, ` · #${pr}`) : null], title: r.error ?? (r.branch ? `${r.name}: ${r.branch}` : r.name) };
        }),
        ...[this.repoId, (id: string) => this.pickRepo(id), 'Repositories', 'cvrepo'] as const,
      );
      strip.el.classList.add('kb-cv-repos');
      // The focus stays on the strip when it is rebuilt under it (an arrow key picked another repository):
      // looked up before the old strip goes, as replacing it takes the focus off the page.
      const focused = this.reposSlot.contains(document.activeElement);
      this.reposSlot.replaceChildren(strip.el);
      if (focused) queueMicrotask(() => strip.buttons.get(this.repoId)?.focus());
    }
    this.modesSlot.replaceChildren(
      h(
        'div.kb-cv-modes',
        { role: 'group', 'aria-label': 'What to show' },
        ...modes.map((m) =>
          h(
            'button',
            { type: 'button', 'aria-pressed': String(m === this.mode), title: m === 'uncommitted' ? 'Edits and new files in the worktree that aren’t committed yet' : m === 'commits' ? 'The branch one commit at a time' : 'The branch against its base', onclick: () => this.setMode(m) },
            m === 'uncommitted' && count ? `${MODE_NAMES[m]} (${count})` : MODE_NAMES[m],
          ),
        ),
      ),
      iconButton('refresh-cw', 'Refresh', { class: 'kb-cv-refresh', onclick: () => void this.refresh() }),
    );
  }

  private paintDiffHead(l: Listing) {
    const f = l.kind === 'rows' ? l.rows.find((r) => r.path === this.selected) : undefined;
    if (!f) return this.diffHead.replaceChildren();
    this.diffHead.replaceChildren(
      h('span.st', { class: f.tone }, f.letter),
      h('span.path', { title: f.path }, f.from ? `${f.from} → ${f.path}` : f.path),
      h('span.word', {}, f.uncommitted ? `${f.word} · not committed` : f.word),
      plusMinus(f.additions, f.deletions, f.binary),
    );
    if (l.kind === 'rows' && l.live && f.uncommitted && !this.live?.state?.busy) {
      const discardOne = btn('Discard', { kind: 'quiet-danger', size: 'sm', icon: 'undo-2', attrs: { title: 'Throw away the uncommitted changes to this file' } });
      discardOne.addEventListener('click', () =>
        confirmDialog(`Discard the changes to ${f.path.split('/').pop()}?`, `This puts ${f.path} back to the last commit in ${this.where()}. ${f.word === 'new file' ? 'The file is deleted.' : 'Committed changes stay.'}${this.live?.state?.dir ? '' : ' That is the shared project folder: anyone’s uncommitted edits to this file go too.'}`, 'Discard', () =>
          this.send({ t: 'changes.discard', path: f.path }),
        ),
      );
      this.diffHead.append(discardOne);
    }
  }

  private paintDiff(l: Listing) {
    const empty = (key: string, ...kids: HTMLElement[]) => {
      if (key === this.diffKey) return;
      this.diffKey = key;
      this.diffBody.replaceChildren(h('div.changes-empty', {}, ...kids));
    };
    if (l.kind === 'loading') return empty('loading', h('div.spinner'));
    if (l.kind === 'error') return empty(`error:${l.text}`, h('div.big', {}, icon('triangle-alert', { size: 44 })), h('p', {}, l.text));
    if (l.kind === 'note') return empty(`note:${l.text}`, h('div.big', {}, icon('sprout', { size: 44 })), h('p', {}, l.text));
    const row = l.rows.find((r) => r.path === this.selected);
    if (!row) return empty(`none:${this.mode}:${l.empty.join()}`, h('div.big', {}, icon('sprout', { size: 44 })), ...l.empty.map((t, i) => h(i ? 'p.note' : 'p', {}, t)));
    const key = `${l.live ? 'live' : `http:${this.gen}`}:${this.repoId}:${this.mode}:${this.mode === 'commits' ? this.picked.get(this.repoId) : ''}:${row.path}`;
    if (l.live) {
      if (key !== this.diffKey) {
        this.diffKey = key;
        this.shownSig = null;
        this.diffBody.replaceChildren(h('div.changes-empty', {}, h('div.spinner')));
        this.requestDiff(row);
      } else if (this.shownSig !== null && this.shownSig !== row.sig && !this.loading) this.requestDiff(row);
      return;
    }
    if (key === this.diffKey) return;
    this.diffKey = key;
    const parts = l.parts;
    const text = parts?.get(row.path);
    const last = l.last === row.path;
    if (text) this.diffBody.replaceChildren(renderDiff(text, !!l.truncated && last));
    else this.diffBody.replaceChildren(h('div.changes-empty', {}, h('p', {}, l.truncated ? 'The diff is over 2 MB: this file is past where it stops.' : row.binary ? 'A binary file: no diff to show.' : 'No diff to show for this file.')));
  }

  private paintFooter() {
    this.summary.replaceChildren();
    this.prSlot.replaceChildren();
    const live = !!this.live;
    this.discardBtn.classList.toggle('hidden', !live);
    this.commitBtn.classList.toggle('hidden', !live);
    if (live) return liveFooter({ state: this.live!.state, uncommitted: this.uncommittedCount() ?? 0, summary: this.summary, discardBtn: this.discardBtn, commitBtn: this.commitBtn, prSlot: this.prSlot, send: (msg) => this.send(msg) });
    const info = this.shownInfo();
    if (info && !repoBlocked(this.info(), !!this.chosen())) httpFooter(this.summary, info, this.whole.get(this.repoId), this.commits.get(this.repoId));
  }
}

export interface ChangesViewHandle {
  el: HTMLElement;
  /** The task's worker changed (or went). */
  setWorker(workerId: string | undefined): void;
  /** Stops following the worker live and takes the view out. */
  destroy(): void;
}

/** The view inside another frame (the task view's Changes tab): no header of its own, filling `host`'s height. */
export function mountChangesView(host: HTMLElement, o: ChangesViewOptions): ChangesViewHandle {
  const view = new ChangesView(o, h('div.kb-cv-foot'));
  const el = h('div.kb-changes-view.kb-cv', {}, view.bar, view.body, view.foot);
  el.addEventListener('keydown', (e) => view.keydown(e));
  host.append(el);
  view.start();
  return {
    el,
    setWorker: (id) => view.setWorker(id),
    destroy() {
      view.destroy();
      el.remove();
    },
  };
}
