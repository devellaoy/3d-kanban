// Runs a task's environment scripts: spawns the script file in its own process group with the task's
// variables, keeps its output in the task's log, and tells how it goes. Every run is asynchronous: run()
// returns the state at once and callers poll (or wait with waitFor). Only processes this runner started
// are ever signalled (their group), never one found by name or port or by a pid read from a file.

import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { EnvRunState, EnvRunStatus, EnvScript } from '../../../../shared/kanban/env.js';
import { RunBook, type RunInfo } from './runs.js';
import { contentHash, dirsId, listTaskEnvIds, resetLog, runDirs, trimLog, readTaskState, taskEnvDir, taskLogFile, updateTaskState, type ScriptSet, type StoredRun } from './store.js';

export interface EnvRunnerDeps {
  filesDir: string;
  /** The environment every script starts from (the shell tabs': workerHostEnv, the account's sign-ins); the task's variables go over it. */
  baseEnv(taskId: number): Record<string, string>;
  /** A task's environment changed (a run's state or its log): push the view. */
  onChange(taskId: number): void;
  /** Longest a setup or cleanup may take. Default 30 minutes. */
  runTimeoutMs?: number;
  /** From SIGTERM to SIGKILL. Default 5 seconds. */
  killGraceMs?: number;
  /** A start script without `ready` counts as ready after being alive this long. Default 1 second. */
  aliveMs?: number;
  /** What a start script gives a script it needs over that script's own limits. Default 5 seconds. */
  needSlackMs?: number;
  /** How long after a script's exit its output is still waited for (something it left running holds the pipes). Default 1 second. */
  drainMs?: number;
  /** The most a log keeps (the oldest part goes). Default 2 MB. */
  logCapBytes?: number;
}

/** What a run needs. */
export interface EnvRunRequest {
  taskId: number;
  /** The script's id in `set`. */
  script: string;
  /** Where the script files are: the task's snapshot (taskScripts) or a draft (readDraftSet). */
  set: ScriptSet;
  /** The folder to run in (the task's environment folder when it's gone). */
  workspace: string;
  /** The OFFICE_* variables (envParams). */
  params: Record<string, string>;
  /**
   * Awaited once the run is `running` and before its script starts (the setup a start script needs, the apps a
   * cleanup stops first); a string it resolves to is why the run fails then. It may point `set` at another set of
   * the same script id (the version switch of a setup replaces the snapshot): the run then goes on with that one.
   * Only this run has it: the runs a start script `needs` don't get it.
   */
  before?: () => Promise<string | undefined>;
  /** The run's id, when it already has one (a setup that was queued has had its id since it was queued). */
  runId?: string;
  /** Called once the run has ended, with its final status (after its state is recorded). */
  after?: (status: EnvRunStatus) => void;
}

/** What run() answers: the state of the script, the id of THIS run (follow it with runInfo) and the script that was started. */
export interface EnvStarted extends EnvRunState {
  runId: string;
  script: string;
}

interface Live {
  runId: string;
  /** The run's key in `live`: task, script id AND kind, so runs of different kinds (or versions that give an id another purpose) never merge. */
  key: string;
  req: EnvRunRequest;
  script: EnvScript;
  child?: ChildProcess;
  /** Its script's process was started. */
  started?: boolean;
  state: StoredRun;
  stopRequested: boolean;
  /** Why the runner ended it, for the log. */
  failReason?: string;
  timers: NodeJS.Timeout[];
  /** The tail of the output, for the ready pattern. */
  tail: string;
  logSize: number;
}

const idle = (): StoredRun => ({ status: 'idle' });

/** Where a run works: its folder AND each repository's (a workspace of several repositories has one folder whichever worktrees are in it). */
const place = (r: Pick<EnvRunRequest, 'workspace' | 'params'>): string => runDirs(r.workspace, r.params).sort().join('\n');

/** A stored run as browsers and agents see it. */
const publicState = ({ pid: _pid, hash: _hash, reachedReady: _ready, selfEnded: _self, cleaned: _cleaned, ...state }: StoredRun): EnvRunState => state;

const DONE: readonly EnvRunStatus[] = ['ok', 'failed', 'stopped'];

