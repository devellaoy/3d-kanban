// A project's environment and run instructions turned into scripts (server/kanban/integrations/env):
// the manifest that describes the scripts, what a task's environment looks like to the browser and the agent,
// and the WebSocket messages around it. protocol.ts joins the messages into the kanban's unions.

import { bad, id, project, type Obj, type Req } from './validate.js';

// --- The manifest (`env.json`) --------------------------------------------------------------------

export const ENV_SCRIPT_KINDS = ['setup', 'start', 'cleanup'] as const;
export type EnvScriptKind = (typeof ENV_SCRIPT_KINDS)[number];

export const ENV_SCRIPT_ID_RE = /^[a-z0-9][a-z0-9-]{0,29}$/;
export const ENV_LIMITS = { scripts: 20, label: 80, fileBytes: 200_000, readyLog: 300, url: 300, infoItems: 50, infoLabel: 80, infoValue: 2000 } as const;

export interface EnvScript {
  id: string;
  kind: EnvScriptKind;
  /** A bare file name in the scripts folder (no path). */
  file: string;
  label: string;
  /** Required for a `start` script: it is ready once its output matches `log` (a regular expression), or fails after `timeoutSec`. */
  ready?: { log: string; timeoutSec: number };
  /** Where the app can be opened; may use the OFFICE_* variables written as ${NAME}. */
  url?: string;
  /** Ids of `start` scripts that must be ready first. */
  needs?: string[];
}

export interface EnvManifest {
  version: 1;
  scripts: EnvScript[];
}

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** Validates a manifest strictly. The manifest, or why it is refused. */
export function parseEnvManifest(raw: unknown): EnvManifest | string {
  try {
    return parseManifest(raw);
  } catch (e) {
    return (e as Error).message;
  }
}

function parseManifest(raw: unknown): EnvManifest {
  if (!isObj(raw)) return bad('The manifest must be an object');
  if (raw.version !== 1) bad('The manifest version must be 1');
  if (!Array.isArray(raw.scripts) || !raw.scripts.length) bad('The manifest needs a list of scripts');
  const list = raw.scripts as unknown[];
  if (list.length > ENV_LIMITS.scripts) bad(`At most ${ENV_LIMITS.scripts} scripts`);
  const scripts: EnvScript[] = [];
  for (const [i, s] of list.entries()) {
    if (!isObj(s)) return bad(`Script ${i + 1} must be an object`);
    const sid = s.id;
    if (typeof sid !== 'string' || !ENV_SCRIPT_ID_RE.test(sid)) bad(`Script ${i + 1}: id must match ${ENV_SCRIPT_ID_RE}`);
    const at = `Script ${sid as string}`;
    if (scripts.some((x) => x.id === sid)) bad(`${at}: the id is used twice`);
    const kind = s.kind;
    if (typeof kind !== 'string' || !(ENV_SCRIPT_KINDS as readonly string[]).includes(kind)) bad(`${at}: kind must be one of ${ENV_SCRIPT_KINDS.join(', ')}`);
    const file = s.file;
    if (typeof file !== 'string' || !file || file.length > 100 || /[\\/\0]/.test(file) || file.includes('..') || file.startsWith('.')) bad(`${at}: file must be a bare file name`);
    if (typeof s.label !== 'string' || !s.label.trim() || s.label.length > ENV_LIMITS.label) bad(`${at}: label must be 1 to ${ENV_LIMITS.label} characters`);
    const out: EnvScript = { id: sid as string, kind: kind as EnvScriptKind, file: file as string, label: s.label as string };
    if (kind === 'start' && s.ready === undefined) bad(`${at}: a start script needs ready (the log line that shows the app is up): without it nobody can tell the test saw the app come up`);
    if (s.ready !== undefined) {
      if (kind !== 'start') bad(`${at}: only a start script has ready`);
      const r = s.ready as Obj;
      if (!isObj(s.ready) || typeof r.log !== 'string' || !r.log || r.log.length > ENV_LIMITS.readyLog) bad(`${at}: ready.log must be a pattern`);
      try {
        new RegExp(r.log as string);
      } catch {
        bad(`${at}: ready.log isn't a valid regular expression`);
      }
      if (!Number.isInteger(r.timeoutSec) || (r.timeoutSec as number) < 1 || (r.timeoutSec as number) > 1800) bad(`${at}: ready.timeoutSec must be a whole number from 1 to 1800`);
      out.ready = { log: r.log as string, timeoutSec: r.timeoutSec as number };
    }
    if (s.url !== undefined) {
      if (typeof s.url !== 'string' || s.url.length > ENV_LIMITS.url) bad(`${at}: url must be text`);
      out.url = s.url as string;
    }
    if (s.needs !== undefined) {
      if (kind !== 'start') bad(`${at}: only a start script has needs`);
      if (!Array.isArray(s.needs) || s.needs.some((n) => typeof n !== 'string')) bad(`${at}: needs must be a list of script ids`);
      out.needs = [...new Set(s.needs as string[])];
    }
    scripts.push(out);
  }
  for (const k of ['setup', 'cleanup'] as const) {
    if (scripts.filter((s) => s.kind === k).length !== 1) bad(`The manifest needs exactly one ${k} script`);
  }
  const byId = new Map(scripts.map((s) => [s.id, s]));
  for (const s of scripts) {
    for (const n of s.needs ?? []) {
      if (byId.get(n)?.kind !== 'start') bad(`Script ${s.id}: needs ${n}, which isn't a start script`);
    }
  }
  // No cycles: walk the needs of each script.
  const walk = (sid: string, path: string[]) => {
    if (path.includes(sid)) bad(`Scripts need each other in a circle: ${[...path, sid].join(' -> ')}`);
    for (const n of byId.get(sid)?.needs ?? []) walk(n, [...path, sid]);
  };
  for (const s of scripts) walk(s.id, []);
  return { version: 1, scripts };
}

