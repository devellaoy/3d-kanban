// The description of an environment generation task: a fixed English prompt built in code (like the
// instructions-draft one, no kanban.* prompt id). It carries the project's environment instructions, the
// script contract, the variables every script gets, the requirements, the mandatory test protocol and the
// request to propose cleaner instruction texts. The agent writes the scripts; the office runs and gates them.

import { ENV_LIMITS } from '../../../../shared/kanban/env.js';

export interface GenerationPromptInput {
  projectName: string;
  /** The environment and run instructions, verbatim. */
  instructions: string;
  /** The folder the draft goes in (absolute). */
  draftDir: string;
  /** The platform the scripts will run on (process.platform): on Windows they are Node scripts. */
  platform: NodeJS.Platform;
  /** The project's current instruction texts, for the clean-up proposal: each is a file that holds the COMPLETE text (empty text: no file). */
  current: { dir: string; general: Current; testing: Current; prReview: Current; repos: (Current & { id: string; name: string })[] };
}

const manifestExample = (ext: string) => `{
  "version": 1,
  "scripts": [
    { "id": "setup", "kind": "setup", "file": "setup.${ext}", "label": "Set up environment" },
    { "id": "api", "kind": "start", "file": "start-api.${ext}", "label": "API",
      "ready": { "log": "Now listening on", "timeoutSec": 180 } },
    { "id": "web", "kind": "start", "file": "start-web.${ext}", "label": "Web app", "needs": ["api"],
      "ready": { "log": "ready on", "timeoutSec": 120 } },
    { "id": "cleanup", "kind": "cleanup", "file": "cleanup.${ext}", "label": "Clean up" }
  ]
}`;

/** The variables every script gets, as a Markdown table (also what the agents' own prompt part lists). */
export const ENV_PARAM_TABLE = `| Variable | Meaning |
|---|---|
| OFFICE_TASK_ID | the task's number |
| OFFICE_TASK_TICKET | the ticket id (the primary one when the task has several), empty when there is none |
| OFFICE_TASK_TICKETS | every ticket id of the task, comma-separated, the primary first; empty when there is none |
| OFFICE_TASK_KEY | unique to the task: the ticket (at most 20 characters) and the task number, like uyt_1415_535, or the task number alone when there is no ticket; lower case, only [a-z0-9_]. Use it in database, container and prefix names (it is what the instructions call {ticket} / {tasknumber}) |
| OFFICE_ENV_SLOT | the task's "worktree number" N, 1..99, the smallest free one among the task environments that exist: every port is its default + 100 x N |
| OFFICE_PROJECT_ID, OFFICE_TASK_BRANCH, OFFICE_TASK_PHASE | the project, the task's branch and its phase |
| OFFICE_WORKSPACE_DIR | the folder the script runs in (its current directory): the worktree, or the workspace folder that holds the worktrees of several repositories |
| OFFICE_REPO_<ID>_DIR, OFFICE_CHECKOUT_<ID>_DIR | each repository's worktree and its main checkout (copy configuration files from the main checkout); <ID> is the repository id in capitals, every "-" becomes a "_" |
| OFFICE_TASK_REPOS | the repository ids, comma separated |
| OFFICE_TASK_PRS | the pull requests under review, "repo#number,..." (a pull-request review task only) |
| OFFICE_ENV_DIR | the task's environment folder (keep pid files and your own state here) |
| OFFICE_ENV_INFO_FILE | info.json in it: where credentials and addresses for testing go (see below) |`;

/** One instruction text and the file that holds all of it. */
interface Current {
  file: string;
  text: string;
}

const fence = (text: string) => (text.trim() ? `\`\`\`\n${text.trim()}\n\`\`\`` : '(empty)');