export class EnvRunner {
  private live = new Map<string, Live>();
  /** Tasks being closed (their environment is being cleaned up and removed): nothing but a cleanup starts for them. */
  private closing = new Set<number>();
  /** Setups of other worktrees waiting for the running one of the same task (by run key, oldest first, one per worktree). */
  private queued = new Map<string, EnvRunRequest[]>();
  private waiters: { key: string; fn: () => void }[] = [];
  private readonly book = new RunBook();
  /** Tasks whose environment is being given up (EnvCore.release): nothing at all starts for them, a cleanup neither. */
  private releasing = new Set<number>();
  /** The office is shutting down (stopEverything): nothing new starts. */
  private shutdown = false;
  private readonly d: Required<Pick<EnvRunnerDeps, 'runTimeoutMs' | 'killGraceMs' | 'aliveMs' | 'needSlackMs' | 'drainMs' | 'logCapBytes'>> & EnvRunnerDeps;

  constructor(deps: EnvRunnerDeps) {
    this.d = { runTimeoutMs: 30 * 60_000, killGraceMs: 5000, aliveMs: 1000, needSlackMs: 5000, drainMs: 1000, logCapBytes: 2_000_000, ...deps };
  }

  private key = (taskId: number, script: string, kind: string) => `${taskId}:${script}:${kind}`;
  /** The waiters' key: every change of a task wakes the task's waiters, each looks at what it waits for. */
  private tk = (taskId: number) => String(taskId);
  /** The live runs of a script id of a task (more than one only when a version gave the id another kind). */
  private liveOf(taskId: number, script: string): Live[] {
    return [...this.live.values()].filter((l) => l.req.taskId === taskId && l.script.id === script);
  }

  /** The live cleanup of a task, whatever its script id. */
  private liveCleanup(taskId: number): Live | undefined {
    return [...this.live.values()].find((l) => l.req.taskId === taskId && l.script.kind === 'cleanup');
  }

  /** The run id of the task's live cleanup, if one runs (the closing waits for it by this id). */
  liveCleanupRunId(taskId: number): string | undefined {
    return this.liveCleanup(taskId)?.runId;
  }

  /** The content hash of a script set as it is on disk now, or `unknown` when it can't be read. */
  private hashOf(set: ScriptSet): string {
    try {
      return contentHash(set);
    } catch {
      return 'unknown';
    }
  }

  /** The task's environment is being released: only a cleanup may start until it is removed or its cleanup has failed (see EnvLifecycle). */
  setClosing(taskId: number, on: boolean): void {
    if (on) this.closing.add(taskId);
    else this.closing.delete(taskId);
  }

  isClosing(taskId: number): boolean {
    return this.closing.has(taskId);
  }

  /** The task's environment is being given up: nothing starts for it until that is done. */
  setReleasing(taskId: number, on: boolean): void {
    if (on) this.releasing.add(taskId);
    else this.releasing.delete(taskId);
  }

  isReleasing(taskId: number): boolean {
    return this.releasing.has(taskId);
  }

  /** The state of a script of a task: the live run's, else what the last one left on disk. */
  state(taskId: number, script: string): EnvRunState {
    const last = this.lastRun(taskId, script) ?? idle();
    return last.cleaned ? idle() : publicState(last);
  }

  /** A run by its id: its state (final once it has ended) and whether a later run has since taken over its log file; undefined for an id this office doesn't remember. */
  runInfo(taskId: number, runId: string) {
    return this.book.get(taskId, runId);
  }

  /** The id of the newest run of a script, preferring one for `workspace`. */
  latestRunId(taskId: number, script: string, workspace?: string): string | undefined {
    return this.book.latest(taskId, script, workspace);
  }

  /** The last run of a script with its hash (of the script set it ran from) and pid: for a publish gate "this script succeeded with this content". */
  lastRun(taskId: number, script: string): StoredRun | undefined {
    return this.liveOf(taskId, script).at(-1)?.state ?? readTaskState(this.d.filesDir, taskId)?.runs[script];
  }

  /** The states of all the scripts a task has run. */
  states(taskId: number): Record<string, EnvRunState> {
    const out: Record<string, EnvRunState> = {};
    for (const id of Object.keys(readTaskState(this.d.filesDir, taskId)?.runs ?? {})) out[id] = this.state(taskId, id);
    return out;
  }

