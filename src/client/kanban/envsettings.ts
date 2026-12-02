// The project's "Environment and run instructions" (Settings → Projects → Project → Instructions): the text
// box, and under it how the scripts made from it stand (kanban.env.project.get, then the office's
// kanban.envProject as it changes) with Regenerate, and the environments of its tasks whose cleanup failed
// (kept until one succeeds), each with Retry cleanup and, for admins, Release. When the generator left a suggestion for cleaner
// instruction texts, a notice opens the review window: per field the current and the suggested text side by
// side and which of the two to keep; Apply saves the picked ones as ordinary settings and puts them in the
// page's boxes too, so the settings' own Save doesn't write the old texts back. What the lines say and what
// Apply sends is envmodel.ts's.

import './env.css';
import type { EnvProposal, ProjectEnvStatus } from '../../shared/kanban/env.js';
import type { KanbanServerMsg } from '../../shared/kanban/protocol.js';
import { KANBAN_LIMITS } from '../../shared/kanban/protocol.js';
import { closeAllModals, h, toast } from '../ui/dom';
import { icon } from '../ui/icons';
import { banner, btn, segmented } from '../ui/kit';
import { modalShell, openShell } from '../ui/shell';
import type { KanbanApi } from './api';
import { envStatusLine, leftoverRows, proposalApply, proposalFields, regenerateBlock, type ProposalField, type ProposalKey } from './envmodel';
import { askRelease } from './envrelease';
import { closesSettingsToo } from './instructionsdraftmodel';
import { fmtTime } from './labels';
import type { Cleanups } from './settingsflow';
import { kstore } from './store';
import { field, run, textArea } from './ui';

type ProjectMsg = Extract<KanbanServerMsg, { t: 'kanban.envProject' }>;
type ProposalMsg = Extract<KanbanServerMsg, { t: 'kanban.envProposal' }>;

/** The page's instruction boxes a suggestion can change: the three of the project, and a repository's by its id. */
export interface EnvBoxes {
  general: HTMLTextAreaElement;
  testing: HTMLTextAreaElement;
  prReview: HTMLTextAreaElement;
  repo(id: string): HTMLTextAreaElement | undefined;
}

const HINT =
  'How to set up, start and clean up the project’s apps, as you would tell a colleague. Saving a new text makes a task of its own, in which an agent writes setup, start and cleanup scripts from it and tests them; after that every task is set up, run and cleaned up with those scripts. Left empty, nothing changes.';

/** Puts a text in one of the page's boxes as if typed there. */
function fill(box: HTMLTextAreaElement | undefined, text: string) {
  if (!box?.isConnected) return;
  box.value = text;
  box.dispatchEvent(new Event('input', { bubbles: true }));
}

/** The window the suggestion is checked in. `done` hears that it was applied or dismissed. */
function openReview(api: Pick<KanbanApi, 'request'>, projectId: string, fields: ProposalField[], boxes: EnvBoxes, done: () => void) {
  const picked = new Set<ProposalKey>(fields.map((f) => f.key));
  const text = (label: string, value: string, cls: string) =>
    h(`div.kb-envp-side.${cls}`, {}, h('span.kb-envp-kind', {}, label), value.trim() ? h('pre', { tabindex: '0', 'aria-label': label }, value) : h('p.kb-envp-none', {}, 'Empty'));
  const sections = fields.map((f) => {
    const sec = h('section.kb-envp-field', { 'aria-label': f.label });
    const choice = segmented<'suggested' | 'current'>(
      [['suggested', 'Use suggested'], ['current', 'Keep current']],
      'suggested',
      (v) => {
        if (v === 'suggested') picked.add(f.key);
        else picked.delete(f.key);
        sec.classList.toggle('kept', v === 'current');
      },
      `${f.label}: which text to keep`,
    );
    sec.append(h('div.kb-envp-head', {}, h('h3', {}, f.label), choice.el), h('div.kb-envp-sides', {}, text('Current', f.current, 'current'), text('Suggested', f.suggested, 'suggested')));
    return sec;
  });
  const lead = h('p.kb-envp-lead', {}, 'The scripts now do the setup, start and cleanup steps. For each text, keep the suggested one without those steps or the current one. Apply saves your picks at once.');
  const dismiss = btn('Dismiss', { kind: 'quiet', attrs: { title: 'Drop the suggestion and keep every text as it is' } });
  const apply = btn('Apply', { kind: 'primary', attrs: { title: 'Save the suggested texts you picked, and drop the suggestion' } });
  const shell = modalShell({ cls: 'kb-env-review', icon: 'sparkles', title: 'Suggested instructions', body: [lead, ...sections], footerLeft: [dismiss], footerRight: [apply] });
  /** Closed by Apply or Dismiss, which go back to the settings. */
  let byButton = false;
  const modal = openShell(shell, {
    backdropCloses: false,
    // In the 3D office its ✕ and Esc leave every window, so the mouse is the game's again at once.
    onClose: () => {
      if (closesSettingsToo({ byButton, inOffice: !!document.getElementById('scene') })) closeAllModals();
    },
  });
  const finish = (said: string) => {
    byButton = true;
    modal.close();
    toast(said);
    done();
  };
  dismiss.addEventListener('click', () => void run(() => api.request({ t: 'kanban.env.proposal.dismiss', project: projectId }), dismiss).then((ok) => ok && finish('The suggestion was dismissed')));
  apply.addEventListener('click', () => {
    void run(async () => {
      const send = proposalApply(fields, picked, kstore.projectOf(projectId)?.repos ?? []);
      if (send.settings) await api.request({ t: 'kanban.project.settings.set', project: projectId, settings: send.settings });
      if (send.repos) await api.request({ t: 'kanban.project.repos.set', project: projectId, repos: send.repos });
      for (const f of fields) {
        if (!picked.has(f.key)) continue;
        fill(f.key.startsWith('repo:') ? boxes.repo(f.key.slice(5)) : boxes[f.key as 'general' | 'testing' | 'prReview'], f.suggested);
      }
      await api.request({ t: 'kanban.env.proposal.dismiss', project: projectId });
      return true;
    }, apply).then((ok) => ok && finish(picked.size ? `Saved ${picked.size} suggested ${picked.size === 1 ? 'text' : 'texts'}` : 'Every text was kept as it is'));
  });
}

