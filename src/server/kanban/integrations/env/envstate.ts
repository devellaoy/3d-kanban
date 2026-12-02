// What a run means for its task's environment (state.json): the ONE place its marks change, as plain
// functions on the state, so the rules can be read (and tested) in one go:
//
//   - a setup that is about to start makes the environment DIRTY (what it makes may exist from then on) and takes
//     the prepared mark of its own folder away until it has succeeded;
//   - a cleanup that is about to start takes every prepared mark away (it may undo something however it ends);
//   - only a cleanup that SUCCEEDS makes the environment clean again;
//   - the environment's variables and folder are those of the script whose process was started last, taken at that
//     moment (a run that only waited, was refused or could not be started has made nothing; one that ends claims nothing).
//
// While the environment is dirty the task's scripts are frozen (see EnvCore.scripts).

import type { EnvScript } from '../../../../shared/kanban/env.js';
import { dirsId, type StoredRun, type TaskEnvState } from './store.js';

/** Takes the prepared mark of `workspace` away, or of every workspace. */
function unprepare(s: TaskEnvState, workspace?: string): void {
  if (workspace === undefined) {
    s.prepared = [];
    s.preparedHash = {};
    s.preparedDirs = {};
    return;
  }
  s.prepared = s.prepared.filter((d) => d !== workspace);
  delete s.preparedHash?.[workspace];
  delete s.preparedDirs?.[workspace];
}

/** A script is about to be started in `workspace` (its process is not there yet). `hash`: the content hash of the script set it runs from. */
export function runStarting(s: TaskEnvState, kind: EnvScript['kind'], workspace: string, hash?: string): void {
  if (kind === 'cleanup') unprepare(s);
  if (kind === 'setup') {
    s.dirty = hash;
    unprepare(s, workspace);
  }
}

/** A script's process was started in `workspace` with the variables `params`: they are the environment's now, what its cleanup gets. */
export function runStarted(s: TaskEnvState, workspace: string, params: Record<string, string>): void {
  s.params = params;
  s.workspace = workspace;
  s.project ??= params.OFFICE_PROJECT_ID;
}

export interface RunRecord {
  script: Pick<EnvScript, 'id' | 'kind'>;
  /** With `dirs`: the folders it works in. */
  state: StoredRun;
  workspace: string;
  /** The ids of the setup scripts of the set it ran from. */
  setupIds: string[];
}

/** A run's state changed (it started, got ready, ended). */
export function runChanged(s: TaskEnvState, r: RunRecord): void {
  const { kind } = r.script;
  const { status } = r.state;
  s.runs[r.script.id] = { ...r.state };
  if (kind === 'setup' && status === 'ok') {
    if (!s.prepared.includes(r.workspace)) s.prepared.push(r.workspace);
    (s.preparedHash ??= {})[r.workspace] = r.state.hash ?? '';
    const dirs = r.state.dirs ?? [r.workspace];
    (s.preparedDirs ??= {})[r.workspace] = { dirs, id: dirsId(dirs) };
  }
  if (kind === 'cleanup' && status === 'ok') {
    unprepare(s);
    delete s.dirty;
    delete s.cleanupFailures;
    // The setup reads idle again; its run stays as the publish gate's evidence.
    for (const id of r.setupIds) if (s.runs[id]?.status === 'ok') s.runs[id].cleaned = true;
  }
  // Every cleanup that ended without succeeding counts, whoever asked for it: the settings list the environment by this count.
  if (kind === 'cleanup' && (status === 'failed' || status === 'stopped')) s.cleanupFailures = (s.cleanupFailures ?? 0) + 1;
}
