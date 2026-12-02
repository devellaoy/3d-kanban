// The kanban's settings (<officeData>/.agent-office/kanban-settings.json, versioned by schemaVersion)
// and its secrets (kanban-secrets.json, chmod 600). Every field is sanitised on the way in, from the
// file and from the browser alike, so what the engine reads is always complete and in range. The
// secrets never leave the server: the browser only ever gets secretStatus().

import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  ImplementPermission,
  PlanPermission,
  IssueSourceConfig,
  KanbanEffort,
  KanbanSettings,
  KanbanTool,
  PlanApproval,
  ProjectSettings,
  ReviewSettings,
  ReviewerSpec,
  SkillSelection,
  TaskOverrides,
} from '../../shared/kanban/types.js';
import { cleanFocus } from '../../shared/kanban/review.js';
import { KANBAN_EFFORTS, KANBAN_TOOLS, MAX_EXTRA_REVIEWERS, SKILL_PHASES } from '../../shared/kanban/types.js';
import { IMPLEMENT_PERMISSIONS, PLAN_PERMISSIONS } from '../../shared/kanban/permissions.js';
import { GH_REPO_RE, MODEL_RE, PROJECT_ID_RE, type KanbanSettingsPatch } from '../../shared/kanban/protocol.js';
import { SOURCE_ID_RE } from '../../shared/kanban/validate.js';
import { isKanbanPromptId } from '../../shared/kanban/prompts.js';
import { PROMPT_MAX } from '../../shared/prompts.js';
import { cleanProjectLanguage } from '../../shared/language.js';
import { JIRA_CONNECTION_ID_RE, cleanJiraSite, jiraSourcesProblem } from '../../shared/kanban/jira-connections.js';
import { AZURE_ORG_RE, AZURE_PROJECT_RE, WIQL_EXTRA_MAX, wiqlExtraProblem } from '../../shared/kanban/azure-boards.js';

export const SETTINGS_SCHEMA_VERSION = 2;
export const INSTRUCTIONS_MAX = 20_000;
export const MAX_ISSUE_SOURCES = 10;

export const DEFAULT_REVIEW: ReviewSettings = { tool: 'claude', rounds: 2, reReviewLastFix: false, sandbox: true };

export function defaultProjectSettings(): ProjectSettings {
  return { branchInstructions: '', generalInstructions: '', testingInstructions: '', prReviewInstructions: '', environmentInstructions: '', maxConcurrent: 2, issueSources: [], prompts: {}, skills: {} };
}

export function defaultKanbanSettings(): KanbanSettings {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    defaults: { tool: 'claude', usePlan: true, planApproval: 'auto', useReview: true, implementPermission: 'auto', planPermission: 'plan', uiTesting: true },
    review: { ...DEFAULT_REVIEW },
    autoResume: { enabled: true, maxAttempts: 5, maxWaitHours: 6 },
    archiveAfterDays: 30,
    idleCloseHours: 2,
    projects: {},
  };
}

// --- Sanitising -----------------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const int = (v: unknown, lo: number, hi: number, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
const oneOf = <T extends string>(v: unknown, all: readonly T[], fallback: T): T => (typeof v === 'string' && (all as readonly string[]).includes(v) ? (v as T) : fallback);
const optOneOf = <T extends string>(v: unknown, all: readonly T[]): T | undefined => (typeof v === 'string' && (all as readonly string[]).includes(v) ? (v as T) : undefined);
const text = (v: unknown, max: number, fallback = '') => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').slice(0, max) : fallback);
const model = (v: unknown) => (typeof v === 'string' && MODEL_RE.test(v) ? v : undefined);
const strings = (v: unknown, maxItems: number, maxLen: number, re?: RegExp) =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter((x) => x && x.length <= maxLen && (!re || re.test(x))))].slice(0, maxItems) : [];
const PLAN_APPROVALS: readonly PlanApproval[] = ['auto', 'manual'];