// --- What the browser and the agent see -----------------------------------------------------------

export type EnvRunStatus = 'idle' | 'running' | 'ready' | 'ok' | 'failed' | 'stopped';

export interface EnvRunState {
  status: EnvRunStatus;
  exitCode?: number;
  startedAt?: number;
  endedAt?: number;
  /** The folder it runs (ran) from. */
  workspace?: string;
  /** The bytes in its log. */
  logSize?: number;
}

export interface EnvInfoItem {
  label: string;
  value: string;
  /** Shown masked. */
  secret?: boolean;
}

export interface TaskEnvView {
  taskId: number;
  /** The number that shifts the ports (OFFICE_ENV_SLOT); 0 when none is allocated yet. */
  slot: number;
  key: string;
  /** The workspace the apps run from (or last did). */
  workspace?: string;
  /** The worktrees setup has run for. */
  prepared: string[];
  scripts: (EnvScript & { run: EnvRunState })[];
  info: EnvInfoItem[];
  /** The non-secret OFFICE_* variables. */
  params: Record<string, string>;
  /** The state of the cleanup script: `running` is "a cleanup is running". */
  cleanup: EnvRunState;
  /** Cleanups of this environment that failed since one last succeeded (0: none); the environment is kept until one succeeds or a user releases it. */
  cleanupFailures: number;
  /** The project's published scripts differ from this task's snapshot: they take effect on the next explicit Run of the setup (the snapshot is frozen while the environment may exist). */
  scriptsNewer: boolean;
  /** The task has somewhere to run its scripts now (its workspace, a folder project's folder, where its environment last ran while that folder is there, or the worktrees a pull-request review kept). */
  runnable?: boolean;
  /** The absolute folder a script started now runs in (the workspace's root: of a workspace of several repositories the folder holding them); set exactly when `runnable` is. A pull-request review's task shows it: the code it runs is the review-time head, not a later push. */
  runsIn?: string;
  /** The task has ended (done, archived, or in To do without a workspace): nothing but the cleanup of an environment it still has can be run. */
  ended?: boolean;
}

export type ProjectEnvState = 'none' | 'generating' | 'ready' | 'stale' | 'failed';

export interface ProjectEnvStatus {
  status: ProjectEnvState;
  genTaskId?: number;
  scripts: { id: string; label: string; kind: EnvScriptKind }[];
  updatedAt?: number;
  /** The generator suggested cleaner instructions, waiting for the admin. */
  hasProposal: boolean;
  /**
   * This project's task environments whose cleanup failed and that are kept for it: Retry is `kanban.env.cleanup {task}`,
   * Release is `kanban.env.release {task}`. `removed`: the task's row is gone.
   */
  leftovers: { taskId: number; failures: number; removed: boolean }[];
}

/** Suggested instruction texts with the steps the scripts now cover taken out. */
export interface EnvProposal {
  general?: string;
  testing?: string;
  prReview?: string;
  repos?: Record<string, string>;
}

// --- WebSocket messages ---------------------------------------------------------------------------

