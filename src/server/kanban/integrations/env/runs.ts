// The runs the runner has started, by id: each run's last state stays addressable by its run id (in memory, the
// latest few per task), so whoever started a run follows THAT run and not whatever the script's shared state says
// by then (another worktree's setup, a later run of the same script). A queued run has its id from the moment it
// is queued, with status `running` and `queued` set.

import type { EnvRunState } from '../../../../shared/kanban/env.js';

export interface RunInfo extends EnvRunState {
  script: string;
  /** Waiting for the setup of another worktree to end; it has no log of its own yet. */
  queued?: boolean;
}

/** How many runs of a task are remembered (the oldest ended ones go first) and how many tasks. */
const PER_TASK = 30;
const TASKS = 100;

export class RunBook {
  private byTask = new Map<number, Map<string, RunInfo>>();
  /** The run that owns each script's log file (the newest that started: it truncates the file). */
  private owner = new Map<string, string>();
  private seq = 0;

  /** A run id that is unique for this office's life and across restarts (time and a counter). */
  newId(): string {
    return `r${Date.now().toString(36)}${(++this.seq).toString(36)}`;
  }

  /** Records a run's present state (creates the entry on the first call). */
  put(taskId: number, runId: string, info: RunInfo): void {
    let m = this.byTask.get(taskId);
    if (!m) {
      m = new Map();
      this.byTask.set(taskId, m);
      // The oldest tasks go, but never one with a run that is still going: its run id must stay answerable however many tasks came after.
      for (const [old, runs] of this.byTask) {
        if (this.byTask.size <= TASKS) break;
        if (old !== taskId && ![...runs.values()].some((i) => i.status === 'running' || i.status === 'ready')) this.byTask.delete(old);
      }
    }
    m.set(runId, info);
    for (const [id, i] of m) {
      if (m.size <= PER_TASK) break;
      if (i.status !== 'running' && i.status !== 'ready') m.delete(id);
    }
  }

  /** Makes `runId` the owner of the script's log (it has just emptied the file). */
  own(taskId: number, script: string, runId: string): void {
    this.owner.set(`${taskId}:${script}`, runId);
  }

  /** A run's state; `superseded`: a later run has taken over its log file, so reading the log would show another run's. */
  get(taskId: number, runId: string): (RunInfo & { superseded: boolean }) | undefined {
    const i = this.byTask.get(taskId)?.get(runId);
    if (!i) return undefined;
    return { ...i, superseded: !i.queued && this.owner.get(`${taskId}:${i.script}`) !== runId };
  }

  /** The newest run of `script`, preferring one for `workspace`. */
  latest(taskId: number, script: string, workspace?: string): string | undefined {
    const mine = [...(this.byTask.get(taskId) ?? [])].reverse().filter(([, i]) => i.script === script);
    return (workspace ? mine.find(([, i]) => i.workspace === workspace) : undefined)?.[0] ?? mine[0]?.[0];
  }
}