/** The additional reviewers in `raw`: rows with a valid tool, each with only its valid model and effort, at most MAX_EXTRA_REVIEWERS. */
export function sanitizeExtraReviewers(raw: unknown): ReviewerSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: ReviewerSpec[] = [];
  for (const row of raw) {
    const tool = isObj(row) ? optOneOf<KanbanTool>(row.tool, KANBAN_TOOLS) : undefined;
    if (!tool || !isObj(row)) continue;
    const spec: ReviewerSpec = { tool };
    const m = model(row.model);
    if (m) spec.model = m;
    const e = optOneOf<KanbanEffort>(row.effort, KANBAN_EFFORTS);
    if (e) spec.effort = e;
    const f = cleanFocus(row.focus);
    if (f) spec.focus = f;
    out.push(spec);
    if (out.length === MAX_EXTRA_REVIEWERS) break;
  }
  return out;
}

/** A complete review setting, from whatever came in, over `base`. */
export function sanitizeReview(raw: unknown, base: ReviewSettings = DEFAULT_REVIEW): ReviewSettings {
  const r = obj(raw);
  const out: ReviewSettings = {
    tool: oneOf<KanbanTool>(r.tool, KANBAN_TOOLS, base.tool),
    rounds: int(r.rounds, 1, 10, base.rounds),
    reReviewLastFix: bool(r.reReviewLastFix, base.reReviewLastFix),
    sandbox: bool(r.sandbox, base.sandbox),
  };
  const m = 'model' in r ? model(r.model) : base.model;
  if (m) out.model = m;
  const e = 'effort' in r ? optOneOf<KanbanEffort>(r.effort, KANBAN_EFFORTS) : base.effort;
  if (e) out.effort = e;
  const f = 'focus' in r ? cleanFocus(r.focus) : base.focus;
  if (f) out.focus = f;
  const extra = 'extra' in r ? sanitizeExtraReviewers(r.extra) : (base.extra ?? []);
  if (extra.length) out.extra = extra;
  return out;
}

