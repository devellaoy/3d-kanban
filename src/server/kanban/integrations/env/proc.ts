// One script as a process: started in its own process group, its output handed on as it comes, the ready
// pattern looked for in it, and its end told once, when the output has ended too. Nothing here knows about
// tasks or runs (see runner.ts); the only process ever signalled is the one started here (its group).

import { spawn } from 'node:child_process';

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
}

export interface ScriptProcess {
  /** Undefined when the process could not be started (onEnd then says why). */
  pid?: number;
  /** The process has not exited. */
  running(): boolean;
  /** Signals the process group (the process alone when it has no group any more). */
  signal(sig: NodeJS.Signals): void;
}

/** How much of the output's end is kept to find a ready line that comes in pieces. */
const TAIL = 20_000;

export function startScript(o: ScriptProcessOpts): ScriptProcess {
  const child = spawn(o.file, [], { cwd: o.cwd, env: o.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let ended = false;
  let ready = !o.ready;
  let tail = '';
  const end = (e: Parameters<ScriptProcessOpts['onEnd']>[0]) => {
    if (ended) return;
    ended = true;
    o.onEnd(e);
  };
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
    signal: (sig) => {
      if (!child.pid) return;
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
