// A task's Environment tab: the scripts the office made from the project's environment and run
// instructions (a row each: its state, Run and Stop, an app's address once it is ready, the folder it runs
// from and its log; over the rows the folder a run started now is in), the test info the environment wrote
// down (logins and addresses; a secret stays masked until Show) and the variables of the last run. Read with kanban.env.get and kept current by the office's
// kanban.env; a log is only read while it is open and the tab is on the page (kanban.env.log from where the
// last answer ended, every two seconds). A cleanup that failed keeps the environment: a notice on top says how
// often it failed, with Run again and, for admins, Release without cleanup (envrelease.ts). What each state
// reads as is envmodel.ts's.
//
// The tab keeps its host across the task view's redraws; `shown` says whether the task has the tab at all
// (its project has scripts, or the task an environment), so a project without them looks as it always did.

import './env.css';
import type { EnvInfoItem, EnvScript, TaskEnvView } from '../../shared/kanban/env.js';
import type { KanbanServerMsg } from '../../shared/kanban/protocol.js';
import { h, toast } from '../ui/dom';
import { icon, type IconName } from '../ui/icons';
import { banner, btn } from '../ui/kit';
import { confirmDialog } from '../ui/prompt';
import { visiting } from '../multiplayer/visit';
import type { KanbanApi } from './api';
import { cleanupFailedTitle, envTabShown, envUrl, kindName, maskOf, runActions, runLabel, SCRIPTS_NEWER_NOTE, shortDir, type EnvTone } from './envmodel';
import { askRelease, closeBehind } from './envrelease';
import { kstore } from './store';
import { run } from './ui';

type EnvMsg = Extract<KanbanServerMsg, { t: 'kanban.env' }>;
type LogMsg = Extract<KanbanServerMsg, { t: 'kanban.envLog' }>;
type Script = TaskEnvView['scripts'][number];

export interface TaskEnv {
  host: HTMLElement;
  /** Whether the task has an Environment tab (false until the office said so). */
  readonly shown: boolean;
  /** Reads the environment again. */
  refresh(): void;
  destroy(): void;
}

/** How often an open log asks for more. */
const LOG_POLL_MS = 2000;
/** The most of a log the page keeps (the oldest part goes). */
const LOG_KEEP = 400_000;

const KIND_ICON: Record<EnvScript['kind'], IconName> = { setup: 'wrench', start: 'play', cleanup: 'trash-2' };
const TONE_PILL: Record<EnvTone, string> = { none: 'todo', busy: 'in_progress', ok: 'done', warn: 'waiting', bad: 'env-bad' };

/** An open log: its box (kept across redraws, with its scroll), how far it has read and the run it reads. */
interface OpenLog {
  pre: HTMLPreElement;
  next: number;
  startedAt: number | undefined;
  asking: boolean;
}

/**
 * `onShown` hears when the task gains or loses the tab; `hasWorkspace` says whether the task has a
 * workspace now (before that only the note stands in for the Run buttons' use).
 */