export type EnvClientMsg =
  /** A task's environment; answered with kanban.env. */
  | Req<{ t: 'kanban.env.get'; task: number }>
  /**
   * Starts a script (async; answered with kanban.env at once).
   * A task whose row is gone can't run anything here (its kept environment's cleanup is `kanban.env.cleanup`).
   */
  | Req<{ t: 'kanban.env.run'; task: number; script: string }>
  /**
   * Runs the cleanup of the task's OWN snapshot of the scripts (whatever the project's scripts are now, or whether it has any) with the
   * environment's variables: for a live task like Run on its cleanup, for an ended task through the lifecycle (the environment is
   * removed when it succeeds), and for a task whose row is gone but whose environment is kept (answered with kanban.ok; the result is
   * pushed as kanban.envProject). Otherwise answered with kanban.env at once.
   */
  | Req<{ t: 'kanban.env.cleanup'; task: number }>
  /**
   * Admins: stops the task's apps, removes its environment folder and frees its slot WITHOUT running the cleanup (what is left
   * must be removed by hand). Works whether or not the task still exists; answered with kanban.ok, and kanban.env (when the task exists) and kanban.envProject are pushed.
   */
  | Req<{ t: 'kanban.env.release'; task: number }>
  /** Stops a running start script; answered with kanban.env. */
  | Req<{ t: 'kanban.env.stop'; task: number; script: string }>
  /** The script's log from byte `from`; answered with kanban.envLog. */
  | Req<{ t: 'kanban.env.log'; task: number; script: string; from: number }>
  /** Admins: makes the scripts from the project's instructions again; answered with kanban.envProject. */
  | Req<{ t: 'kanban.env.generate'; project: string }>
  /** The project's script status; answered with kanban.envProject. */
  | Req<{ t: 'kanban.env.project.get'; project: string }>
  /** Admins: the generator's suggested instruction texts; answered with kanban.envProposal. */
  | Req<{ t: 'kanban.env.proposal.get'; project: string }>
  /** Admins: drops the suggestion; answered with kanban.ok. */
  | Req<{ t: 'kanban.env.proposal.dismiss'; project: string }>;

export type EnvServerMsg =
  /** A task's environment (also the answer to get, run and stop, and pushed at every change). */
  | { t: 'kanban.env'; rid?: string; taskId: number; view: TaskEnvView }
  /** A piece of a log: from the asked offset to `next`; `size` is the whole log's. */
  | { t: 'kanban.envLog'; rid?: string; text: string; next: number; size: number }
  | { t: 'kanban.envProject'; rid?: string; project: string; status: ProjectEnvStatus }
  /** `current` holds the present texts of the fields the proposal covers. */
  | { t: 'kanban.envProposal'; rid?: string; proposal: EnvProposal | null; current: EnvProposal };

export const ENV_CLIENT_TYPE_LIST: Readonly<Record<EnvClientMsg['t'], true>> = {
  'kanban.env.get': true,
  'kanban.env.run': true,
  'kanban.env.cleanup': true,
  'kanban.env.release': true,
  'kanban.env.stop': true,
  'kanban.env.log': true,
  'kanban.env.generate': true,
  'kanban.env.project.get': true,
  'kanban.env.proposal.get': true,
  'kanban.env.proposal.dismiss': true,
};

type Bare<T> = T extends unknown ? Omit<T, 'rid'> : never;

function scriptId(v: unknown): string {
  if (typeof v !== 'string' || !ENV_SCRIPT_ID_RE.test(v)) bad('script must be a script id');
  return v as string;
}

export function parseEnvMsg(t: EnvClientMsg['t'], r: Obj): Bare<EnvClientMsg> {
  switch (t) {
    case 'kanban.env.get':
    case 'kanban.env.cleanup':
    case 'kanban.env.release':
      return { t, task: id(r.task, 'task') };
    case 'kanban.env.run':
    case 'kanban.env.stop':
      return { t, task: id(r.task, 'task'), script: scriptId(r.script) };
    case 'kanban.env.log': {
      const from = r.from === undefined ? 0 : r.from;
      if (!Number.isSafeInteger(from) || (from as number) < 0) bad('from must be a byte offset');
      return { t, task: id(r.task, 'task'), script: scriptId(r.script), from: from as number };
    }
    case 'kanban.env.generate':
    case 'kanban.env.project.get':
    case 'kanban.env.proposal.get':
    case 'kanban.env.proposal.dismiss':
      return { t, project: project(r.project) };
    default:
      return bad(`Unknown kanban message ${t as string}`);
  }
}