/** Only the review fields that were given and are valid (a project's or a task's override). */
export function sanitizePartialReview(raw: unknown): Partial<ReviewSettings> | undefined {
  if (!isObj(raw)) return undefined;
  const out: Partial<ReviewSettings> = {};
  const tool = optOneOf<KanbanTool>(raw.tool, KANBAN_TOOLS);
  if (tool) out.tool = tool;
  const m = model(raw.model);
  if (m) out.model = m;
  const e = optOneOf<KanbanEffort>(raw.effort, KANBAN_EFFORTS);
  if (e) out.effort = e;
  if (typeof raw.rounds === 'number' && Number.isFinite(raw.rounds)) out.rounds = int(raw.rounds, 1, 10, 1);
  if (typeof raw.reReviewLastFix === 'boolean') out.reReviewLastFix = raw.reReviewLastFix;
  if (typeof raw.sandbox === 'boolean') out.sandbox = raw.sandbox;
  // An explicit focus, an empty one too, stands over the office's (every reader treats '' as no focus).
  if (typeof raw.focus === 'string') out.focus = cleanFocus(raw.focus) ?? '';
  // An explicit list, an empty one too, stands: a project can say "no additional reviewers" over the office's.
  if (Array.isArray(raw.extra)) out.extra = sanitizeExtraReviewers(raw.extra);
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeSkillSelection(raw: unknown): SkillSelection {
  const r = obj(raw);
  const out: SkillSelection = {};
  const name = /^[A-Za-z0-9][\w.:-]{0,99}$/;
  for (const phase of SKILL_PHASES) {
    const p = obj(r[phase]);
    const picked = Object.fromEntries(KANBAN_TOOLS.map((t) => [t, strings(p[t], 30, 100, name)] as const).filter(([, names]) => names.length));
    if (Object.keys(picked).length) out[phase] = picked;
  }
  return out;
}

let sourceSeq = 0;
const newSourceId = () => `src-${Date.now().toString(36)}-${(sourceSeq++).toString(36)}`;

/** One issue source, or undefined when it can't be one. */
export function sanitizeIssueSource(raw: unknown): IssueSourceConfig | undefined {
  if (!isObj(raw)) return undefined;
  const id = typeof raw.id === 'string' && SOURCE_ID_RE.test(raw.id) ? raw.id : newSourceId();
  const f = obj(raw.filters);
  const opt = (v: unknown, max = 200) => {
    const s = text(v, max).trim();
    return s || undefined;
  };
  const compact = <T extends object>(o: T): T => {
    for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined || (Array.isArray(o[k]) && !(o[k] as unknown[]).length)) delete o[k];
    return o;
  };
  switch (raw.kind) {
    case 'github-repo':
      return {
        id,
        kind: 'github-repo',
        repos: strings(raw.repos, 20, 201, GH_REPO_RE),
        filters: compact({ assignee: opt(f.assignee, 100), labels: strings(f.labels, 20, 100), state: optOneOf(f.state, ['open', 'closed', 'all'] as const) }),
      };
    case 'github-project': {
      const owner = opt(raw.owner, 100);
      const number = typeof raw.number === 'number' && Number.isSafeInteger(raw.number) && raw.number > 0 ? raw.number : undefined;
      if (!owner || !/^[A-Za-z0-9_.-]+$/.test(owner) || number === undefined) return undefined;
      return { id, kind: 'github-project', owner, number, filters: compact({ assignee: opt(f.assignee, 100), status: opt(f.status, 100), iteration: opt(f.iteration, 100) }) };
    }
    case 'jira': {
      const site = cleanJiraSite(opt(raw.site, 200));
      if (!site) return undefined;
      const connection = typeof raw.connection === 'string' && JIRA_CONNECTION_ID_RE.test(raw.connection) ? raw.connection : undefined;
      return {
        id,
        kind: 'jira',
        site,
        ...(connection ? { connection } : {}),
        projectKeys: strings(raw.projectKeys, 20, 50, /^[A-Z][A-Z0-9_]*$/),
        filters: compact({ assignee: opt(f.assignee, 100), epic: opt(f.epic, 100), labels: strings(f.labels, 20, 100), statusCategoryNot: strings(f.statusCategoryNot, 10, 50), jql: opt(f.jql, 2000) }),
      };
    }
    case 'azure-boards': {
      const org = opt(raw.org, 50);
      const project = opt(raw.project, 64);
      if (!org || !AZURE_ORG_RE.test(org) || !project || !AZURE_PROJECT_RE.test(project)) return undefined;
      const wiql = opt(f.wiql, WIQL_EXTRA_MAX + 1);
      if (wiql && wiqlExtraProblem(wiql)) return undefined;
      return {
        id,
        kind: 'azure-boards',
        org,
        project,
        filters: compact({ assignee: opt(f.assignee, 100), types: strings(f.types, 20, 100), areaPath: opt(f.areaPath, 400), closed: f.closed === true ? true : undefined, wiql }),
      };
    }
    default:
      return undefined;
  }
}

