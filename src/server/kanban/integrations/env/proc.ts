// One script as a process: started in its own process group (on Windows: its process tree is ended with taskkill), its
// output handed on as it comes, the ready pattern looked for in it, and its end told once, when the output has ended too.
// Nothing here knows about tasks or runs (see runner.ts); the only process ever signalled is the one started here (its
// group, or its tree on Windows).

import { spawn, spawnSync } from 'node:child_process';
import { scriptCommand } from './interp.js';

export interface ScriptProcessOpts {
  file: string;
  cwd: string;
  env: Record<string, string>;
  /** The pattern in the output that says the app is up; `onReady` is called once when it is seen. */
  ready?: RegExp;
  /** How long after the exit the output is still waited for (something the script left running holds the pipes). */
  drainMs: number;
  onOutput(text: string): void;
  onReady(): void;
  /**
   * Called once: the process is gone and its output is read to the end (`close`), or `drainMs` after its exit when
   * something it left behind keeps the pipes open, or it could not be started (`error`).
   */
  onEnd(end: { code?: number; signal?: string; error?: string }): void;
  /** The platform to act for (default: this one). A test forces 'win32' to reach the Windows branch; the spawn itself is always native. */
  platform?: NodeJS.Platform;
  /**
   * Runs `taskkill` with these arguments (`sync`: wait for it). Default: really spawns it. A test injects its own. It calls
   * `failed(why)` when the tree was NOT ended (it could not be started, exited non-zero, timed out): the failure is then handled
   * the same way whoever ran taskkill (see signal()): logged, with the process left as it is.
   */
  kill?(args: string[], sync: boolean, failed: (why: string) => void): void;
}

export interface ScriptProcess {
  /** Undefined when the process could not be started (onEnd then says why). */
  pid?: number;
  /** The process has not exited. */
  running(): boolean;
  /**
   * Signals the process group (the process alone when it has no group any more). On Windows the signal's name does not matter: the
   * process tree is ended by force (`taskkill /T /F`), and only while the root process runs (a dead pid may be another process by
   * now). `sync`: wait for taskkill (the office is shutting down and would end before an unattached taskkill walked the tree).
   */
  signal(sig: NodeJS.Signals, opts?: { sync?: boolean }): void;
}

/** How much of the output's end is kept to find a ready line that comes in pieces. */
const TAIL = 20_000;

/** The real taskkill; `failed` is told why when the tree was not ended (not started, a non-zero exit, no answer within 5 s). */
const taskkill = (args: string[], sync: boolean, failed: (why: string) => void) => {
  if (sync) {
    const r = spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    if (r.error) failed(r.error.message);
    else if (r.status !== 0) failed(`taskkill exited with ${r.status ?? r.signal}`);
  } else {
    const c = spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
    c.on('error', (e) => failed(e.message));
    c.on('exit', (code, sig) => void (code !== 0 && failed(`taskkill exited with ${code ?? sig}`)));
    c.unref();
  }
};

export function startScript(o: ScriptProcessOpts): ScriptProcess {
  const platform = o.platform ?? process.platform;
  let ended = false;
  const end = (e: Parameters<ScriptProcessOpts['onEnd']>[0]) => {
    if (ended) return;
    ended = true;
    o.onEnd(e);
  };
  const cmd = scriptCommand(o.file, platform);
  if (typeof cmd === 'string') {
    // A guard for direct callers (the runner refuses such a script itself, before it marks anything): nothing is started, the refusal is told as an end that comes after the caller has the (pid-less) process.
    setImmediate(() => end({ error: cmd }));
    return { pid: undefined, running: () => false, signal: () => {} };
  }
  const child = spawn(cmd.cmd, cmd.args, { cwd: o.cwd, env: o.env, detached: platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = !o.ready;
  let tail = '';
  const onData = (b: Buffer) => {
    if (ended) return; // what a process it left behind prints is not this run's any more
    const text = b.toString('utf8');
    o.onOutput(text);
    if (ready) return;
    // The tail so far and ALL of the new piece are looked at, and only then is the tail cut: a ready line at the start of a long piece counts.
    const seen = tail + text;
    tail = seen.slice(-TAIL);
    if (o.ready!.test(seen)) {
      ready = true;
      o.onReady();
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.on('error', (e) => end({ error: e.message }));
  const how = (code: number | null, sig: NodeJS.Signals | null) => ({ ...(code === null ? {} : { code }), ...(sig ? { signal: sig } : {}) });
  child.on('close', (code, sig) => end(how(code, sig)));
  child.on('exit', (code, sig) => void setTimeout(() => end(how(code, sig)), o.drainMs).unref());
  return {
    pid: child.pid,
    running: () => child.pid !== undefined && child.exitCode === null && child.signalCode === null,
    signal: (sig, opts) => {
      if (!child.pid) return;
      if (platform === 'win32') {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const args = ['/pid', String(child.pid), '/T', '/F'];
        // A failed taskkill (or one that is not answered) is told in the log and nothing else is ended: ending the root process alone
        // (child.kill()) would leave the app under it running with no root left to find its tree by, so the root stays for a new
        // stop request. One that fails because the process ended meanwhile is no failure.
        const failed = (why: string) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          o.onOutput(`[office] stopping the process tree failed (${why}): it is still running; a new stop request tries again\n`);
        };
        return (o.kill ?? taskkill)(args, !!opts?.sync, failed);
      }
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          process.kill(child.pid, sig);
        } catch {
          // already gone
        }
      }
    },
  };
}
