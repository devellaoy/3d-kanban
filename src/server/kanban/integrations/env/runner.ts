// Runs a task's environment scripts: spawns the script file in its own process group with the task's
// variables, keeps its output in the task's log, and tells how it goes. Every run is asynchronous: run()
// returns the state at once and callers poll (or wait with waitFor). Only processes this runner started
// are ever signalled (their group), never one found by name or port; the one exception is recover(), which
// ends a process of the last office only when it is provably the one that office started.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { EnvRunState, EnvRunStatus, EnvScript } from '../../../../shared/kanban/env.js';
import { contentHash, listTaskEnvIds, readTaskState, taskEnvDir, taskLogFile, updateTaskState, type ScriptSet, type StoredRun } from './store.js';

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
   * cleanup stops first); a string it resolves to is why the run fails then.
   */
  before?: () => Promise<string | undefined>;
}

interface Live {
  req: EnvRunRequest;
  script: EnvScript;
  child?: ChildProcess;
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

/** Whether the process a run left behind is the one that run started (see recover). */
function ourProcess(r: StoredRun): boolean {
  if (process.platform === 'win32' || !r.pid || !r.spawnedAt) return false;
  let out: string;
  try {
    out = execFileSync('ps', ['-o', 'pgid=,etime=,command=', '-p', String(r.pid)], { encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C' } });
  } catch {
    return false; // no such process
  }
  const m = /^\s*(\d+)\s+(?:(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+))\s+(.*)$/m.exec(out);
  if (!m || Number(m[1]) !== r.pid) return false;
  if (r.file && m[6].includes(r.file)) return true;
  const age = ((Number(m[2] ?? 0) * 24 + Number(m[3] ?? 0)) * 60 + Number(m[4])) * 60 + Number(m[5]);
  return Math.abs(Date.now() - age * 1000 - r.spawnedAt) <= 3000;
}
const DONE: readonly EnvRunStatus[] = ['ok', 'failed', 'stopped'];

export class EnvRunner {
  private live = new Map<string, Live>();
  private waiters: { key: string; fn: () => void }[] = [];
  private readonly d: Required<Pick<EnvRunnerDeps, 'runTimeoutMs' | 'killGraceMs' | 'aliveMs' | 'logCapBytes'>> & EnvRunnerDeps;

  constructor(deps: EnvRunnerDeps) {
    this.d = { runTimeoutMs: 30 * 60_000, killGraceMs: 5000, aliveMs: 1000, logCapBytes: 2_000_000, ...deps };
  }

  private key = (taskId: number, script: string) => `${taskId}:${script}`;

  /** The state of a script of a task: the live run's, else what the last one left on disk. */
  state(taskId: number, script: string): EnvRunState {
    const { pid: _pid, hash: _hash, reachedReady: _ready, spawnedAt: _at, file: _file, cleaned, ...state } = this.lastRun(taskId, script) ?? idle();
    return cleaned ? idle() : state;
  }

  /** The last run of a script with its hash (of the script set it ran from) and pid: for a publish gate "this script succeeded with this content". */
  lastRun(taskId: number, script: string): StoredRun | undefined {
    return this.live.get(this.key(taskId, script))?.state ?? readTaskState(this.d.filesDir, taskId)?.runs[script];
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
   * task's environment folder must exist (allocateSlot).
   */
  run(req: EnvRunRequest): EnvRunState | string {
    const script = req.set.manifest.scripts.find((s) => s.id === req.script);
    if (!script) return `There's no script ${req.script}`;
    if (!existsSync(taskEnvDir(this.d.filesDir, req.taskId))) return `Task #${req.taskId} has no environment`;
    const key = this.key(req.taskId, script.id);
    const have = this.live.get(key);
    if (have) return this.state(req.taskId, script.id);
    const live: Live = { req, script, state: { status: 'running', startedAt: Date.now(), workspace: req.workspace, hash: contentHash(req.set), logSize: 0 }, stopRequested: false, timers: [], tail: '', logSize: 0 };
    this.live.set(key, live);
    const log = taskLogFile(this.d.filesDir, req.taskId, script.id);
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, '');
    this.changed(live);
    void this.launch(live).catch((e) => this.finish(live, 'failed', undefined, (e as Error).message));
    return this.state(req.taskId, script.id);
  }

  /** Resolves when the script's state is one of `statuses` (at once if it is), or after `timeoutMs` with whatever it is then. */
  waitFor(taskId: number, script: string, statuses: readonly EnvRunStatus[], timeoutMs: number): Promise<EnvRunState> {
    const key = this.key(taskId, script);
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

  /** Stops a running script: SIGTERM to its process group, SIGKILL after the grace period. Returns its state. */
  stop(taskId: number, script: string): EnvRunState {
    const live = this.live.get(this.key(taskId, script));
    if (live) this.terminate(live);
    return this.state(taskId, script);
  }

  /** Stops every running script of a task (only those `only` accepts, when given); resolves when they have all ended. */
  async stopAll(taskId: number, only?: (script: EnvScript) => boolean): Promise<void> {
    const mine = [...this.live.values()].filter((l) => l.req.taskId === taskId && (!only || only(l.script)));
    for (const l of mine) this.terminate(l);
    await Promise.all(mine.map((l) => this.waitFor(taskId, l.script.id, DONE, this.d.killGraceMs + 2000)));
  }

  /** Stops everything this runner started (the plugin stops, the office shuts down) and kills the groups now. */
  stopEverything(): void {
    for (const l of [...this.live.values()]) {
      l.stopRequested = true;
      this.signal(l, 'SIGKILL');
      if (!l.child) this.finish(l, 'stopped');
    }
  }

  /**
   * At the office's start: a run left `running` or `ready` on disk belongs to a process of the last office,
   * which may have outlived it. Such a process is ended (its group: SIGTERM, SIGKILL after the grace) only
   * when it is provably the one that run started: its pid is alive, it leads its own process group, and its
   * command line holds the script's path (a script that `exec`s the app doesn't: then the process must have
   * been started when the run says it spawned it). A pid that fails the test was reused by something else and
   * is left alone. The runs are marked stopped either way. Never by name or port; not on Windows.
   */
  recover(): void {
    for (const id of listTaskEnvIds(this.d.filesDir)) {
      const s = readTaskState(this.d.filesDir, id);
      if (!s || !Object.values(s.runs).some((r) => r.status === 'running' || r.status === 'ready')) continue;
      const orphans = Object.values(s.runs).filter((r) => (r.status === 'running' || r.status === 'ready') && r.pid && ourProcess(r)).map((r) => r.pid!);
      updateTaskState(this.d.filesDir, id, (st) => {
        for (const r of Object.values(st.runs)) {
          if (r.status !== 'running' && r.status !== 'ready') continue;
          r.status = 'stopped';
          r.endedAt = Date.now();
          delete r.pid;
        }
      });
      for (const pid of orphans) this.killGroup(pid);
    }
  }

  private killGroup(pid: number) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      return;
    }
    const kill = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }, this.d.killGraceMs);
    kill.unref();
  }