/** A complete project setting, from whatever came in, over `base`. */
export function sanitizeProjectSettings(raw: unknown, base: ProjectSettings = defaultProjectSettings()): ProjectSettings {
  const r = obj(raw);
  const out: ProjectSettings = {
    branchInstructions: 'branchInstructions' in r ? text(r.branchInstructions, INSTRUCTIONS_MAX) : base.branchInstructions,
    generalInstructions: 'generalInstructions' in r ? text(r.generalInstructions, INSTRUCTIONS_MAX) : base.generalInstructions,
    testingInstructions: 'testingInstructions' in r ? text(r.testingInstructions, INSTRUCTIONS_MAX) : base.testingInstructions,
    prReviewInstructions: 'prReviewInstructions' in r ? text(r.prReviewInstructions, INSTRUCTIONS_MAX) : base.prReviewInstructions,
    environmentInstructions: 'environmentInstructions' in r ? text(r.environmentInstructions, INSTRUCTIONS_MAX) : base.environmentInstructions,
    maxConcurrent: int(r.maxConcurrent, 1, 20, base.maxConcurrent),
    issueSources: 'issueSources' in r ? (Array.isArray(r.issueSources) ? r.issueSources : []).map(sanitizeIssueSource).filter((s): s is IssueSourceConfig => !!s).slice(0, MAX_ISSUE_SOURCES) : base.issueSources,
    prompts: 'prompts' in r ? sanitizePrompts(r.prompts) : base.prompts,
    skills: 'skills' in r ? sanitizeSkillSelection(r.skills) : base.skills,
  };
  const approval = 'planApproval' in r ? optOneOf(r.planApproval, PLAN_APPROVALS) : base.planApproval;
  if (approval) out.planApproval = approval;
  const permission = 'implementPermission' in r ? optOneOf(r.implementPermission, IMPLEMENT_PERMISSIONS) : base.implementPermission;
  if (permission) out.implementPermission = permission;
  const planPermission = 'planPermission' in r ? optOneOf(r.planPermission, PLAN_PERMISSIONS) : base.planPermission;
  if (planPermission) out.planPermission = planPermission;
  const ui = 'uiTesting' in r && typeof r.uiTesting === 'boolean' ? r.uiTesting : base.uiTesting;
  if (ui !== undefined) out.uiTesting = ui;
  // An invalid value keeps the earlier choice when a file is loaded; checking a request, and clearing (null), are setProject's.
  const lang = 'publicLanguage' in r ? cleanProjectLanguage(r.publicLanguage) ?? base.publicLanguage : base.publicLanguage;
  if (lang) out.publicLanguage = lang;
  const comment = 'commentLanguage' in r ? cleanProjectLanguage(r.commentLanguage) ?? base.commentLanguage : base.commentLanguage;
  if (comment) out.commentLanguage = comment;
  const review = 'review' in r ? sanitizePartialReview(r.review) : base.review;
  if (review) out.review = review;
  return out;
}

function sanitizePrompts(raw: unknown): Partial<Record<string, string>> {
  const out: Partial<Record<string, string>> = {};
  for (const [id, v] of Object.entries(obj(raw))) if (isKanbanPromptId(id) && typeof v === 'string') out[id] = v.replace(/\r\n?/g, '\n').slice(0, PROMPT_MAX);
  return out;
}

/** The whole settings file, from whatever was read (a missing or broken file is the defaults). */
export function sanitizeKanbanSettings(raw: unknown, base: KanbanSettings = defaultKanbanSettings()): KanbanSettings {
  const r = obj(raw);
  const d = obj(r.defaults);
  const a = obj(r.autoResume);
  const defaults: KanbanSettings['defaults'] = {
    tool: oneOf<KanbanTool>(d.tool, KANBAN_TOOLS, base.defaults.tool),
    usePlan: bool(d.usePlan, base.defaults.usePlan),
    planApproval: oneOf(d.planApproval, PLAN_APPROVALS, base.defaults.planApproval),
    useReview: bool(d.useReview, base.defaults.useReview),
    implementPermission: oneOf(d.implementPermission, IMPLEMENT_PERMISSIONS, base.defaults.implementPermission),
    planPermission: oneOf(d.planPermission, PLAN_PERMISSIONS, base.defaults.planPermission),
    uiTesting: bool(d.uiTesting, base.defaults.uiTesting),
  };
  const m = 'model' in d ? model(d.model) : base.defaults.model;
  if (m) defaults.model = m;
  const e = 'effort' in d ? optOneOf<KanbanEffort>(d.effort, KANBAN_EFFORTS) : base.defaults.effort;
  if (e) defaults.effort = e;
  const projects: Record<string, ProjectSettings> = {};
  const rawProjects = 'projects' in r ? obj(r.projects) : base.projects;
  for (const [id, p] of Object.entries(rawProjects)) if (PROJECT_ID_RE.test(id)) projects[id] = sanitizeProjectSettings(p);
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    defaults,
    review: sanitizeReview(r.review, base.review),
    autoResume: {
      enabled: bool(a.enabled, base.autoResume.enabled),
      maxAttempts: int(a.maxAttempts, 0, 50, base.autoResume.maxAttempts),
      maxWaitHours: int(a.maxWaitHours, 1, 168, base.autoResume.maxWaitHours),
    },
    archiveAfterDays: int(r.archiveAfterDays, 0, 3650, base.archiveAfterDays),
    idleCloseHours: int(r.idleCloseHours, 0, 168, base.idleCloseHours),
    projects,
  };
}

