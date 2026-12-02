// Runs a task's environment scripts: decides whether a run may start, joins one that is the same, queues a
// setup behind another, waits and stops. Every run is asynchronous: run() returns the state at once and
// callers poll (or wait with waitFor / waitRun). The process itself is proc.ts, what a run means for the
// task's environment is envstate.ts. Only processes this runner started are ever signalled (their group),
// never one found by name or port or by a pid read from a file.

import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { EnvRunState, EnvRunStatus, EnvScript } from '../../../../shared/kanban/env.js';
import { runChanged, runStarted, runStarting } from './envstate.js';
import { scriptCommand } from './interp.js';
import { startScript, type ScriptProcess, type ScriptProcessOpts } from './proc.js';
import { RunBook } from './runs.js';
import { contentHash, listTaskEnvIds, resetLog, trimLog, readTaskState, taskEnvDir, taskLogFile, updateTaskState, type ScriptSet, type StoredRun } from './store.js';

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
  /** The platform to act for and the runner of taskkill (see ScriptProcessOpts); tests force the Windows branch with them. */
  platform?: NodeJS.Platform;
  kill?: ScriptProcessOpts['kill'];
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
  /** The folders it works in besides `workspace`: each repository's worktree (wsDirs). Where a run is, is all of them together. */
  dirs?: string[];
  /**
   * Awaited once the run is `running` and before its script starts (the setup a start script needs, the apps a
   * cleanup stops first); a string it resolves to is why the run fails then. Only this run has it: the runs a
   * start script `needs` don't get it.
   */
  before?: () => Promise<string | undefined>;
  /** The run's id, when it already has one (a setup that was queued has had its id since it was queued). */
  runId?: string;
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
  /** The script's process, once it has been asked for. */
  proc?: ScriptProcess;
  state: StoredRun;
  stopRequested: boolean;
  /** Why the runner ended it, for the log. */
  failReason?: string;
  timers: NodeJS.Timeout[];
  logSize: number;
}

const idle = (): StoredRun => ({ status: 'idle' });

/** Where a run works: its folder AND each repository's (a workspace of several repositories has one folder whichever worktrees are in it). */
const dirsOf = (r: Pick<EnvRunRequest, 'workspace' | 'dirs'>): string[] => [...new Set([r.workspace, ...(r.dirs ?? [])])].sort();
const place = (r: Pick<EnvRunRequest, 'workspace' | 'dirs'>): string => dirsOf(r).join('\n');