/**
 * The field with its status line and notice. `box` is the text box (the settings' Save reads it); `el`
 * goes first in the Instructions fieldset. `cleanups` are the pane's.
 */
export function envSettingsField(api: Pick<KanbanApi, 'request' | 'on'>, projectId: string, saved: string, boxes: EnvBoxes, cleanups: Cleanups): { box: HTMLTextAreaElement; el: HTMLElement } {
  const box = textArea(saved, { rows: 5, maxlength: KANBAN_LIMITS.promptText, placeholder: 'e.g. Copy .env from the main checkout, run npm install, start the API with npm run dev on port 3000 + 100 x the task’s slot; afterwards drop the task’s database' });
  const statusEl = h('div.kb-env-status', { role: 'status' });
  const leftEl = h('div.kb-env-left');
  const notice = h('div.kb-env-notice');
  const el = h('div.kb-env-set', {}, field('Environment and run instructions', box, HINT), statusEl, leftEl, notice);
  let status: ProjectEnvStatus | null = null;
  let error = '';
  let gone = false;
  /** The cleanups asked for from here that haven't ended: the task, and how often its cleanup had failed when asked. */
  const retrying = new Map<number, number>();
  const savedNow = () => kstore.settings?.projects[projectId]?.environmentInstructions ?? saved;

  const review = (button: HTMLButtonElement) =>
    void run(() => api.request<ProposalMsg>({ t: 'kanban.env.proposal.get', project: projectId }), button).then((answer) => {
      if (!answer || gone) return;
      const fields = proposalFields(answer.proposal as EnvProposal | null, answer.current, kstore.projectOf(projectId)?.repos ?? []);
      if (!fields.length) return void load();
      openReview(api, projectId, fields, boxes, () => void load());
    });

  /** The environments whose cleanup failed: Retry runs the cleanup again (its end comes as kanban.envProject), Release gives one up. */
  const paintLeft = () => {
    const focus = (document.activeElement as HTMLElement | null)?.dataset?.focus;
    const mark = focus?.startsWith('env-left-') ? focus : undefined;
    const rows = leftoverRows(status, kstore.me.admin);
    if (!rows.length) return leftEl.replaceChildren();
    const items = rows.map((r) => {
      const busy = retrying.has(r.taskId);
      const name = r.link
        ? h('a.kb-env-task.kb-env-left-name', { href: `/kanban?project=${encodeURIComponent(projectId)}&task=${r.taskId}&tab=env`, title: `Open task #${r.taskId}’s environment on the kanban board` }, r.name, icon('arrow-right', { size: 13 }))
        : h('span.kb-env-left-name', {}, r.name);
      const retry = btn('Retry cleanup', { kind: 'secondary', size: 'sm', icon: 'rotate-cw', attrs: { 'data-focus': `env-left-retry-${r.taskId}` } });
      retry.disabled = busy || !r.retry;
      retry.title = busy ? 'The cleanup is running' : r.retry ? 'Run the cleanup script of this environment again' : 'The project has no cleanup script to name: release the environment instead';
      retry.addEventListener('click', () => {
        retrying.set(r.taskId, status?.leftovers.find((l) => l.taskId === r.taskId)?.failures ?? 0);
        paintLeft();
        void run(() => api.request({ t: 'kanban.env.run', task: r.taskId, script: r.retry })).then((ok) => {
          if (!ok) retrying.delete(r.taskId);
          paintLeft();
          watch();
        });
      });
      const tools = [retry];
      if (r.release) {
        const release = btn('Release', { kind: 'quiet-danger', size: 'sm', attrs: { class: 'kb-admin', 'data-focus': `env-left-release-${r.taskId}`, title: 'Give the environment up without running the cleanup: frees its slot, and what the scripts made stays' } });
        release.disabled = busy;
        release.addEventListener('click', () => askRelease(api, r.taskId, () => void load()));
        tools.push(release);
      }
      return h('li', { 'data-task': String(r.taskId) }, name, h('span.kb-env-left-said', {}, busy ? icon('loader', { size: 13 }) : null, busy ? 'Cleaning up…' : r.said), h('div.kb-env-left-tools', {}, ...tools));
    });
    leftEl.replaceChildren(h('h4', {}, icon('triangle-alert', { size: 14 }), 'Environments that could not be cleaned up'), h('ul', {}, ...items));
    if (mark) leftEl.querySelector<HTMLElement>(`[data-focus="${CSS.escape(mark)}"]`)?.focus({ preventScroll: true });
  };
  // The office tells the end of a cleanup only to the pages that follow this project: while one asked for here runs, this asks.
  let watching: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    clearTimeout(watching);
    if (!gone && retrying.size) watching = setTimeout(() => void load().then(watch), 3000);
  };

  const paint = () => {
    if (gone) return;
    paintLeft();
    const regen = btn('Regenerate', { kind: 'secondary', size: 'sm', icon: 'refresh-cw', attrs: { class: 'kb-admin' } });
    const block = regenerateBlock(status, savedNow(), kstore.me.admin);
    regen.disabled = !!block;
    regen.title = block || 'Make the scripts again from the saved text, as a new task';
    regen.addEventListener('click', () => void run(() => api.request<ProjectMsg>({ t: 'kanban.env.generate', project: projectId }), regen, 'A task is making the scripts').then((m) => m && take(m.status)));
    if (!status) {
      statusEl.className = `kb-env-status ${error ? 'bad' : 'none'}`;
      statusEl.replaceChildren(h('span.kb-env-dot', { 'aria-hidden': 'true' }), h('span.kb-env-said', {}, error ? `How the scripts stand could not be read: ${error}` : 'Reading how the scripts stand…'), regen);
      return notice.replaceChildren();
    }
    const line = envStatusLine(status, status.updatedAt ? fmtTime(status.updatedAt) : '');
    statusEl.className = `kb-env-status ${line.tone}`;
    const task = line.taskId
      ? h('a.kb-env-task', { href: `/kanban?project=${encodeURIComponent(projectId)}&task=${line.taskId}`, title: `Open task #${line.taskId}, which makes the scripts, on the kanban board` }, `Task #${line.taskId}`, icon('arrow-right', { size: 13 }))
      : null;
    statusEl.replaceChildren(line.tone === 'busy' ? icon('loader', { size: 14 }) : h('span.kb-env-dot', { 'aria-hidden': 'true' }), h('span.kb-env-said', {}, h('strong', {}, line.label), ' ', line.text, task ? ' ' : null, task), regen);
    if (status.hasProposal && kstore.me.admin) {
      const b = banner({ icon: 'sparkles', title: 'The generator suggests removing setup and run steps the scripts now cover', text: 'Nothing changes before you have looked at it.', tone: 'neutral' });
      const open = btn('Review', { kind: 'secondary', size: 'sm', attrs: { title: 'Compare the suggested instruction texts with the current ones, and pick' } });
      open.addEventListener('click', () => review(open));
      b.append(open);
      notice.replaceChildren(b);
    } else notice.replaceChildren();
  };
  const take = (s: ProjectEnvStatus) => {
    // A cleanup asked for here has ended when its environment is gone or has one more failure.
    for (const [id, failures] of retrying) if (s.leftovers.find((l) => l.taskId === id)?.failures !== failures) retrying.delete(id);
    status = s;
    error = '';
    paint();
  };
  let asked = 0;
  const load = () => {
    const mine = ++asked;
    return api.request<ProjectMsg>({ t: 'kanban.env.project.get', project: projectId }).then(
      (m) => mine === asked && m?.status && take(m.status),
      (err) => {
        if (mine !== asked || gone) return;
        error = (err as Error).message;
        paint();
      },
    );
  };

  cleanups.add(api.on((msg) => msg.t === 'kanban.envProject' && msg.project === projectId && take(msg.status)));
  // A save changes the text Regenerate would use and how the scripts stand. The office's kanban.envProject only
  // reaches the pages that follow this project, and the settings may show another one: so this asks.
  cleanups.add(kstore.on('settings', () => (paint(), void load())));
  cleanups.add(() => {
    gone = true;
    clearTimeout(watching);
  });
  paint();
  void load();
  return { box, el };
}