// --- The settings file ----------------------------------------------------------------------------

/** Writes a file whole or not at all: a crash mid-write never leaves half a settings file. */
export function writeAtomic(file: string, body: string, mode: number) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode });
  renameSync(tmp, file);
  chmodSync(file, mode);
}

export class KanbanSettingsStore {
  private settings: KanbanSettings;
  readonly file: string;

  constructor(
    dataDir: string,
    private onChange: (settings: KanbanSettings) => void = () => {},
  ) {
    this.file = path.join(dataDir, 'kanban-settings.json');
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      raw = undefined; // never saved, or unreadable: the defaults
    }
    this.settings = sanitizeKanbanSettings(raw);
    // Version 1 offices ran implement phases in bypass mode by default; the default is auto mode now. A file saved
    // before that (or with no version) moves to it once, and is written back at version 2, so a later explicit bypass stays.
    const stored = obj(raw).schemaVersion;
    if (raw && typeof raw === 'object' && !(typeof stored === 'number' && stored >= 2)) {
      if (this.settings.defaults.implementPermission === 'bypass') {
        this.settings.defaults.implementPermission = 'auto';
        console.log("agent-office: kanban settings moved to version 2: implement phases now run in Claude's auto mode by default, not bypass mode (Settings → Kanban → New tasks chooses it back)");
      }
      try {
        writeAtomic(this.file, `${JSON.stringify(this.settings, null, 2)}\n`, 0o600);
      } catch (err) {
        console.error(`agent-office: couldn't save the migrated kanban settings: ${(err as Error).message}`);
      }
    }
    // A file edited by hand (or from before the rule) may hold sources that can't sit together: it loads as it is, and says so.
    for (const [id, p] of Object.entries(this.settings.projects)) {
      const problem = jiraSourcesProblem(p.issueSources);
      if (problem) console.warn(`agent-office: the kanban project ${id}'s issue sources: ${problem}`);
    }
  }

  /** A copy of the settings as they stand. */
  get(): KanbanSettings {
    return structuredClone(this.settings);
  }

  /** Changes the office-wide settings (not the projects'). */
  set(patch: KanbanSettingsPatch): KanbanSettings {
    const p = obj(patch);
    const merged = {
      defaults: { ...this.settings.defaults, ...obj(p.defaults) },
      review: { ...this.settings.review, ...obj(p.review) },
      autoResume: { ...this.settings.autoResume, ...obj(p.autoResume) },
      archiveAfterDays: 'archiveAfterDays' in p ? p.archiveAfterDays : this.settings.archiveAfterDays,
      idleCloseHours: 'idleCloseHours' in p ? p.idleCloseHours : this.settings.idleCloseHours,
      projects: this.settings.projects,
    };
    // Fields set to null go back to their defaults (a model or effort cleared, say).
    for (const part of [merged.defaults, merged.review] as Obj[]) for (const k of Object.keys(part)) if (part[k] === null) delete part[k];
    this.settings = sanitizeKanbanSettings(merged, { ...defaultKanbanSettings(), projects: this.settings.projects });
    this.changed();
    return this.get();
  }

  /** A project's settings, the defaults for any it doesn't have. */
  project(id: string): ProjectSettings {
    return structuredClone(this.settings.projects[id] ?? defaultProjectSettings());
  }

  /** Changes some of a project's settings; a string is why not (a language that isn't one), and nothing is saved then. */
  setProject(id: string, patch: Partial<ProjectSettings>): ProjectSettings | string {
    if (!PROJECT_ID_RE.test(id)) throw new Error('Not a project id');
    for (const k of ['publicLanguage', 'commentLanguage'] as const) {
      const v = obj(patch)[k];
      if (v !== undefined && v !== null && cleanProjectLanguage(v) === undefined) return "That isn't a language name";
    }
    // A copy: the fields set to null (cleared) are dropped from it, and read from the patch after.
    const p = { ...obj(patch) };
    const cleared = new Set(Object.keys(p).filter((k) => p[k] === null));
    for (const k of cleared) delete p[k];
    const next = sanitizeProjectSettings(p, this.settings.projects[id] ?? defaultProjectSettings());
    if (cleared.has('review')) delete next.review;
    for (const k of ['publicLanguage', 'commentLanguage'] as const) if (cleared.has(k)) delete next[k];
    if (cleared.has('planApproval')) delete next.planApproval;
    if (cleared.has('implementPermission')) delete next.implementPermission;
    if (cleared.has('planPermission')) delete next.planPermission;
    if (cleared.has('uiTesting')) delete next.uiTesting;
    // Only a change of the sources is held to it: a project that loaded with a problem can still save its other settings.
    const clash = 'issueSources' in p ? jiraSourcesProblem(next.issueSources) : undefined;
    if (clash) return clash;
    this.settings.projects[id] = next;
    this.changed();
    return this.project(id);
  }

  /** A project's own text for a kanban prompt; null goes back to the office's. Returns why not, if not. */
  setProjectPrompt(id: string, promptId: string, text: string | null): string | undefined {
    if (!PROJECT_ID_RE.test(id)) return 'Not a project id';
    if (!isKanbanPromptId(promptId)) return 'Only kanban prompts can be overridden per project';
    const clean = text === null ? null : text.replace(/\r\n?/g, '\n').trim();
    if (clean !== null && clean.length > PROMPT_MAX) return `A prompt can be ${PROMPT_MAX.toLocaleString('en-US')} characters at most`;
    const p = (this.settings.projects[id] ??= defaultProjectSettings());
    if (clean === null) delete p.prompts[promptId];
    else p.prompts[promptId] = clean;
    this.changed();
    return undefined;
  }

  /** Forgets a project's settings (its floor was taken off for good). */
  removeProject(id: string) {
    if (!this.settings.projects[id]) return;
    delete this.settings.projects[id];
    this.changed();
  }

  /** The review setting that applies to a task: the office's, the project's over it, the task's over both. */
  effectiveReview(project: string, overrides?: TaskOverrides): ReviewSettings {
    const p = this.settings.projects[project]?.review ?? {};
    return sanitizeReview({ ...this.settings.review, ...p, ...(overrides?.review ?? {}) });
  }

  /** The plan approval that applies to a project's new tasks. */
  planApproval(project: string): PlanApproval {
    return this.settings.projects[project]?.planApproval ?? this.settings.defaults.planApproval;
  }

  /** How implement-like phases run for a task: the task's choice, the project's, else the office's. */
  implementPermission(project: string, overrides?: TaskOverrides): ImplementPermission {
    return overrides?.implementPermission ?? this.settings.projects[project]?.implementPermission ?? this.settings.defaults.implementPermission;
  }

  /** How the plan and the implement-like phases run for a task: the task's choice, the project's, else the office's. */
  launchPermissions(project: string, overrides?: TaskOverrides): { permission: ImplementPermission; planPermission: PlanPermission } {
    const p = this.settings.projects[project];
    const d = this.settings.defaults;
    return { permission: overrides?.implementPermission ?? p?.implementPermission ?? d.implementPermission, planPermission: overrides?.planPermission ?? p?.planPermission ?? d.planPermission };
  }

  /** Whether a task takes before/after UI images: the task's choice, the project's, else the office's. */
  uiTesting(project: string, overrides?: TaskOverrides): boolean {
    return overrides?.uiTesting ?? this.settings.projects[project]?.uiTesting ?? this.settings.defaults.uiTesting;
  }

  private changed() {
    try {
      writeAtomic(this.file, `${JSON.stringify(this.settings, null, 2)}\n`, 0o600);
    } catch (err) {
      console.error(`agent-office: couldn't save the kanban settings: ${(err as Error).message}`);
    }
    this.onChange(this.get());
  }
}