/** The generation task's description. */
export function generationPrompt(i: GenerationPromptInput): string {
  const win = i.platform === 'win32';
  // Paths the prompt prints use forward slashes (Git Bash eats backslashes) and are quoted where they are part of a command.
  const slash = (p: string) => (win ? p.replace(/\\/g, '/') : p);
  const draft = slash(i.draftDir);
  const dq = win ? `"${draft}"` : draft;
  const where = (c: Current) => (c.text.trim() ? `in ${slash(c.file)} (${c.text.trim().length} characters)` : 'empty (no file)');
  return `# Make the environment scripts of ${i.projectName}

You make the scripts that set up, run and clean up a task's environment in this project. The office runs them for every task: automatically when a task gets its workspace and when it ends, and on the buttons of the task's Environment tab and the commands \`office-tasks env ...\` of the agents. The scripts replace the manual steps in the project's instructions. You do NOT change any application code and you do NOT commit anything.

## The project's environment and run instructions (verbatim)

${fence(i.instructions)}

## What to produce

A draft folder with a manifest \`env.json\` and the script files it names, in ${draft} (make it; it is outside the repositories on purpose, do not put the scripts in a repository).

\`env.json\`:

\`\`\`json
${manifestExample(win ? 'mjs' : 'sh')}
\`\`\`

- Exactly one \`setup\` script and exactly one \`cleanup\` script, and any number of \`start\` scripts (at most ${ENV_LIMITS.scripts} scripts in all, each file at most ${ENV_LIMITS.fileBytes / 1000} kB).
- \`id\`: lower case letters, digits and "-", at most 30 characters, starting with a letter or digit. \`file\`: a bare file name in the draft folder (no path). \`label\`: shown on the Environment tab.
- A \`start\` script is an app that keeps running: it must have \`ready\` (\`log\`: a regular expression its output matches when the app is up, so that a test run shows the pattern was really seen; \`timeoutSec\`), and may have \`url\` (where to open the app, with no arithmetic possible: an address that depends on the slot is left out and recorded with the info commands below instead; it may use the variables below as \`\${NAME}\`) and \`needs\` (ids of start scripts that must be ready first).
- ${win
    ? "Every script is a Node script (`.mjs`): the office runs it with its own Node, so it needs no shebang and no chmod. It runs with the task's variables as environment variables (`process.env`), in OFFICE_WORKSPACE_DIR."
    : "Every script is an executable file with a shebang (bash or node), made executable (chmod +x). It runs with the task's variables as environment variables, in OFFICE_WORKSPACE_DIR. A `.mjs`, `.cjs` or `.js` script without a shebang is run by the office's own Node."}

## The variables every script gets

${ENV_PARAM_TABLE}

Ports: never use a default port. Every port is its default plus 100 x OFFICE_ENV_SLOT, so several tasks' environments run side by side. Database names, schemas, container names and file prefixes carry OFFICE_TASK_KEY (and nothing global is shared between tasks unless the instructions say it must be).

## Requirements

- setup is idempotent: running it again in the same worktree (or in a new one for the same task) must work and end in the same state. It copies configuration files from the main checkouts (OFFICE_CHECKOUT_<ID>_DIR), installs dependencies, makes the task's databases and so on, and fails (non-zero exit) when something is wrong.
- cleanup removes everything setup and the apps made outside the worktree (databases, containers, files in OFFICE_ENV_DIR you made). It must work when the worktree is already gone (the current directory may be the environment folder then, so use OFFICE_ENV_DIR and absolute paths, not OFFICE_WORKSPACE_DIR) and when setup stopped half-way (every step checks that there is something to remove). It must be idempotent too.
- ${win
    ? "A start script stays in the foreground: it starts the app as a child process (`stdio: 'inherit'`), waits for it and exits with its exit code. It never detaches anything and never daemonizes: the office stops an app by killing the script's whole process tree, and that stop is forced (there is no graceful shutdown), so cleanup must not assume the app tidied up after itself. `.cmd` tools such as npm, pnpm and yarn need `shell: true` (or `execSync`), otherwise Node refuses to start them."
    : "Start scripts stay in the foreground and end with `exec` of the app (the office stops an app by signalling its process group); they do not daemonize."}
${win ? `- A start script must work after an earlier forced stop (the test protocol runs it, stops it and runs it again): it must not fail on a container that already exists, a lock file left behind and so on.
- Cleanup also ends the leftovers of the task's own apps, because an app can outlive an office that crashed or whose console window was closed. A leftover is ended ONLY when the script has verified that it belongs to THIS task: a pid the start script recorded in OFFICE_ENV_DIR whose process still has the same command line and start time, a process whose command line or working directory is inside the task's own worktree, or a container whose name carries OFFICE_TASK_KEY. Never end a process just because it listens on one of the task's ports: the port may be taken by something else (another task, the user's own app). When it can't be established that the process is the task's, the script prints the port conflict (the port and the pid) to its output and leaves the process running.
` : ''}- Never print secrets to the output (the output is shown in the browser). Credentials and addresses a person needs for testing go to the task's info: ${win
    ? 'from a script, ONLY by writing `{"items":[{"label":"...","value":"...","secret":true}]}` to the file `process.env.OFFICE_ENV_INFO_FILE` (merge with what is in it); do not use `office-tasks env info-set` in a script, because the Windows `.cmd` wrapper mangles the characters `% & ^ "` in arguments. From your own shell `office-tasks env info-set "<label>" "<value>" [--secret]` is fine.'
    : '`office-tasks env info-set "<label>" "<value>" [--secret]` from your own shell, or from a script by writing `{"items":[{"label":"...","value":"...","secret":true}]}` to $OFFICE_ENV_INFO_FILE (merge with what is in it).'}