  /**
   * Starts a script and returns its state at once. A script already running joins (its state is returned and
   * nothing starts); a `start` script first starts the ones it `needs` and waits for them to be ready. The
   * task's environment folder must exist (allocateSlot). A task has one setup at a time: a setup asked for another
   * worktree waits for the running one (its state is the running one's meanwhile), and while the task's cleanup
   * runs nothing but the cleanup starts.
   */
  run(req: EnvRunRequest): EnvStarted | string {
    const script = req.set.manifest.scripts.find((s) => s.id === req.script);
    if (!script) return `There's no script ${req.script}`;
    if (this.shutdown) return 'The office is shutting down';
    if (this.releasing.has(req.taskId)) return `Task #${req.taskId}'s environment is being released: ${script.id} can't start`;
    if (!existsSync(taskEnvDir(this.d.filesDir, req.taskId))) return `Task #${req.taskId} has no environment`;
    if (script.kind !== 'cleanup' && this.closing.has(req.taskId)) return `Task #${req.taskId}'s environment is being removed: ${script.id} can't start`;
    const key = this.key(req.taskId, script.id, script.kind);
    // A task has one cleanup at a time, whatever its script id or version (a corrected draft's cleanup has its own id): a request for
    // another joins the one that runs, so two never work on the same environment.
    const have = (script.kind === 'cleanup' ? this.liveCleanup(req.taskId) : undefined) ?? this.live.get(key);
    if (have) {
      // The running one is what it was STARTED with (its recorded hash): its files may have been edited since (a draft runs from its own
      // folder), and reading them again would make an edited draft look like the run it is not.
      const [full, askedFull] = [have.state.hash ?? this.hashOf(have.req.set), this.hashOf(req.set)];
      const [running, asked] = [full.slice(0, 8), askedFull.slice(0, 8)];
      if (full !== askedFull) {
        // A cleanup of other content is never taken for the one asked for (a draft's test of its cleanup would pass on another's result):
        // it isn't stopped half-way either, so whoever asked waits for it and asks again. The task's end waits for it by its run id instead.
        if (script.kind === 'cleanup') return `Another version of the cleanup is running (${have.script.id}, version ${running}, you asked for ${asked}): wait for it to end (office-tasks env wait ${have.script.id}) and run yours again`;
        return `Another version of ${script.id} is ${have.state.status} (version ${running}, you asked for ${asked}): stop it first (office-tasks env stop ${script.id})`;
      }
      // A run that is being stopped is not one to join: its state may still read ready, and what was asked for would never start.
      if (have.stopRequested) return `${have.script.id} is being stopped: wait for it to end (office-tasks env wait ${have.script.id}) and run it again`;
      const at = place(req);
      if (script.kind === 'setup' && place(have.req) !== at) {
        const same = (this.queued.get(key) ?? []).find((r) => place(r) === at);
        // The same worktree asking again takes the place in the line, and keeps its run id.
        const runId = same?.runId ?? req.runId ?? this.book.newId();
        const q = (this.queued.get(key) ?? []).filter((r) => place(r) !== at);
        this.queued.set(key, [...q, { ...req, runId }]);
        this.book.put(req.taskId, runId, { script: script.id, status: 'running', workspace: req.workspace, queued: true });
        return { ...this.state(req.taskId, script.id), runId, script: script.id };
      }
      return { ...this.state(req.taskId, have.script.id), runId: have.runId, script: have.script.id };
    }
    if (script.kind !== 'cleanup' && this.liveCleanup(req.taskId)) {
      return `The cleanup of task #${req.taskId}'s environment is running: ${script.id} can start when it has ended`;
    }
    const runId = req.runId ?? this.book.newId();
    const live: Live = { runId, key, req, script, state: { status: 'running', startedAt: Date.now(), workspace: req.workspace, hash: contentHash(req.set), logSize: 0 }, stopRequested: false, timers: [], tail: '', logSize: 0 };
    this.live.set(key, live);
    resetLog(taskLogFile(this.d.filesDir, req.taskId, script.id));
    this.book.own(req.taskId, script.id, runId);
    this.changed(live);
    void this.launch(live).catch((e) => this.finish(live, 'failed', undefined, (e as Error).message));
    return { ...this.state(req.taskId, script.id), runId, script: script.id };
  }