/** A stored run as browsers and agents see it. */
const publicState = ({ pid: _pid, hash: _hash, dirs: _dirs, reachedReady: _ready, selfEnded: _self, cleaned: _cleaned, ...state }: StoredRun): EnvRunState => state;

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

  /** The task's environment is being given up: nothing starts for it until that is done. */
  setReleasing(taskId: number, on: boolean): void {
    if (on) this.releasing.add(taskId);
    else this.releasing.delete(taskId);
  }

  isReleasing(taskId: number): boolean {
    return this.releasing.has(taskId);
  }

  /** Whether anything of the task runs or waits to run. */
  busy(taskId: number): boolean {
    return [...this.live.values()].some((l) => l.req.taskId === taskId) || [...this.queued.keys()].some((k) => k.startsWith(`${taskId}:`));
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
    const live: Live = { runId, key, req, script, state: { status: 'running', startedAt: Date.now(), workspace: req.workspace, hash: contentHash(req.set), dirs: dirsOf(req), logSize: 0 }, stopRequested: false, timers: [], logSize: 0 };
    this.live.set(key, live);
    resetLog(taskLogFile(this.d.filesDir, req.taskId, script.id));
    this.book.own(req.taskId, script.id, runId);
    this.changed(live);
    void this.launch(live).catch((e) => this.finish(live, 'failed', undefined, (e as Error).message));
    return { ...this.state(req.taskId, script.id), runId, script: script.id };
  }

  /** Resolves when the script's state is one of `statuses` (at once if it is), or after `timeoutMs` with whatever it is then. */
  waitFor(taskId: number, script: string, statuses: readonly EnvRunStatus[], timeoutMs: number): Promise<EnvRunState> {
    return this.waitUntil(taskId, () => this.state(taskId, script), statuses, timeoutMs);
  }

  /** Resolves when the run `runId` has ended (with its final state; a queued run that a stop took away reads stopped), or after `timeoutMs` with whatever it is then. */
  waitRun(taskId: number, runId: string, timeoutMs: number): Promise<EnvRunState> {
    const now = (): EnvRunState => {
      const { script: _s, queued: _q, superseded: _u, ...state } = this.book.get(taskId, runId) ?? { script: '', status: 'stopped' as const, superseded: false };
      return state;
    };
    return this.waitUntil(taskId, now, DONE, timeoutMs);
  }

  /** Resolves with what `read` gives once its status is one of `statuses` (looked at now and at every change of the task), or after `timeoutMs` with whatever it is then. */
  private waitUntil(taskId: number, read: () => EnvRunState, statuses: readonly EnvRunStatus[], timeoutMs: number): Promise<EnvRunState> {
    return new Promise((resolve) => {
      const end = (s: EnvRunState) => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== entry);
        resolve(s);
      };
      const entry = {
        key: this.tk(taskId),
        fn: () => {
          const s = read();
          if (statuses.includes(s.status)) end(s);
        },
      };
      const timer = setTimeout(() => end(read()), timeoutMs);
      this.waiters.push(entry);
      entry.fn();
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

  /** Stops a running script: SIGTERM to its process group (on Windows its process tree is killed at once), SIGKILL after the grace period; what waits for it goes too. Returns its state. */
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

  /** Stops everything this runner started (the plugin stops, the office shuts down) and kills the groups (process trees on Windows) now. */
  stopEverything(): void {
    // Nothing waiting may start when a run ends, and nothing new starts.
    this.shutdown = true;
    for (const k of [...this.queued.keys()]) {
      this.dropQueued(k);
      this.notify(k.split(':')[0]);
    }
    for (const l of [...this.live.values()]) {
      l.stopRequested = true;
      l.proc?.signal('SIGKILL', { sync: true });
      if (!l.proc) this.finish(l, 'stopped');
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
    const setupIds = live.req.set.manifest.scripts.filter((s) => s.kind === 'setup').map((s) => s.id);
    updateTaskState(this.d.filesDir, live.req.taskId, (s) => runChanged(s, { script: live.script, state: live.state, workspace: live.req.workspace, setupIds }));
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

  /** The steps of a run, in order: what it waits for, what it needs, the marks its start leaves, its process. */
  private async launch(live: Live) {
    const { req, script } = live;
    const fail = (why: string) => this.finish(live, 'failed', undefined, why);
    if (req.before) {
      const why = await req.before();
      if (live.stopRequested) return;
      if (why) return fail(why);
    }
    // The scripts this one needs are started first and awaited.
    for (const need of script.needs ?? []) {
      this.append(live, `[office] waiting for ${need}\n`);
      // Without `before`: what it did (the setup) was done once, for this run.
      const r = this.run({ ...req, script: need, before: undefined });
      if (typeof r === 'string') return fail(r);
      // One that already runs elsewhere is other code than was asked for (a pull request's front end must not be told it is up on the target branch's API).
      const dep = this.live.get(this.key(req.taskId, need, 'start'));
      if (dep && place(dep.req) !== place(req)) return fail(`${need} is running from other folders (${dirsOf(dep.req).join(', ')}): stop it (office-tasks env stop ${need}) and run ${script.id} again`);
      const got = await this.waitFor(req.taskId, need, ['ready', 'ok', 'failed', 'stopped'], this.needTimeoutMs(req.set, need));
      if (live.stopRequested) return;
      // Only a dependency that is up counts (a start script never ends `ok`).
      if (got.status !== 'ready') return fail(`${need} didn't become ready (${got.status})`);
    }
    if (live.stopRequested) return;
    // A setup or an app started elsewhere than in its folder would do its work in the wrong place and may well report success.
    // Only a cleanup runs without its folder (it has to work when the worktree is gone already), in the task's environment folder.
    const there = existsSync(req.workspace);
    if (script.kind !== 'cleanup' && !there) return fail(`the folder ${req.workspace} isn't there: ${script.id} was not started`);
    // A script this platform can't run is refused BEFORE the environment is marked dirty: the mark freezes the task's scripts, and a
    // refused setup has made nothing, so regenerated scripts must still reach this task.
    const file = path.join(req.set.dir, script.file);
    const cmd = scriptCommand(file, this.d.platform);
    if (typeof cmd === 'string') return fail(`couldn't start ${script.file}: ${cmd}`);
    updateTaskState(this.d.filesDir, req.taskId, (s) => runStarting(s, script.kind, req.workspace, live.state.hash));
    const proc = startScript({
      file,
      cwd: there ? req.workspace : taskEnvDir(this.d.filesDir, req.taskId),
      env: { ...this.d.baseEnv(req.taskId), ...req.params },
      ...(script.kind === 'start' && script.ready ? { ready: new RegExp(script.ready.log) } : {}),
      drainMs: this.d.drainMs,
      platform: this.d.platform,
      kill: this.d.kill,
      // A run that was ended (a timeout, a stop) is not this process's to write for any more.
      onOutput: (text) => void (this.live.get(live.key) === live && this.append(live, text)),
      onReady: () => this.ready(live),
      onEnd: (end) => this.ended(live, end),
    });
    live.proc = proc;
    live.state.pid = proc.pid;
    // Its process runs (no pid: it could not be started, onEnd says why): from now the environment's variables and folder are this run's.
    if (proc.pid !== undefined) updateTaskState(this.d.filesDir, req.taskId, (s) => runStarted(s, req.workspace, req.params));
    this.changed(live);
    const after = (ms: number, fn: () => void) => void live.timers.push(setTimeout(fn, ms));
    const giveUp = (why: string) => {
      live.failReason = why;
      this.terminate(live);
    };
    if (script.kind !== 'start') after(this.d.runTimeoutMs, () => giveUp(`took longer than ${Math.round(this.d.runTimeoutMs / 60_000)} minutes`));
    else if (script.ready) after(script.ready.timeoutSec * 1000, () => live.state.status === 'running' && giveUp(`didn't become ready within ${script.ready!.timeoutSec} s`));
    else after(this.d.aliveMs, () => proc.running() && this.ready(live));
  }

  /** The script's process has ended (or never started): what that makes of the run. */
  private ended(live: Live, end: { code?: number; signal?: string; error?: string }) {
    const { script } = live;
    if (end.error) return this.finish(live, 'failed', undefined, `couldn't start ${script.file}: ${end.error}`);
    if (live.stopRequested) return this.finish(live, live.failReason ? 'failed' : 'stopped', end.code);
    const how = end.signal ? `ended by ${end.signal}` : undefined;
    if (script.kind !== 'start') return this.finish(live, end.code === 0 ? 'ok' : 'failed', end.code, how);
    // An app is meant to keep running. Ending before it was ready is a failure whatever the exit code (nobody saw it up, and a
    // `needs` must not accept it). After it was ready and not stopped by us it ended on its own: `failed` when it crashed
    // (non-zero or a signal), `stopped` when it exited 0; the publish gate takes neither for a passing run (selfEnded).
    if (!live.state.reachedReady) return this.finish(live, 'failed', end.code, `ended before it was ready${end.code === undefined ? '' : ` (exit ${end.code})`}${how ? `, ${how}` : ''}`);
    live.state.selfEnded = true;
    this.finish(live, end.code === 0 ? 'stopped' : 'failed', end.code, how);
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
    if (live.state.status !== 'running' || this.live.get(live.key) !== live) return;
    live.state.status = 'ready';
    live.state.reachedReady = true;
    this.changed(live);
  }

  private terminate(live: Live) {
    if (live.stopRequested) {
      // Windows: the stop (taskkill) may have failed and left the process running, so a new request signals it again; elsewhere the first one stands.
      if ((this.d.platform ?? process.platform) === 'win32' && live.proc?.running()) live.proc.signal('SIGTERM');
      return;
    }
    live.stopRequested = true;
    if (live.failReason) this.append(live, `[office] ${live.failReason}; stopping it\n`);
    if (!live.proc) return this.finish(live, 'stopped'); // still waiting for what it needs: launch() sees it ended
    live.proc.signal('SIGTERM');
    const kill = setTimeout(() => live.proc?.signal('SIGKILL'), this.d.killGraceMs);
    kill.unref();
    live.timers.push(kill);
  }

  private finish(live: Live, status: EnvRunStatus, exitCode?: number, note?: string) {
    if (this.live.get(live.key) !== live) return;
    for (const t of live.timers) clearTimeout(t);
    // What a start script forked goes with it; a setup may leave a daemon of its own.
    if (live.stopRequested || live.script.kind === 'start') live.proc?.signal('SIGKILL');
    if (note || live.failReason) this.append(live, `[office] ${live.failReason ?? note}\n`);
    live.state.status = status;
    live.state.endedAt = Date.now();
    if (exitCode !== undefined) live.state.exitCode = exitCode;
    delete live.state.pid;
    const key = live.key;
    this.live.delete(key);
    // Kept as the last run on disk; the live map no longer holds it.
    this.changed(live);
    // The setup of the next worktree in line starts now, so nobody sees the task without one in between.
    const next = this.queued.get(key)?.shift();
    if (!this.queued.get(key)?.length) this.queued.delete(key);
    if (!next) return;
    const r = this.run(next);
    if (typeof r !== 'string') return;
    if (next.runId) this.book.put(next.taskId, next.runId, { script: next.script, status: 'failed', workspace: next.workspace, endedAt: Date.now() });
    console.error(`agent-office: the queued ${next.script} of task #${next.taskId} didn't start: ${r}`);
    this.notify(this.tk(next.taskId));
  }
}