export function mountTaskEnv(api: Pick<KanbanApi, 'request' | 'on'>, taskId: number, onShown: () => void, hasWorkspace: () => boolean): TaskEnv {
  const host = h('div.kb-tv-env');
  let view: TaskEnvView | null = null;
  let error = '';
  let dead = false;
  let seq = 0;
  let paramsOpen = false;
  const logs = new Map<string, OpenLog>();
  const revealed = new Set<string>();
  const canRun = !visiting();

  const take = (next: TaskEnvView) => {
    const was = envTabShown(view);
    view = next;
    error = '';
    // A script that started again writes a new log from its first byte.
    for (const [id, log] of logs) {
      const s = next.scripts.find((x) => x.id === id);
      if (!s) logs.delete(id);
      else if (s.run.startedAt !== log.startedAt) {
        log.startedAt = s.run.startedAt;
        log.next = 0;
        log.pre.textContent = '';
      }
    }
    draw();
    if (envTabShown(view) !== was) onShown();
    void pollLogs();
  };

  const refresh = async () => {
    if (dead) return;
    const mine = ++seq;
    try {
      const m = await api.request<EnvMsg>({ t: 'kanban.env.get', task: taskId });
      if (!dead && mine === seq) take(m.view);
    } catch (err) {
      if (dead || mine !== seq) return;
      error = (err as Error).message || 'The environment could not be read';
      draw();
    }
  };

  // --- Logs ---------------------------------------------------------------------------------------

  const readLog = async (id: string, log: OpenLog) => {
    if (log.asking) return;
    log.asking = true;
    try {
      // Until the log has no more: an answer carries at most 64 kB.
      for (let i = 0; i < 40 && !dead && logs.get(id) === log && host.isConnected; i++) {
        const from = log.next;
        const m = await api.request<LogMsg>({ t: 'kanban.env.log', task: taskId, script: id, from });
        if (dead || logs.get(id) !== log || log.next !== from) return;
        // The log is shorter than what was read: it started over.
        if (m.next < from) log.pre.textContent = '';
        if (m.text) {
          const atEnd = log.pre.scrollHeight - log.pre.scrollTop - log.pre.clientHeight < 24;
          const all = (log.pre.textContent ?? '') + m.text;
          log.pre.textContent = all.length > LOG_KEEP ? all.slice(-LOG_KEEP) : all;
          if (atEnd) log.pre.scrollTop = log.pre.scrollHeight;
        }
        log.next = m.next;
        log.pre.classList.toggle('empty', !log.pre.textContent);
        if (m.next >= m.size) return;
      }
    } catch {
      // The next round asks again.
    } finally {
      log.asking = false;
    }
  };
  const pollLogs = async () => {
    if (dead || !host.isConnected) return;
    await Promise.all([...logs].map(([id, log]) => readLog(id, log)));
  };
  const timer = setInterval(() => void (logs.size && pollLogs()), LOG_POLL_MS);

  const toggleLog = (s: Script) => {
    if (logs.has(s.id)) logs.delete(s.id);
    else {
      const pre = h('pre.kb-env-log.empty', { tabindex: '0', role: 'log', 'aria-label': `The log of ${s.label}`, 'data-empty': 'Nothing in the log yet' }) as HTMLPreElement;
      logs.set(s.id, { pre, next: 0, startedAt: s.run.startedAt, asking: false });
    }
    draw();
    void pollLogs();
  };

  // --- Actions ------------------------------------------------------------------------------------

  const send = (t: 'kanban.env.run' | 'kanban.env.stop' | 'kanban.env.cleanup', s: Script, button?: HTMLButtonElement) =>
    void run(() => api.request<EnvMsg>(t === 'kanban.env.cleanup' ? { t, task: taskId } : { t, task: taskId, script: s.id }), button).then((m) => m && !dead && take(m.view));

  const start = (s: Script, button?: HTMLButtonElement) => {
    // A failed cleanup is tried again by task number: the office finds the cleanup of this task's own snapshot.
    if (s.kind === 'cleanup' && s.run.status === 'failed') return send('kanban.env.cleanup', s, button);
    if (s.kind !== 'cleanup') return send('kanban.env.run', s, button);
    confirmDialog(
      'Clean up the environment?',
      'The task’s apps are stopped and the cleanup script removes what the setup made for this task (its databases, files and the like). The task and its code stay. Run the setup again to use the environment after this.',
      'Clean up',
      () => send('kanban.env.run', s),
      { id: `#${taskId}`, icon: 'trash-2', onDismiss: closeBehind },
    );
  };

  const copy = (item: EnvInfoItem) => {
    const failed = () => toast('Couldn’t copy: show the value and copy it by hand', 'warn');
    if (!navigator.clipboard?.writeText) return failed();
    navigator.clipboard.writeText(item.value).then(() => toast(`Copied ${item.label}`), failed);
  };

  // --- Drawing ------------------------------------------------------------------------------------

  const row = (v: TaskEnvView, s: Script, ready: boolean): HTMLElement => {
    const state = runLabel(s.kind, s.run);
    const cleaning = v.cleanup.status === 'running';
    const can = runActions(s.kind, s.run, cleaning);
    const url = s.kind === 'start' ? envUrl(s.url, v.params) : '';
    const meta: (Node | string)[] = [];
    if (s.run.workspace) meta.push(h('span', { title: `Runs from ${s.run.workspace}` }, icon('folder', { size: 13 }), shortDir(s.run.workspace)));
    if (url) meta.push(h('span.kb-env-url', {}, icon('globe', { size: 13 }), url));
    if (s.needs?.length) meta.push(h('span', {}, `Starts after ${s.needs.join(', ')}`));
    const tools: HTMLElement[] = [];
    if (url && s.run.status === 'ready') tools.push(h('a.btn.secondary.sm', { href: url, target: '_blank', rel: 'noopener noreferrer', title: `Open ${url} in a new tab`, 'data-focus': `env-open-${s.id}` }, icon('external-link', { size: 16 }), 'Open'));
    if (canRun && can.stop) {
      const stop = btn('Stop', { kind: 'secondary', size: 'sm', icon: 'square', attrs: { 'data-focus': `env-stop-${s.id}`, title: `Stop ${s.label}` } });
      stop.addEventListener('click', () => send('kanban.env.stop', s, stop));
      tools.push(stop);
    }
    if (canRun) {
      const go = btn(s.kind === 'start' && s.run.status !== 'idle' && can.run ? 'Run again' : 'Run', { kind: 'secondary', size: 'sm', icon: 'play', attrs: { 'data-focus': `env-run-${s.id}` } });
      // A task that has ended runs nothing new: only the cleanup of an environment it still has.
      const over = !!v.ended && !(s.kind === 'cleanup' && v.slot > 0);
      go.disabled = !can.run || !ready || over;
      go.title = over ? 'The task has ended: nothing new is run for it' : !ready ? 'The task has no workspace yet: start the task first' : cleaning && s.kind !== 'cleanup' ? 'The cleanup is running: this can be run when it has ended' : !can.run ? `${s.label} is running` : s.kind === 'cleanup' ? 'Stop the apps and run the cleanup script (asks first)' : s.kind === 'start' ? `Start ${s.label}; the setup runs first when this folder isn’t set up` : 'Run the setup script in the task’s workspace';
      go.addEventListener('click', () => start(s, go));
      tools.push(go);
    }
    const open = logs.get(s.id);
    const log = btn('Log', { kind: 'quiet', size: 'sm', icon: open ? 'chevron-up' : 'chevron-down', attrs: { 'data-focus': `env-log-${s.id}`, 'aria-expanded': String(!!open), title: open ? 'Hide the log' : 'Show what the script printed' } });
    log.addEventListener('click', () => toggleLog(s));
    tools.push(log);
    const failed = s.run.status === 'failed';
    const note = failed && s.kind === 'setup' ? h('p.kb-env-note', { role: 'alert' }, icon('triangle-alert', { size: 14 }), `The setup failed${s.run.exitCode === undefined ? '' : ` with exit code ${s.run.exitCode}`}: the environment isn’t ready. Open its log, fix what it names and run it again.`) : null;
    const newer = v.scriptsNewer && s.kind === 'setup' ? h('p.kb-env-note.neutral', { role: 'status', 'data-note': 'newer' }, icon('info', { size: 14 }), SCRIPTS_NEWER_NOTE) : null;
    return h(
      'li.kb-env-row',
      { class: failed ? 'bad' : '', 'data-script': s.id },
      h(
        'div.kb-env-line',
        {},
        h('div.kb-env-main', {}, h('div.kb-env-name', {}, icon(KIND_ICON[s.kind], { size: 15 }), h('strong', {}, s.label), h('span.kb-env-kind', {}, kindName(s.kind))), meta.length ? h('div.kb-env-meta', {}, ...meta) : null),
        h('span.st-pill', { class: TONE_PILL[state.tone], 'data-state': s.run.status }, state.tone === 'busy' ? icon('loader', { size: 13 }) : null, state.text),
        h('div.kb-env-tools', {}, ...tools),
      ),
      note,
      newer,
      open ? open.pre : null,
    );
  };

  const infoRow = (item: EnvInfoItem): HTMLElement => {
    const show = !item.secret || revealed.has(item.label);
    const tools: HTMLElement[] = [];
    if (item.secret) {
      const toggle = btn(show ? 'Hide' : 'Show', { kind: 'quiet', size: 'xs', attrs: { 'data-focus': `env-show-${item.label}`, 'aria-pressed': String(show), title: show ? `Mask ${item.label} again` : `Show ${item.label}` } });
      toggle.addEventListener('click', () => {
        if (!revealed.delete(item.label)) revealed.add(item.label);
        draw();
      });
      tools.push(toggle);
    }
    const cp = btn('Copy', { kind: 'quiet', size: 'xs', icon: 'copy', attrs: { 'data-focus': `env-copy-${item.label}`, title: `Copy ${item.label} to the clipboard` } });
    cp.addEventListener('click', () => copy(item));
    tools.push(cp);
    const value = show ? h('code.kb-env-value', {}, item.value) : h('code.kb-env-value.masked', { 'aria-label': 'Hidden' }, maskOf(item.value));
    return h('div.kb-env-info-row', {}, h('dt', {}, item.label), h('dd', {}, value, h('span.kb-env-info-tools', {}, ...tools)));
  };

  function draw() {
    if (dead) return;
    const mark = host.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focus : undefined;
    const kids: (Node | null)[] = [];
    if (error) kids.push(h('div.kb-error.kb-row', { role: 'alert' }, icon('triangle-alert'), h('span.grow', {}, `The environment could not be read: ${error}`)));
    const v = view;
    if (!v) {
      if (!error) kids.push(h('p.kb-muted', {}, 'Loading…'));
    } else if (!v.scripts.length && !v.info.length) {
      kids.push(h('div.kb-env-empty', {}, icon('box', { size: 28 }), h('strong', {}, 'No environment scripts'), h('span', {}, 'This task’s project has no environment scripts. They are made from the project’s Environment and run instructions (Settings, Projects).')));
    } else {
      const ready = hasWorkspace() || v.slot > 0 || !!v.runnable || !!v.ended;
      if (v.cleanup.status === 'failed') {
        const cleanup = v.scripts.find((s) => s.kind === 'cleanup');
        const failed = banner({
          icon: 'triangle-alert',
          tone: 'danger',
          title: cleanupFailedTitle(v.cleanup, v.cleanupFailures),
          text: 'What the environment made may still be there, so the environment and its slot are kept until a cleanup succeeds. Its log says where it stopped.',
          ...(cleanup && canRun ? { link: { label: 'Run again', onClick: () => start(cleanup) } } : {}),
        });
        failed.dataset.banner = 'cleanup-failed';
        if (canRun && kstore.me.admin) {
          const release = btn('Release without cleanup', { kind: 'quiet-danger', size: 'sm', attrs: { class: 'kb-admin', 'data-focus': 'env-release', title: 'Give the environment up without running the cleanup: frees its slot, and what the scripts made stays' } });
          release.addEventListener('click', () => askRelease(api, taskId, () => void refresh()));
          failed.append(release);
        }
        kids.push(failed);
      } else if (!ready) {
        kids.push(banner({ icon: 'info', tone: 'neutral', title: 'The environment is set up when the task starts', text: 'The setup runs by itself once the task has its workspace. The scripts can be run from here after that.' }));
      }
      // Which code a Run starts in: a pull-request review's kept worktree is the head as it was at the review.
      const runsIn = v.runsIn ? h('p.kb-env-runsin', { 'data-runs-in': '', title: `A script started now runs in ${v.runsIn}` }, icon('folder', { size: 13 }), h('span', {}, 'Runs in ', h('code', {}, v.runsIn))) : null;
      if (v.scripts.length) kids.push(h('section.kb-env-sec', { 'aria-label': 'Scripts' }, h('h3', {}, 'Scripts'), runsIn, h('ul.kb-env-rows', {}, ...v.scripts.map((s) => row(v, s, ready)))));
      kids.push(
        h(
          'section.kb-env-sec',
          { 'aria-label': 'Test info' },
          h('h3', {}, 'Test info'),
          v.info.length ? h('dl.kb-env-info', {}, ...v.info.map(infoRow)) : h('p.kb-muted', {}, 'Nothing yet. The logins and addresses the environment makes for testing show here.'),
        ),
      );
      const params = Object.entries(v.params).sort(([a], [b]) => a.localeCompare(b));
      const facts: [string, string][] = [['Slot', v.slot ? String(v.slot) : 'None yet'], ['Key', v.key], ['Workspace', v.workspace ?? 'None yet']];
      const details = h(
        'details.kb-env-params',
        {},
        h('summary', {}, icon('chevron-right', { size: 14 }), 'Parameters', h('span.kb-muted', {}, v.slot ? `slot ${v.slot} · key ${v.key}` : `key ${v.key}`)),
        h('dl.kb-env-vars', {}, ...facts.map(([k, val]) => h('div', {}, h('dt', {}, k), h('dd', {}, val))), ...params.map(([k, val]) => h('div', {}, h('dt', {}, h('code', {}, k)), h('dd', {}, val || h('span.kb-muted', {}, 'empty'))))),
        params.length ? null : h('p.kb-muted', {}, 'The scripts’ variables show here after the first run.'),
      ) as HTMLDetailsElement;
      details.open = paramsOpen;
      details.addEventListener('toggle', () => (paramsOpen = details.open));
      kids.push(details);
    }
    // The open logs keep their scroll over a redraw.
    const scrolls = [...logs.values()].map((l) => [l.pre, l.pre.scrollTop] as const);
    host.replaceChildren(...kids.filter((k): k is Node => !!k));
    for (const [pre, top] of scrolls) pre.scrollTop = top;
    if (mark) host.querySelector<HTMLElement>(`[data-focus="${CSS.escape(mark)}"]`)?.focus({ preventScroll: true });
  }

  const off = api.on((msg) => {
    if (msg.t === 'kanban.env' && msg.taskId === taskId && !('rid' in msg && msg.rid)) take(msg.view);
    // The project's scripts were made, changed or taken away.
    else if (msg.t === 'kanban.envProject' && !('rid' in msg && msg.rid)) void refresh();
  });
  draw();
  void refresh();
  return {
    host,
    get shown() {
      return envTabShown(view);
    },
    refresh: () => void refresh(),
    destroy: () => {
      dead = true;
      clearInterval(timer);
      off();
      logs.clear();
      host.remove();
    },
  };
}