- Read the repositories to find out how the apps really start; do not trust the instructions blindly and do not guess. Ask the user (a question in this task) when the instructions leave something open.

## Test protocol (mandatory)

Run the draft with the office's real runner, the same one that will run it later: \`office-tasks env run --draft ${dq} <id>\` (add \`--wait <seconds>\` for slow steps; it prints the log as it goes and exits 0 when the script is ok/ready, 1 when it failed, 3 when it is still running: then \`office-tasks env wait <id>\`). Test in this order, fixing the scripts and starting over whenever a step fails:

1. \`setup\`
2. every \`start\` script, one by one in the order of \`needs\`: run it until it is ready, check that the app really works (open its URL or call it), then \`office-tasks env stop <id>\`${win ? ' and wait until it is stopped (poll `office-tasks env status <id>` until it says stopped: `env wait` returns at once for an app that is ready). Then run it again until it is ready, check that the app works again, and stop it again, so that the locks and containers the first run left behind are tested too' : ''}
3. \`cleanup\`
4. \`setup\` again (idempotency)
5. \`cleanup\` again, last: the office publishes only when the last cleanup run ended after the last setup run, so that the draft environment is left clean

The office keeps the scripts an environment was made with until a cleanup has succeeded: after you change the draft while a setup has run and no cleanup has passed since, \`setup\` and the start scripts of the changed draft are refused, and you run \`office-tasks env run --draft ${dq} cleanup\` first. That runs the cleanup of your changed draft on the environment as it is (its own variables and worktree), which is also how you fix a cleanup that is broken; when it passes the environment is clean and you go on with \`setup\`.

Any change to any file of the draft makes the earlier test runs count for nothing: the office compares the content of the draft with the content each run used. So the last full pass must be on the final content. If something can't be tested (a required service, Docker or a VPN isn't running, a secret is missing), ask the user in this task and do not publish.

When everything passed, publish: \`office-tasks env publish ${dq}\`. The office refuses it and says which scripts lack a passing run on the current content (a start script must have reached its \`ready\` pattern), or that the cleanup did not run last. Do not change settings or the repositories' files yourself.

## Cleaner instructions (propose, do not apply)

The project's other instructions may still describe steps the scripts now cover (setting up, starting, cleaning up). Each current text is a file that holds all of it (read the whole file: the replacement you write is the complete text, not an excerpt). If they do describe such steps, write ${draft}/instructions.json before you publish, with the full replacement text of each field that should change and only those:

\`\`\`json
{ "general": "...", "testing": "...", "prReview": "...", "repos": { "<repo id>": "..." } }
\`\`\`

Remove only what the scripts cover; keep everything else word for word. Where steps were removed, say that the environment is set up and run with \`office-tasks env list|run <id>|stop <id>\`. A person reviews the proposal in the project's settings and decides; you never change the settings. If nothing needs to change, write no file.

- general instructions: ${where(i.current.general)}
- debugging and testing instructions: ${where(i.current.testing)}
- pull-request review instructions: ${where(i.current.prReview)}
${i.current.repos.map((r) => `- instructions of repository ${r.name} (id ${r.id}): ${where(r)}`).join('\n')}
`;
}