  /** Resolves when the script's state is one of `statuses` (at once if it is), or after `timeoutMs` with whatever it is then. */
  waitFor(taskId: number, script: string, statuses: readonly EnvRunStatus[], timeoutMs: number): Promise<EnvRunState> {
    const key = this.tk(taskId);
    return new Promise((resolve) => {
      const check = () => {
        const s = this.state(taskId, script);
        if (statuses.includes(s.status)) return done(s);
        return false;
      };
      const timer = setTimeout(() => done(this.state(taskId, script)), timeoutMs);
      const entry = { key, fn: () => void check() };
      const done = (s: EnvRunState) => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== entry);
        resolve(s);
        return true;
      };
      if (!check()) this.waiters.push(entry);
    });
  }

  /** Resolves when the run `runId` has ended (with its final state; a queued run that a stop took away reads stopped), or after `timeoutMs` with whatever it is then. */
  waitRun(taskId: number, runId: string, timeoutMs: number): Promise<EnvRunState> {
    return new Promise((resolve) => {
      const now = (): EnvRunState => {
        const { script: _s, queued: _q, superseded: _u, ...state } = this.book.get(taskId, runId) ?? { script: '', status: 'stopped' as const, superseded: false };
        return state;
      };
      const check = () => {
        const s = now();
        if (DONE.includes(s.status)) done(s);
      };
      const timer = setTimeout(() => done(now()), timeoutMs);
      const entry = { key: this.tk(taskId), fn: check };
      const done = (s: EnvRunState) => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== entry);
        resolve(s);
      };
      this.waiters.push(entry);
      check();
    });
  }

  /** Takes the setups waiting in the line of `key` away: they will never run, and their run ids say so. */
  private dropQueued(key: string) {
    for (const r of this.queued.get(key) ?? []) if (r.runId) this.book.put(r.taskId, r.runId, { script: r.script, status: 'stopped', workspace: r.workspace, endedAt: Date.now() });
    this.queued.delete(key);
  }

  private notify(key: string) {
    for (const w of [...this.waiters]) if (w.key === key) w.fn();
  }

  /** Stops a running script: SIGTERM to its process group, SIGKILL after the grace period; what waits for it goes too. Returns its state. */
  stop(taskId: number, script: string): EnvRunState {
    for (const k of [...this.queued.keys()]) if (k.startsWith(`${taskId}:${script}:`)) this.dropQueued(k);
    for (const live of this.liveOf(taskId, script)) this.terminate(live);
    this.notify(this.tk(taskId));
    return this.state(taskId, script);
  }

  /** Stops every running script of a task (only those `only` accepts, when given); resolves when they have all ended. */
  async stopAll(taskId: number, only?: (script: EnvScript) => boolean): Promise<void> {
    const mine = [...this.live.values()].filter((l) => l.req.taskId === taskId && (!only || only(l.script)));
    for (const k of [...this.queued.keys()]) {
      if (!k.startsWith(`${taskId}:`)) continue;
      this.dropQueued(k);
      this.notify(this.tk(taskId));
    }
    for (const l of mine) this.terminate(l);
    await Promise.all(mine.map((l) => this.waitRun(taskId, l.runId, this.d.killGraceMs + 2000)));
  }

  /** Stops everything this runner started (the plugin stops, the office shuts down) and kills the groups now. */
  stopEverything(): void {
    // Nothing waiting may start when a run ends, and nothing new starts.
    this.shutdown = true;
    for (const k of [...this.queued.keys()]) {
      this.dropQueued(k);
      this.notify(k.split(':')[0]);
    }
    for (const l of [...this.live.values()]) {
      l.stopRequested = true;
      this.signal(l, 'SIGKILL');
      if (!l.child) this.finish(l, 'stopped');
    }
  }

  /**
   * At the office's start: a run left `running` or `ready` on disk belonged to the last office. It is marked stopped and nothing
   * more: no signal is ever sent to a pid read from a file (the number may be another process's by now). An app that outlived an
   * office that crashed is for the user to end; an office that stops normally ends its apps itself (stopEverything).
   */
  recover(): void {
    for (const id of listTaskEnvIds(this.d.filesDir)) {
      const s = readTaskState(this.d.filesDir, id);
      if (!s || !Object.values(s.runs).some((r) => r.status === 'running' || r.status === 'ready')) continue;
      updateTaskState(this.d.filesDir, id, (st) => {
        for (const r of Object.values(st.runs)) {
          if (r.status !== 'running' && r.status !== 'ready') continue;
          r.status = 'stopped';
          r.endedAt = Date.now();
          delete r.pid;
        }
      });
    }
  }

  // --- Inside ---------------------------------------------------------------------------------------

  private changed(live: Live) {
    live.state.logSize = live.logSize;
    this.book.put(live.req.taskId, live.runId, { script: live.script.id, ...publicState(live.state) });
    updateTaskState(this.d.filesDir, live.req.taskId, (s) => {
      s.runs[live.script.id] = { ...live.state };
      // Only a run whose script was started claims the task's variables and workspace as the environment's: one that still waits (its
      // `before`, what it needs), was refused (its folder is gone) or could not be started has made nothing, and what the earlier run left is what its cleanup needs.
      if (live.started) {
        s.params = live.req.params;
        s.workspace = live.req.workspace;
      }
      s.project ??= live.req.params.OFFICE_PROJECT_ID;
      if (live.script.kind === 'setup' && live.state.status === 'ok') {
        if (!s.prepared.includes(live.req.workspace)) s.prepared.push(live.req.workspace);
        (s.preparedHash ??= {})[live.req.workspace] = live.state.hash ?? '';
        const dirs = runDirs(live.req.workspace, live.req.params);
        (s.preparedDirs ??= {})[live.req.workspace] = { dirs, id: dirsId(dirs) };
      }
      // What setup made is gone: the next start script needs the setup again, the snapshot is free to change, and the setup
      // reads idle (its run stays as evidence).
      if (live.script.kind === 'cleanup' && live.state.status === 'ok') {
        s.prepared = [];
        s.preparedHash = {};
        s.preparedDirs = {};
        delete s.dirty;
        delete s.cleanupFailures;
        for (const sc of live.req.set.manifest.scripts) if (sc.kind === 'setup' && s.runs[sc.id]?.status === 'ok') s.runs[sc.id].cleaned = true;
      }
      // Every cleanup that ended without succeeding counts, whoever asked for it (the task's end, a button, a version switch):
      // the settings list the environment by this count.
      if (live.script.kind === 'cleanup' && (live.state.status === 'failed' || live.state.status === 'stopped')) s.cleanupFailures = (s.cleanupFailures ?? 0) + 1;
    });
    this.notify(this.tk(live.req.taskId));
    try {
      this.d.onChange(live.req.taskId);
    } catch (e) {
      console.error(`agent-office: the environment's change callback failed: ${(e as Error).message}`);
    }
  }

  private append(live: Live, text: string) {
    const file = taskLogFile(this.d.filesDir, live.req.taskId, live.script.id);
    try {
      appendFileSync(file, text);
      live.logSize += Buffer.byteLength(text);
      // Keeps the newest half; the readers' offsets go on (see trimLog).
      if (live.logSize > this.d.logCapBytes) live.logSize = trimLog(file, Math.floor(this.d.logCapBytes / 2));
    } catch {
      // the task's folder is gone: nothing to log into
    }
  }

  private async launch(live: Live) {
    const { req } = live;
    if (req.before) {
      const why = await req.before();
      if (live.stopRequested) return;
      if (why) return this.finish(live, 'failed', undefined, why);
      // `before` may have pointed the run at another set (the version switch): the script and the hash are that set's.
      const now = req.set.manifest.scripts.find((s) => s.id === live.script.id);
      if (!now || now.kind !== live.script.kind) return this.finish(live, 'failed', undefined, `The scripts have no ${live.script.kind} ${live.script.id} any more`);
      live.script = now;
      // Another run of the same script id may have taken the log over while this one waited: it starts its own.
      resetLog(taskLogFile(this.d.filesDir, req.taskId, now.id));
      live.logSize = 0;
      this.book.own(req.taskId, now.id, live.runId);
      live.state.hash = contentHash(req.set);
    }
    const { script } = live;
    // The scripts this one needs are started first and awaited.
    for (const need of script.needs ?? []) {
      this.append(live, `[office] waiting for ${need}\n`);
      // Without `before`: what it did (the setup) was done once, for this run.
      const r = this.run({ ...req, script: need, before: undefined });
      if (typeof r === 'string') return this.finish(live, 'failed', undefined, r);
      // One that already runs elsewhere is other code than was asked for (a pull request's front end must not be told it is up on the target branch's API).
      const dep = this.live.get(this.key(req.taskId, need, 'start'));
      if (dep && place(dep.req) !== place(req)) return this.finish(live, 'failed', undefined, `${need} is running from other folders (${runDirs(dep.req.workspace, dep.req.params).join(', ')}): stop it (office-tasks env stop ${need}) and run ${script.id} again`);
      const got = await this.waitFor(req.taskId, need, ['ready', 'ok', 'failed', 'stopped'], this.needTimeoutMs(req.set, need));
      if (live.stopRequested) return;
      // Only a dependency that is up counts (a start script never ends `ok`).
      if (got.status !== 'ready') return this.finish(live, 'failed', undefined, `${need} didn't become ready (${got.status})`);
    }
    if (live.stopRequested) return;
    // A setup or an app started elsewhere than in its folder would do its work in the wrong place and may well report success.
    if (script.kind !== 'cleanup' && !existsSync(req.workspace)) return this.finish(live, 'failed', undefined, `the folder ${req.workspace} isn't there: ${script.id} was not started`);
    // What a cleanup starts to undo is not set up any more, however the cleanup ends (one that fails half-way has removed something):
    // the next app start runs the setup again. What it needs to be tried again (dirty, the variables, the snapshot) stays.
    if (script.kind === 'cleanup') {
      updateTaskState(this.d.filesDir, req.taskId, (s) => {
        s.prepared = [];
        s.preparedHash = {};
        s.preparedDirs = {};
      });
    }
    // What the setup is about to make may exist from now on, whatever becomes of the run: the snapshot is frozen until a cleanup succeeds.
    // The folder it runs for is not prepared until this run has succeeded: a failed run again (`--force`) must not leave the mark of an earlier one.
    if (script.kind === 'setup') {
      updateTaskState(this.d.filesDir, req.taskId, (s) => {
        s.dirty = live.state.hash;
        s.prepared = s.prepared.filter((d) => d !== req.workspace);
        delete s.preparedHash?.[req.workspace];
        delete s.preparedDirs?.[req.workspace];
      });
    }
    const file = path.join(req.set.dir, script.file);
    // Only a cleanup runs without its folder (it has to work when the worktree is gone already), in the task's environment folder.
    const cwd = existsSync(req.workspace) ? req.workspace : taskEnvDir(this.d.filesDir, req.taskId);
    const child = spawn(file, [], { cwd, env: { ...this.d.baseEnv(req.taskId), ...req.params }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    live.child = child;
    live.started = child.pid !== undefined; // no pid: it could not be started (the `error` event says why)
    live.state.pid = child.pid;
    this.changed(live);
    const onData = (b: Buffer) => {
      if (this.live.get(live.key) !== live) return; // the run has ended: what a process it left behind prints is not a later run's
      const t = b.toString('utf8');
      this.append(live, t);
      // The pattern is looked for in the tail so far and ALL of the new piece, and only then is the tail cut: a ready line at the start of a long piece counts.
      const seen = live.tail + t;
      live.tail = seen.slice(-20_000);
      if (live.state.status === 'running' && script.kind === 'start' && script.ready && new RegExp(script.ready.log).test(seen)) this.ready(live);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (e) => this.finish(live, 'failed', undefined, `couldn't start ${script.file}: ${e.message}`));
    // The run ends when its output has ended too (`close`: the process is gone AND its pipes are read to the end), so its last lines are
    // in its own log before its final state is told and before a queued run starts. A process it left holding the pipes (a daemon) is
    // waited for only `drainMs` after the exit.
    let ended = false;
    child.on('exit', (code, sig) => void live.timers.push(setTimeout(() => end(code, sig), this.d.drainMs)));
    child.on('close', (code, sig) => end(code, sig));
    const end = (code: number | null, sig: NodeJS.Signals | null) => {
      if (ended) return;
      ended = true;
      if (live.stopRequested) return this.finish(live, live.failReason ? 'failed' : 'stopped', code ?? undefined);
      const how = sig ? `ended by ${sig}` : undefined;
      if (script.kind === 'start') {
        // An app is meant to keep running. Ending before it was ready is a failure whatever the exit code (nobody saw it up, and a
        // `needs` must not accept it). After it was ready and not stopped by us it ended on its own: `failed` when it crashed
        // (non-zero or a signal), `stopped` when it exited 0.
        if (!live.state.reachedReady) return this.finish(live, 'failed', code ?? undefined, `ended before it was ready${code === null ? '' : ` (exit ${code})`}${sig ? `, ${how}` : ''}`);
        live.state.selfEnded = true;
        return this.finish(live, code === 0 ? 'stopped' : 'failed', code ?? undefined, how);
      }
      this.finish(live, code === 0 ? 'ok' : 'failed', code ?? undefined, how);
    };
    if (script.kind === 'start') {
      if (script.ready) {
        const sec = script.ready.timeoutSec;
        live.timers.push(setTimeout(() => {
          if (live.state.status !== 'running') return;
          live.failReason = `didn't become ready within ${sec} s`;
          this.terminate(live);
        }, sec * 1000));
      } else {
        live.timers.push(setTimeout(() => live.child?.exitCode === null && this.ready(live), this.d.aliveMs));
      }
    } else {
      live.timers.push(setTimeout(() => {
        live.failReason = `took longer than ${Math.round(this.d.runTimeoutMs / 60_000)} minutes`;
        this.terminate(live);
      }, this.d.runTimeoutMs));
    }
  }

  /**
   * The longest a needed script may take to be ready: its own limit, which runs from ITS process's start, after the limits of what it
   * needs in turn (a database before an API before a front end: the API's time must not be spent while the database starts).
   */
  private needTimeoutMs(set: ScriptSet, need: string, seen = new Set<string>()): number {
    const n = set.manifest.scripts.find((s) => s.id === need);
    if (!n || seen.has(need)) return 0;
    seen.add(need);
    return (n.ready?.timeoutSec ?? 60) * 1000 + this.d.needSlackMs + (n.needs ?? []).reduce((sum, id) => sum + this.needTimeoutMs(set, id, seen), 0);
  }

  private ready(live: Live) {
    if (live.state.status !== 'running') return;
    live.state.status = 'ready';
    live.state.reachedReady = true;
    this.changed(live);
  }

  private signal(live: Live, sig: NodeJS.Signals) {
    const pid = live.child?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // already gone
      }
    }
  }

  private terminate(live: Live) {
    if (live.stopRequested) return;
    live.stopRequested = true;
    if (live.failReason) this.append(live, `[office] ${live.failReason}; stopping it\n`);
    if (!live.child) return this.finish(live, 'stopped'); // still waiting for what it needs: launch() sees it ended
    this.signal(live, 'SIGTERM');
    const kill = setTimeout(() => this.signal(live, 'SIGKILL'), this.d.killGraceMs);
    kill.unref();
    live.timers.push(kill);
  }

  private finish(live: Live, status: EnvRunStatus, exitCode?: number, note?: string) {
    if (this.live.get(live.key) !== live) return;
    for (const t of live.timers) clearTimeout(t);
    // What a start script forked goes with it; a setup may leave a daemon of its own.
    if (live.child && (live.stopRequested || live.script.kind === 'start')) this.signal(live, 'SIGKILL');
    if (note || live.failReason) this.append(live, `[office] ${live.failReason ?? note}\n`);
    live.state.status = status;
    live.state.endedAt = Date.now();
    if (exitCode !== undefined) live.state.exitCode = exitCode;
    delete live.state.pid;
    const key = live.key;
    this.live.delete(key);
    // Kept as the last run on disk; the live map no longer holds it.
    this.changed(live);
    try {
      live.req.after?.(status);
    } catch (e) {
      console.error(`agent-office: what follows a run of the environment failed: ${(e as Error).message}`);
    }
    // The setup of the next worktree in line starts now, so nobody sees the task without one in between.
    const next = this.queued.get(key)?.shift();
    if (!this.queued.get(key)?.length) this.queued.delete(key);
    if (next) {
      const r = this.run(next);
      if (typeof r === 'string') {
        if (next.runId) this.book.put(next.taskId, next.runId, { script: next.script, status: 'failed', workspace: next.workspace, endedAt: Date.now() });
        console.error(`agent-office: the queued ${next.script} of task #${next.taskId} didn't start: ${r}`);
        this.notify(this.tk(next.taskId));
      }
    }
  }
}