  // --- Inside ---------------------------------------------------------------------------------------

  private changed(live: Live) {
    live.state.logSize = live.logSize;
    updateTaskState(this.d.filesDir, live.req.taskId, (s) => {
      s.runs[live.script.id] = { ...live.state };
      s.params = live.req.params;
      s.workspace = live.req.workspace;
      if (live.script.kind === 'setup' && live.state.status === 'ok' && !s.prepared.includes(live.req.workspace)) s.prepared.push(live.req.workspace);
      // What setup made is gone: the next start script needs the setup again, and the setup reads idle (its run stays as evidence).
      if (live.script.kind === 'cleanup' && live.state.status === 'ok') {
        s.prepared = [];
        for (const sc of live.req.set.manifest.scripts) if (sc.kind === 'setup' && s.runs[sc.id]?.status === 'ok') s.runs[sc.id].cleaned = true;
      }
    });
    for (const w of [...this.waiters]) if (w.key === this.key(live.req.taskId, live.script.id)) w.fn();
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
      if (live.logSize > this.d.logCapBytes) {
        // Keeps the newest half.
        const keep = readFileSync(file).subarray(-Math.floor(this.d.logCapBytes / 2));
        writeFileSync(file, keep);
        live.logSize = keep.length;
      }
    } catch {
      // the task's folder is gone: nothing to log into
    }
  }

  private async launch(live: Live) {
    const { script, req } = live;
    if (req.before) {
      const why = await req.before();
      if (live.stopRequested) return;
      if (why) return this.finish(live, 'failed', undefined, why);
    }
    // The scripts this one needs are started first and awaited.
    for (const need of script.needs ?? []) {
      this.append(live, `[office] waiting for ${need}\n`);
      const r = this.run({ ...req, script: need });
      if (typeof r === 'string') return this.finish(live, 'failed', undefined, r);
      const got = await this.waitFor(req.taskId, need, ['ready', 'ok', 'failed', 'stopped'], this.needTimeoutMs(req.set, need));
      if (live.stopRequested) return;
      if (got.status !== 'ready' && got.status !== 'ok') return this.finish(live, 'failed', undefined, `${need} didn't become ready (${got.status})`);
    }
    if (live.stopRequested) return;
    const file = path.join(req.set.dir, script.file);
    const cwd = existsSync(req.workspace) ? req.workspace : taskEnvDir(this.d.filesDir, req.taskId);
    const child = spawn(file, [], { cwd, env: { ...this.d.baseEnv(req.taskId), ...req.params }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    live.child = child;
    live.state.pid = child.pid;
    live.state.spawnedAt = Date.now();
    live.state.file = file;
    this.changed(live);
    const onData = (b: Buffer) => {
      const t = b.toString('utf8');
      this.append(live, t);
      live.tail = (live.tail + t).slice(-20_000);
      if (live.state.status === 'running' && script.kind === 'start' && script.ready && new RegExp(script.ready.log).test(live.tail)) this.ready(live);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (e) => this.finish(live, 'failed', undefined, `couldn't start ${script.file}: ${e.message}`));
    child.on('exit', (code, sig) => {
      if (live.stopRequested) return this.finish(live, live.failReason ? 'failed' : 'stopped', code ?? undefined);
      this.finish(live, code === 0 ? 'ok' : 'failed', code ?? undefined, sig ? `ended by ${sig}` : undefined);
    });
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

  private needTimeoutMs(set: ScriptSet, need: string): number {
    const n = set.manifest.scripts.find((s) => s.id === need);
    return ((n?.ready?.timeoutSec ?? 60) + 5) * 1000;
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
    if (this.live.get(this.key(live.req.taskId, live.script.id)) !== live) return;
    for (const t of live.timers) clearTimeout(t);
    // What a start script forked goes with it; a setup may leave a daemon of its own.
    if (live.child && (live.stopRequested || live.script.kind === 'start')) this.signal(live, 'SIGKILL');
    if (note || live.failReason) this.append(live, `[office] ${live.failReason ?? note}\n`);
    live.state.status = status;
    live.state.endedAt = Date.now();
    if (exitCode !== undefined) live.state.exitCode = exitCode;
    delete live.state.pid;
    this.live.delete(this.key(live.req.taskId, live.script.id));
    // Kept as the last run on disk; the live map no longer holds it.
    this.changed(live);
  }
}
