# The kanban

Back to the [README](../README.md). How it's built: [kanban architecture](kanban-architecture.md).
Coming from ai-kanban: [migration](migration.md).

The kanban is a task board beside the 3D office. A task goes through a fixed process run by agents
at desks on the project's floor: **plan → implement → review rounds ⇄ fix → Review column → Done**.
Every agent is an ordinary office worker with a live terminal, so you can watch it, type into it or
walk up to its desk in the 3D office.

## Opening it

- Starting `kanban3d` in a terminal opens the board directly, already signed in (the 3D office is
  at `/`, and the board's **3D office** button goes back to it).
- In the 3D office: **🗂️ Kanban** in the **☰** menu (Tab), or press **J**. It opens on the project of
  the floor you're on.
- From the 2D view (`/lite`): **🗂️ Kanban** in the top bar.
- Directly: `/kanban` (the project you picked last), `/kanban?project=<floor id>`, `/kanban?task=14`
  (opens task #14's detail; `&tab=changes` on that tab: `conversation`, `plan`, `runs`, `terminal`,
  `changes`, `prs`), `/kanban?settings=1` (opens Settings on **Kanban**).

Signed out, `/kanban` sends you to the sign-in page and back.

The top bar has the **Kanban** name, the project picker (or **All projects**), a search box (`#12`, words, a
ticket id (any of a task's issues), a repository; **/** focuses it), the counts (tasks on the board, how many are running, how many
**need you**, how many are **to review**), **Issues**, **Pull requests** (the office's pull requests board for the
picked project's floor; under **All projects** the board of the floor this page is on, named in a note as it
opens) and **New task** (**N**). Under it is the filter row: **Filter** with a chip each for the repository
(only when the project has more than one), the state (running / needs you / waiting to retry / has a PR),
the agent and the ticket (with a ticket or without; a ticket picked matches a task that has it among its issues); a chip with a value picked is tinted, and **Clear** appears
while any filter or the search is set. On the right of that row are **Archive** (shows archived tasks as a
column), **3D office** (back to the 3D office, on the floor of the project you're looking at) and the
**Settings** button (the office's own window, as in the 3D office). Keys: see [Controls](controls.md#in-the-kanban-view).

A bar along the bottom of the page shows the floor's plain workers as tabs: the ones hired outside the kanban, shells included (not task workers or board agents). It also shows one tab per meeting room that has workers at its table (the room's name, the number of workers and whether the meeting is on, done or stopped), which opens the meeting room window as in the 3D office; the meeting's workers are therefore not listed one by one (one left without a meeting, say after a restart, still gets a tab of its own). A tab opens the worker's terminal window as in the 3D office, and the close button at its end sends the worker home through the same dialog as **X** there (what becomes of its worktree and branch, or a plain confirm). **New worker** opens the 3D office's plain hire dialog (no kanban option) and **New shell** opens a shell at the next free desk and its terminal, and **New meeting** opens the call-a-meeting form for the floor the page is on (named in the window's title), in the first free room, or the running meeting when every room is busy. The bar follows the board's picked project: when the page is on another floor it offers a button back to the project's floor, and under **All projects** it shows the floor the page is on. A tab shows the worker's colour, what it's on as the 3D office names it (its own name while it's on nothing; at most 20 characters, a longer one ends in "...", and the tooltip has it in full) and its status, and one that waits on you is tinted. A visitor in someone else's office gets none of the buttons nor a tab's close button.

## Columns and moves

| Column | Means |
|---|---|
| **To do** | Not started. Can still be edited. |
| **In progress** | The engine is running a phase (plan, implement, review, fix…), or the task is queued for a slot. |
| **Waiting** | Needs you: the plan has questions, the plan waits for approval, the agent asks in its terminal, it was stopped, a phase failed or was interrupted, or a usage limit (it retries by itself, with a countdown; for Codex, at the account's own reset time when it knows it). |
| **Review** | The automation is finished. Read the result, comment, run another review round, open PRs, or move it to Done. |
| **On hold** | Put aside from Waiting or Review until something it depends on is there (see [On hold](#on-hold)). Its worker is at home; nothing runs. |
| **Done** | Accepted by you: you move it here, send its implementer home with *the task is done*, or leave-on-merge sends it home once every PR of the task has merged. |
| **Archive** | Done tasks after the archive days, and tasks archived by hand; off the board (**Archive** shows them). |

Drag a card, use its **Move** button (the ellipsis), or press **M** on a focused card. Columns a card can't go to are
greyed out with the reason. What you can do by hand:

- **To do → In progress** starts the task.
- **Waiting / Review → Done**, **Done → Review**, **Archive → Done**.
- **Waiting / Review → To do** starts over: the automation's state (phase, round, sessions, worker ids,
  queued comments, retries) and the workspace are cleared; the branch stays, and the next start gets
  a fresh worktree whose agent checks that branch out first. Not while it runs. Workers still at their
  desks go home first and the worktree stays on disk: the task's conversation says where, and on which
  branch.
- **Waiting / Review → On hold** (not while it runs), asking why and until when; **On hold → Waiting or Review**
  (the column it was held from) resumes it, which only moves it back, for anyone: no agent starts; **On hold → Done / To do** work as from Waiting or Review (To do starts over).
- **Anything → Archive**, except while it runs.
- Not allowed: To do ↔ Done, and moving into In progress (from To do only; a held task is put back to work with a comment), Waiting or Review any other way (use
  Continue, Retry or a comment).

Done tasks go to the archive by themselves after the *archive after* days in the settings.
Moving a task to Done or to the archive (by hand or by itself) sends its workers that are at rest
home, worktree kept. An agent still asking in its terminal (the task waits with *the agent is asking*)
goes home too: its run is stopped, with a line saying so, and nothing of the task stays running.

## On hold

Some tasks can't go on yet: the API keys aren't there, another team has to answer, a release is two weeks off.
Put such a task on hold instead of leaving it in Waiting or Review, where it counts as something that needs you.

- **How**: drag the card of a Waiting or Review task (one that isn't running; the creator or an admin) to **On hold**,
  use its **Move** button (or **M**), or press **Put on hold** in the task view. A small dialog asks *what is it
  waiting for?* and *hold until* (both optional; the date is only shown, the task is never resumed by itself). They
  show on the card and in the task view with who put it on hold and since when.
- **The worker**: it goes home, its worktree and session kept on the task. In the 3D office a figure of it sits in the TV
  lounge: four seat themselves (the two beanbags and the ends of the couch; the middle of the couch stays free for
  watching TV), up to eight more stand behind the couch, and a *+N more on hold* sign counts the rest. A seat someone
  sits on is left to them: the figure takes the next free seat (or stands), and moves back once they get up. A seat a
  figure sits on can't be sat on meanwhile (*… got there first*). The figures show
  on every project floor that uses the office map; a floor on a map of its own (the castle, a custom map) shows none.
  Aiming at a figure shows "#id title — reason · until d.m." and **E** opens the task window.
- **Resuming**: **Resume** in the task view, or move the card back to the column it was held from (Waiting or Review), is only a change of state, for anyone: nothing starts and nobody is hired. A task held in Review is in Review again.
  A task held from Waiting is back in Waiting with what it waited for: a plan's approval or questions as they were, a stop, failure or interruption as it was. One that was waiting out
  a usage limit comes back as *stopped* with a text that says so, because nothing retries by itself. One whose agent was asking comes back as *asking*, with a text saying its run was stopped when the task was put on hold: answer it in the box (or comment) and the right agent (a reviewer's question goes to a new reviewer) carries on with your answer. A held task can't be dragged to In progress: **add a comment** to put it back to work.
- **A comment on a held task** starts a run at once, exactly as on any task in Waiting or Review: the task leaves the hold and its agent carries on in the same session and worktree (a plan that waited gets the comment as its answer or requested changes; an agent
  that was asking gets it as the answer). It is hired as in any resume, so its name and colour are not the figure's. A worktree removed meanwhile (for instance by `agent-office prune`) is recreated on the task's branch. Comments stored
  on a held task by an older version, which started nothing, are handed to the agent with that run. If Claude no longer has the session (a long hold), a fresh agent takes over in the same worktree with the task's handoff and
  the messages; a session that exists is never dropped.
- **Otherwise**: a held task doesn't count toward *tasks at once*, is never archived by itself, and leave-on-merge
  doesn't touch it. Fixing its PRs through the task asks you to resume it first (reviewing them does not: a review is a task of its own).

## Idle agents close

A task's agent (Claude, Codex or Antigravity) left alone in Review, Waiting or Done keeps its terminal process for as long as the office runs. After the
*close idle agents after* hours in the settings (default 2; 0 never) of nobody touching the task, the office ends that process in place:
the worker stays at its desk and on its card, shown as asleep ("closed while idle"), its worktree and session kept, and a line in the
task's conversation says so. Nothing about the task changes: its column, plan, runs and PRs stay as they were.

- **What counts as quiet**: the task has no run going or waiting for a desk, its agent is at rest (not working, not starting), nobody has its
  window open, and none of its waiting mark, the last text typed into its terminal, the task's last change and the last time the window was open is newer than the limit.
- **What opens it again**: opening the task from the board (which opens the worker's window), opening the worker's window in the 3D office or the lite view,
  **R**, a comment, **Retry** or approving a plan all carry on the same session (`claude --resume` / `codex resume` / `agy --resume`), with no prompt when it is just opened.
  Someone looking at the office as a visitor does not wake it; neither does coming to the office or walking to another floor, nor a restart of the office.
- **What does not wake it**: the Changes window (`tab=changes`), and, while a review runs, the window of the implementer (the worker window shows the reviewer then). Opening its terminal or task window, or commenting, does.
- **Opening or shutting its window restarts the quiet** (a person in the office; a visitor's does not count), so an agent woken for a quick look is not closed again before the full time has passed.
- **Open windows**: a worker window left open keeps its agent awake, and a reconnect of the page with a window open (the office restarted, a lost connection) opens it again. The quiet
  starts over from the last time anyone had it open, and from the office's start.

## Creating a task

**New task** (or make one from an issue: see *Issue sources*). Fields left unset take the project's
and the office's defaults. The dialog has four sections, **What**, **Where**, **How** and **Who**, each with its
heading and a line of help on the left. Its footer has the key hint (**Ctrl/⌘ + Enter** creates the task), **Cancel**,
**Create** and, as the one primary button, **Create and start**.

Every multi-line text box has an **Expand** button in its top right corner while the pointer is on the box or it has the focus (**Alt + Enter** in the box does the same). It opens the text in a large editor; what you write there is in the box at once (drafts included), and files pasted or dropped there are attached as they are in the box. **Esc**, the ✕, **Done** or **Ctrl/⌘ + Enter** return to the box; sending is done from the box, as before. If the box can't take the text any more (its window drew it anew and the editor can't tell which box is its own, or the box was locked meanwhile, or was locked and got another text meanwhile), the editor says so and offers **Copy text**, and on closing the text is shown in a small **Text kept** window to copy from; nothing goes to the clipboard by itself. A box can have a second small button of its own right beside **Expand**, on its left, shown and hidden with it: the project's *Debugging and testing* and *Pull-request review* instructions have **Write with AI** there ([Projects and repositories](#projects-and-repositories)).

- **What**: description (Markdown; paste, drop or **Attach** screenshots and files,
  up to 20 files of 20 MB each: each goes in where the cursor is, as a placeholder while it uploads and
  then its link, a picture shown in place) and the task's **issues**: a list, in place of one ticket and one ticket link, of the issues it links (`UYT-1415`, `gh:owner/repo#12`, each with an optional link; up to 20, the first is the primary one).
  There is no title to type: it is the description's first line (at most 120 characters; a line that
  is only a pasted picture or file link is skipped), as for a hire in the office. Editing a task
  shows its title, which can be changed there.
- **Select issue** opens the project's issues (the same list as **Issues**, with its search,
  filters and **Browse all**) to pick the issues the task is about; each pick is added to the list. An issue that already has a task
  (as any of its issues) can't be picked. The first issue picked makes the task the way
  **Create task** makes one: its title is the issue's, its description is what you wrote followed
  by the issue's link (and its text where the worker can't read the issue itself, see *Issue text and the worker* below), and the issue is taken as for any task made from one; the other issues are linked to it as they are on the Issue tab (a task has one task per issue: an issue is never made into a task twice). A clear button on an issue removes it from the list; an issue typed by hand is stored as typed.
  When the description is still empty at the pick, Claude (the default model of
  the kanban's Settings, on your own Claude sign-in, with no tools) writes a short task prompt
  from the issue into it (2 to 5 sentences: what is to be achieved and where the scope ends, not the
  issue's details, which the task gets anyway). It never overwrites what you typed meanwhile; a
  draft that fails says why in a notice and leaves the description empty, and so does (silently) one
  skipped because hiring is paused. With Codex as the default agent no draft is written (Codex can't
  be run without tools, and an issue's text is not to be trusted), and that is silent too. Emptying the "Task prompt from an issue"
  prompt turns it off.
- **Where**: the project (fixed once made) and which of its repositories (all by default; the primary
  one is always included).
- **How**: type **Implement** or **Investigate** (read-only: writes a report instead of changing code;
  no plan, review or PRs), **Plan first** and **Plan approval** (implement straight away, or wait for
  your approval), **Review rounds** on/off, **Choose the reviewer** (agent, model, effort, 1–10
  rounds, review the last fix too; the additional reviewers are not in the form, they come from the settings), **UI testing** (the implementer tests the change in a real browser and saves before and after screenshots when the task changes
  the UI, see [UI testing](#ui-testing); ticked or not by the project's default until you touch it, and
  not there for an investigation) and **Acceptance criteria** (the agents check the work against
  them).
- **Who**: the agent (**Claude**, **Codex** or **Antigravity**), model and effort.

**Create** puts it in To do; **Create and start** starts it at once. A task in To do can be edited
(**Edit**); its repositories only before its first start. From the first start the description is
locked (add to it with a comment), and a task moved back to To do can be edited again apart from
those two. The issue a task is about can be linked, changed or unlinked at any time before the
archive, in the task's **Issue** tab.

In the office, a hire at a desk and the **📋 Task queue**'s form can tick **Run as a kanban task**
(type, plan, review rounds and repositories; the agent is the form's own, Claude Code, Codex or Antigravity): the
task is made and started at once, at that desk or, from the queue, at the next free one.
**Select issue** is there too and works as in the create form: with an issue picked the text may be
left empty, and the task's title is the issue's whatever you write (also in a hand-off, whose title
is otherwise the text's first line). A hire that makes a kanban task keeps its dialog open, with what
you wrote, until the task is made, so nothing is lost when it can't be (the issue already has a task,
the connection is down), and it sends once however often you press send meanwhile. If the office doesn't answer in time, sending again asks the office about the same creation, so the task isn't made twice. If you changed something in between (the text, a setting, the picked issue) and the first send had gone through after all, the office says which task it made and makes nothing more, and the dialog stays open with your changes: open that task, or send once more to make another.

A finished meeting's output can become a task too: **🗂️ Make a kanban task** in the meeting room opens
that hire dialog with **Run as a kanban task** ticked. The task is tagged `meeting:<id>`, its title is
the meeting's title (the text's first line), and its description holds the output (or attaches it when it
is long) and a line saying which meeting it came from.

## The process

1. **Plan** (when *Plan first* is on): the agent plans read-only (Claude in plan mode, or in auto mode with its file editing tools off, as *Plan phase runs* says; Codex in a read-only sandbox; Antigravity in its plan mode, which is advisory: [Antigravity](#antigravity)). It ends with the plan (the line
   `PLAN READY`), or with `QUESTIONS:`. Questions put the task in Waiting: answer in the box and
   **Send the answer**, or **Continue without answering** (the agent makes and names its assumptions).
   With plan approval *wait for approval* a finished plan waits for **Approve the plan** or
   **Request changes** in the task window's footer (Request changes opens the Plan tab with the
   keyboard in its feedback box, whose **Send** sends it); *implement straight away* accepts it by itself. The answer
   box and the change request take files too (Attach, paste or drop): they go to the planner as their paths.
2. **Implement**: the agent works in its own worktree (a workspace with a worktree of each repository,
   on the same branch), commits, and says what it did, ending its final answer with a line `WORK DONE`
   (the office reads that line, not the logs, to know the work is finished: see *When the office decides
   a turn is over* below). If nothing differs from the base branch in any
   repository, there's nothing to review and the task goes to Review.
3. **Review rounds**: a reviewer (its own worker, tool, model and effort, sharing the task's worktree)
   reviews and ends with `REVIEW: APPROVED` or `REVIEW: CHANGES_REQUESTED` (no verdict counts as
   changes requested). Only the reviewer's final answer counts, and only a verdict line of its own at
   its end: one quoted (`>`) or in a code block, or said in an earlier message, is none. Changes requested → the implementer **fixes** → the next round. After the last
   round's fix the reviewer looks once more if *review the last fix too* is on; otherwise the task goes
   to Review. In the 3D office the reviewer takes no desk: it walks in and stands behind the
   implementer's chair, looking over its shoulder at its screen (E there opens the reviewer's terminal),
   so a review round never needs a free desk. Only when the task has no desk yet (its implementer never
   sat down) does the reviewer take the next free seat.

   What the reviewer gets besides the description: the accepted plan and the task's conversation as two
   files the office keeps in the task's folder (`accepted-plan.md`, `conversation.md`; the prompt carries
   only their paths; every round's prompt, the next-round one too, names both), and the implementer's latest summary in the first round's prompt, as a claim to check
   against the diff. The conversation is what you have said since the task was written (comments, changes
   asked of the plan, answers to questions) and the earlier review rounds with the implementer's replies;
   the office rewrites it before every round (a first review of a task with no message and no finding has
   none). The reviewer is told that the description and the plan say where the task started and the
   conversation where it has ended up, so a later message of yours overrides both; that it doesn't report
   what you asked for as a deviation; that a message marked as queued has not reached the implementer
   yet, so it is no miss; and that a finding that was fixed or rejected with a reason isn't raised again
   without a new reason. Every text in the file is quoted under a heading the office wrote, and each
   accepted plan is marked, so the reader can tell what was said before and after it. A long conversation
   keeps your messages whole; over 150 000 characters the oldest agent texts are shortened first, one by
   one (each says how much was cut, and the file's top says how many). Your messages are never shortened,
   so if they alone are over the limit the file stays over it.

   With **additional reviewers** set (see [Settings](#settings)) the round has several reviewers. They all
   review the change at the same time: the main reviewer, and each additional one as a worker of its own
   (its own agent, model and effort) in the task's worktree. When the main reviewer has finished its own
   review, the others' results are handed to it and it **combines** them: it checks what is disputed
   against the code, drops duplicates and wrong findings and ends with the one verdict of the round. That
   combined review is the one that lands on the task as its review comment, and the fix works from it; an
   additional reviewer's own result is not a comment but stays on its run (the **Runs** tab). An additional
   reviewer is hired like any worker: it takes a free desk (not a spot behind the implementer's chair) and
   counts against the office's worker limit. One that can't be hired, can't start, crashes or loses its
   connection, hits a usage limit, asks a question (nobody answers it), never gives a verdict, or is sent
   home by a person is left out of the round, with a line in the conversation, and the combining names it as
   not finished. The main reviewer waits for the others for 15 minutes after its own review; one still
   working then is left out too. When none of them has a result, the main reviewer's own review is the
   result and nothing is combined. If the combining cannot start, nothing is published: the task waits and
   *Retry* combines the reviews that were finished. The reviewers of a round are the ones it started with:
   changing the list in the settings takes effect from the next round. A reviewer can have a **focus**
   (a viewpoint such as Correctness, Simplicity or Security, set for the main reviewer and each additional
   one in the review settings): its own review is told to look hardest for what matters from that viewpoint,
   and the focus is named in the combining's list ("Reviewer 2 (Codex, focus: Security)"). It is an
   emphasis, not a limit: a serious problem outside it is still reported. The combining does not use a focus:
   its prompt always tells the main reviewer to judge every finding on its own merits, whatever viewpoint it or
   the finding's reviewer reviewed from. With no focus
   the review is the ordinary one. A reviewer session that is carried on remembers a focus removed in the
   middle of the task. Pull-request reviews do not use a focus. The additional reviewers go home as the round's result is ready (the
   worktree stays) and come back for the next round of the same review on their own sessions (a new review starts them afresh). The task counts as running
   from the first review to the result, including the moments between the main reviewer's review and the
   combining. Stopping the task, putting it on hold or moving it to Done ends the whole round; **Retry**
   after a stop runs the round again from the start. This holds for review rounds and for **Run a review
   round**; a pull-request review and a meeting room's review panel are not affected.
4. **Review column**: read the result. **Run a review round** runs one more round by hand (it ends
   in Review). A comment or answer doesn't start a review round when the agent changed nothing since the
   task came to Review (the task goes back to Review with a note); the button still runs one by hand.
   **Create PRs** / **Fix PRs** / **Resolve conflicts** start the PR phase (see below). Move it to **Done** when you accept it.

When the agent asks something in its terminal (Waiting, *the agent is asking*), answer it there, or,
when it asks a question, in the answer box under the Overview's banner (**Open the terminal** is on the banner): the
answer is kept as your comment and typed into its terminal, as if you typed it there, and the same run
carries on (the task is In progress again once the agent goes on; a question with several parts keeps
it waiting until the last is answered). The box takes files like a comment: their paths are typed in
after your answer. A comment on the task does the same (its files' paths too). A question asked in the
terminal is also kept as a comment of the task (with its options, from the hook that announces it; a very long
question or one with many questions or options is shortened, and says what was left out), so
it sits in the task's conversation, and reaches the reviewer's conversation file, right before its
answer. When it asks for a
permission (or the office can't tell what it waits on), the task says *answer it in its terminal*
with **Open the terminal** and no answer box: nothing is typed for you, since Enter would pick the
prompt's highlighted option. A comment then is kept and goes to the agent once that turn is over.
There is no Continue without an answer then: its run is still going.

A question whose run is over is answered in the same box: the agent ended its turn on it, the office
restarted while it was asking, or the task was put on hold while it was asking and then resumed. The
task then says *the agent asked a question*, with no **Open the terminal** (there is no terminal to
answer in): your answer, or a comment, starts the agent again with it, in the phase it was asked in.

**When the office decides a turn is over.** The agent says so itself: its final answer ends with
`WORK DONE` (implement, fix, resume and PR turns, and investigations), `PLAN READY` or `QUESTIONS:` (a
plan), or its `REVIEW:` verdict (a review). The line is taken off before the answer is kept as a comment.
A reply without it (the agent writing "I'm waiting for the UI teammate" and ending its turn) is only an
interim update: the task stays In progress, the update isn't kept as a comment, and the office waits for
the agent's next reply, whatever its helper agents, teammates or background commands seem to be doing. With
the line the run ends even if the office still believes something runs (a teammate that was shut down, a
dev server you asked to leave on). If the agent rests for 3 minutes with nothing running and still hasn't
given the line, the office types a short nudge into its terminal asking for it (again after 6, 12 and 24
minutes, four nudges at most); an agent that never gives it is not moved on: the task waits (Waiting) with its last answer shown and a
note, and **Continue** carries on or you move it yourself (a plan's last answer is read the old way). The same goes for Codex. The contracts ask the agent to check that its reply really ends with the marker, and the nudge asks for the whole answer again in its reply, because the office reads only the answer to the nudge (a bare `PLAN READY` would be an empty plan). The old wait for background helper agents or commands (a test run,
say) is a cap now: at most 3 hours, then the agent is nudged. Stop during a wait restarts the worker on its
session at its desk, which ends its helper agents too.

**Telling the office instead of only writing it.** Right before its final reply an agent can announce how the turn ends:
`office-tasks done` (everything finished and committed), `office-tasks ask` (it needs your answer; the task then waits
for you as *the agent asks*, and your answer or comment carries on in the same phase), `office-tasks plan-ready`,
`office-tasks review approved|changes` and `office-tasks pr <url>`, or the MCP tool `report_turn` of the office's
`agent-office` server (the prompts only name the tool in plan and review phases, where a shell command isn't
available; in Claude's plan mode the plan itself, handed over with ExitPlanMode, is the announcement, so the agent does not call the tool next to it). The marker line stays required and is what counts when the announcement is missing or fails (a Codex plan, review
or `workspace-write` sandbox has no network, so Codex agents there rely on the marker). An announcement is stricter than the marker: it ends a run only when the log shows no
background work, unanswered notification or unheard prompt, and it expires at the next prompt. A review's `approved` never
approves by itself (the `REVIEW: APPROVED` line must be there); `changes` is enough and wins.

**The Stop gate (Claude implementers).** When a Claude worker in an implementing phase tries to stop without having said it is
done (no `done`, no `WORK DONE` line), or has said so while its worktree still holds uncommitted changes, the office hands the
Stop back to it with what to do (finish and say so, commit your own changes, or `office-tasks ask` if you need an answer);
the worker stays working. At most twice per run, then the Stop goes through with a note on the task. It never blocks a plan,
a review, an investigation's commit check, a helper agent, a ⏹️ Stop, an interrupted turn or one with background work still
running. It lives in the worker's Stop hook, so it needs `curl`; without it, or with the office down, the worker's Stop goes
through as before. `AGENT_OFFICE_KANBAN_STOP_GATE=off` (set when the office starts) turns it off; workers started earlier keep their old hook.
The worker shows as working in the 3D office and in /lite until the run ends, also while its background
agents or teammates still work, instead of flickering between done and working.

**Stop** interrupts a running turn (Esc into its terminal) and the worker stays at its desk; that is
normally all it takes. Only when Esc isn't confirmed in a few seconds (the agent doesn't rest and its log
shows no interrupt), or when the agent waits on background agents, is it restarted on its session at its
desk, which ends its helpers, and the conversation says so. Continue or a message then carries on in the same
terminal. A stopped worker keeps its desk (and counts towards the worker limit); **X** sends it home.
A worker that can't be restarted (no session yet) stays at its desk, with its agent ended if it was still working (R resumes it), and the conversation says so. A failed or interrupted phase waits with **Retry** (run it again)
and **Continue**. After an office restart a run is picked up again when its worker is still at
its desk; a run whose worker went away (or exited) is marked interrupted. When the whole office was shut down (Ctrl+C) and
started again, the agents' terminals died with it, and the runs that were mid-step **carry on by themselves**: each run is
finished as interrupted and its task goes back in the queue, keeping its slot under the project's limit (a second shutdown doesn't lose it), and
starts again 5 seconds apart (workers outside the kanban start 3 seconds apart), at its own desk, on its
session, with a prompt saying that the office was restarted and its background agents and teammates were stopped. A run whose
turn had already finished is not run again: its result is handled as if nothing happened. Tasks that wait for you (plan
approval, plan questions, a review decision, an agent asking something) stay waiting and nobody is nudged; for an agent that was
asking (also at a permission prompt), a note says to answer here to carry on, whatever else is gone. When the office's daily budget has paused hiring, nothing carries on by itself: the runs are only interrupted, with a note why. When the worktree or the agent's session is gone the run is not resumed: it is
interrupted with the reason, and **Retry** carries on in a fresh worktree or session. Settings → **Carry on after a restart**
(on by default; admins change it) turns the automatic part off: the cut-off runs are then only marked interrupted, to Retry by hand. The setting and the budget are looked at again when a queued run is about to start.

### Sending a task's worker home

A task's worker is an ordinary worker at a desk: **X** (or the CLI's `office-workers home`, the queue
making room, a meeting, leave-on-merge, moving the task back to To do or deleting it) sends it home, and the task hears about it. Moving a task that has workers back to To do is for whoever made it or an admin, as deleting is. Each
departure puts exactly one line in the task's conversation, saying who sent it home and what that
did:

- **The implementer, nothing running**: the task stays in its column. Sent home with *the task is
  done*, it goes to Done. A task in In progress with nothing running waits with Retry, and one waiting
  out a usage limit no longer carries on by itself (Retry when it should).
- **The implementer mid-run**: the run is stopped and the task waits with **Retry** (or goes to Done
  with *the task is done*).
- **The reviewer**: its review round is dropped (the additional reviewers' runs end with it). Comments that came in while it reviewed go to the
  agent now; otherwise the task goes to Review. Sending an *additional* reviewer home only leaves it out of the round: the round goes on without it.
- **Leave-on-merge** never picks a worker of a task in In progress or with a run going. When it sends
  one home, the task goes to Done only if every pull request linked to it has merged (none open or a
  draft); it also waits for the pull requests of the project's other repositories.
- **The worktree**: whatever you pick, it stays while another worker of the task sits in it or a run
  of the task is going (a Retry carries on there). When it was deleted, the task forgets it and its
  sessions, and keeps its branch if git still has it here or on origin: the next run gets a fresh
  worktree on that branch.

A task done this way sends its other workers at rest home too, as moving it to Done does.

A project runs at most *tasks at once* tasks (default 2); more are **queued** in In progress and start
when a slot frees up. A task made from the office's 📋 Task queue with **🗂️ Run as a kanban task** starts
the same way, at the next free desk (the queue's own *workers at once* doesn't count it), and the queue
board lists it under *Kanban on this floor* while it waits. A hire also needs a free desk on the project's floor and room under the office's
worker limit (`--max-workers`, Settings): when there's none, the start or the phase (a reviewer's
hire, say) is **queued** too, with a line saying why, and starts by itself as soon as a worker goes
home anywhere in the office (or at the next minute's look). A task counts once against the worker
limit: its reviewer never waits for the place its own implementer (still at its desk for the fixes)
holds, though it counts while it's there, so other hires still find the office full. A review round's additional reviewers are not
reviewers of that kind: each needs a free desk and its own place under the limit, and one that finds none is not queued but left out of the round. A queued run
keeps its task's slot of *tasks at once*, so more tasks don't start meanwhile and take the desks it's
waiting for. A queued start keeps the desk it was
started at; when that desk is taken by then, its worker sits at the next free one and the conversation
says so. Later hires (after a send-home, a Retry) prefer the task's desk when it's free. Stop takes a
task out of the queue, and so does moving it to Done (or the archive, or back to To do): a task out of
the process is never hired for. A send-home that isn't **X** (a move to Done, a reset) keeps a usage-limit wait's auto-resume: the task still
carries on by itself when the limit resets, on a new hire; only **X** in the office turns it off.

Every hire for a task runs as **the account that made the task**, on its own sign-ins, whoever set it
off: a comment, Continue, Approve, Retry, the queue or the usage-limit resume. Someone else's comment
is theirs, but the hire it causes is the creator's (and resumes the creator's session). A task with
no creator account (made on the shared password, or migrated) runs as whoever set it off, else on the
office's own sign-in. When the creator isn't signed in to Claude, the task waits (failed) with
upstream's sign-in message, saying whose sign-in is missing, instead of starting on the office's
sign-in: they sign in under ☰ → Your sign-ins, then Retry. Every
hire that cuts a worktree fetches the base branch first (each repository's), as upstream's hires do.
A repository with a *base branch* in the project's settings (the primary one included) gets its
worktree cut from that branch on origin, else from the local one, whatever its checkout is on; the
first prompt names it. When that branch is in neither, the start fails and says so. A repository
without one starts from the branch its checkout is on, as upstream.

When a task waits on a person, the office's team notifications (the Slack / Discord webhook of
Settings or `--webhook`) get one line per transition: "🗂️ #14 <title> needs plan approval / has
questions / is ready for review in <project>".

### UI testing

With **UI testing** on (the default; set for the office, a project or one task, see *Settings*), the
implementer of a task that changes what a user sees takes a screenshot of the view **before** it changes
any code and one of the same view **after**, and saves them with the task. It also tests the change in a
real browser with real user actions (click, type, submit, keyboard), checks the outcome, and says in its
summary what it tested and the result; pictures alone are not enough. This also holds for a backend or API
change (in the same repository or another one of the workspace) that alters what a view of one of the project's UIs shows or does: the
implementer finds the views that use what it changed, runs the UI against its changed code, tests those views and takes the pictures of
them. A refactoring, a migration or any change that alters nothing a view shows or does needs no testing. The UI's repository must be one of the task's
repositories for this: a task narrowed to the backend's repository has no UI to run, and says so in its summary. A task that doesn't touch
a UI, or what a view of one shows or does, gets none, and an agent that can't test or take a picture (the app doesn't start, it needs a login it
doesn't have, the UI that uses the change is not in its workspace) carries on and says in its summary what it could not test or capture and why. With it off, the
agent takes pictures only when the task's description or a comment asks for UI testing or screenshots.
Investigations take none. The on-request case (UI testing off), the reviewer's block and the fix rounds are
still about the pictures only.

- The images are files named `<subject>-before.png` and `<subject>-after.png` (png, jpg, jpeg or webp;
  lower-case letters, digits, `.`, `_` and `-`; at most 20 MB each and 40 a task) in the task's own
  folder, `<data>/kanban/grants/task-<id>/ui/`. A file with another name is not listed. The implementer uses the
  `kanban-ui-screenshots` skill for the testing too, with its flow runner and assertions, not only its
  screenshots, when it has it, else whatever the project has for driving its UI (a dev server and a
  headless browser, end-to-end tests, a storybook).
- A task in **several repositories** gets a folder per repository inside it, `ui/<repo id>/`, named in the
  prompt, and the agents save each picture in the folder of the repository whose UI it shows. The office then
  puts it only into that repository's pull request (see [Pull requests](#pull-requests)). A picture saved
  straight in `ui/` goes to every pull request of the task, as in a task with one repository, and so does
  one in a folder that is no repository of the project (one removed from it since, say).
- The task's **Images** tab shows them (see *The task window*), and **Remove** there takes one away, for
  instance before it reaches a pull request. A task started over keeps its old images until they are
  removed or retaken.
- The **reviewer** is given the list and looks at the images: a wrong UI in them is a finding, while missing
  images are only a note, never a reason to ask for changes.
- A **fix round**, a comment's work and a PR fix retake the after images under the same names when they
  change the view, and delete the ones that no longer apply.
- Once the task has a **pull request**, the office puts the images into its description (see
  [Pull requests](#pull-requests)).
- The blocks the agents are given are the four **UI testing** prompts (*Prompts*), editable like the rest (a tested pull-request review has three of its own, *PR testing*; its *PR testing · findings in the review* has the test's findings go among the review's others);
  one left empty adds nothing. An office or project that rewrote the *UI testing* prompt keeps its own text, and so
  still asks only for the pictures (and tests only a change in the UI's own code) until it updates or resets it.

The images may end up in a pull request, so the agents are told to use test data and test accounts. The
implementer is also told to test only an instance it started itself and to send nothing that writes to a
shared or production backend.
Look at the Images tab before pressing **Create PRs** if that matters.

The PR window's **Review** can test the change too (the *Also test the change* tick, see [Reviewing pull requests](#pull-requests)): one implementer first starts what the pull requests change and tests it as the project's pull-request review instructions say (a UI in a real browser, an API by calling its endpoints and also through the project's UIs that use what it changes, anything else through its entry point), in a task of its own. In a project of several repositories its workspace has a worktree of every git repository, also those with no pull request picked: a UI whose repository has none is run from its base branch, and only a path that could not be run at all because that UI lacks the part the change is for is marked NOT TESTED: a path that was run and went wrong is FAILED, a view the backend change breaks included. The pictures of a UI change or of the views a backend change affects (taken at the pull request's head only, never before pictures) are evidence and stay with the task: none goes into a pull request's description. When the review is posted on the pull requests, only the pictures in which a finding is visible are attached to its comment. Its test report goes to the reviewers. The tick keeps its stored name `uiTest`, and the prompts keep their `kanban.pr.uiTest*` ids, but they read *PR testing* in the prompt list. An office or project that rewrote them keeps its own text, and so still tests only the UI until it updates or resets them; a rewritten *PR testing · before a pull-request review* also keeps whatever it says about before pictures, so take them out of it yourself. The same goes for the *UI testing* prompts: an office or project that rewrote them keeps its own text until it updates or resets them.

### Settings

The kanban's settings are part of the office's Settings (from the ☰ menu in the 3D office, or from the
Settings button in the kanban's filter row, which opens the same window): **Kanban** holds the office-wide ones (*New
tasks*, *Reviews*, *Resume*, *Archive*, the secrets and the skills the office found), **Projects**
those of the project picked at its top (and **New project**, see [Projects and repositories](#projects-and-repositories)), in the tabs **Project**, **Issue sources**, **Skills**
and **Prompts**. Admins change them; everyone else sees them read-only. Changes apply to
tasks from their next phase. The review setting that applies to a task is the office's, the project's
over it, and the task's own over both.

| Setting | Where | Default | What it does |
|---|---|---|---|
| Agent, model, effort | Kanban → New tasks | Claude, its default | The implementer of new tasks. The default model applies only when the task uses the default agent. Where Codex is the agent (or the reviewer), the task view's Agent row and the create form show a small readout of the Codex plan's 5-hour and weekly use; it is read only while it's on screen (numbers it couldn't refresh, or older than ten minutes, say *as of* the time they were read) (see [Codex limits](features.md)). Antigravity has no such readout: the office shows no usage or limit numbers for it. Its model box suggests the models `agy models` lists (any slug can be typed), and effort is passed as `--effort` (*minimal* becomes `low`, *max* becomes `xhigh`). |
| Plan first | Kanban → New tasks | on | New tasks start with a plan. |
| Plan approval | Kanban → New tasks; Projects; per task | implement straight away | *implement straight away* (`auto`) or *wait for approval* (`manual`). Set on a task when it's made. |
| Review rounds | Kanban → New tasks | on | New tasks get reviewed. |
| UI testing | Kanban → New tasks; Projects → Project; per task | on | Implementers test the UI they change, or the views a backend or API change they make alters, in a real browser and save before and after screenshots of it (see [UI testing](#ui-testing)). A project chooses *Default*, *On* or *Off*; a task's own choice (the create form's tick box) goes over both, and a task without one follows its project. |
| Plan phase runs | Kanban → New tasks; Projects | plan mode | How the plan phase runs. *Plan mode* (the default): Claude's own plan mode, which cannot change files. *Auto mode*: Claude runs in auto mode with its file editing tools (and the plan-mode tools) off, and the office blocks the end of a plan turn that left uncommitted changes in the worktree. Codex plans in a read-only sandbox either way. Antigravity plans in `--mode plan` either way, which is advisory, not read-only. |
| Implementation runs | Kanban → New tasks; Projects | auto mode | How implement, fix, resume and PR phases run. *Auto mode*: Claude's auto mode, where a classifier reviews risky actions (Codex has no auto mode and runs without permission prompts, as *without permission prompts* does; neither has Antigravity, which always runs with `--dangerously-skip-permissions`). *Without permission prompts*: Claude's bypass mode; Codex with no approvals and no sandbox; Antigravity with all permissions. *In Codex's workspace sandbox* (`-s workspace-write -a never`) changes Codex; Claude then runs in bypass mode and Antigravity with all permissions. Reviews are not affected: they always run in bypass mode with the editing tools off. |
| Reviewer: agent, model, effort, focus | Kanban → Reviews; Projects; per task (not the focus) | Claude, no focus | Who reviews (the main reviewer). **Focus** is an optional viewpoint for its own review (suggestions: Correctness, Simplicity, Security; any text up to 40 characters); empty is an ordinary review. A project's own review settings with an empty Focus mean no focus, even if the office has one; a task has no focus of its own and inherits it. |
| Additional reviewers | Kanban → Reviews; Projects | none | Up to 4 more reviewers, each with its own agent, model, effort and optional focus (*Add a reviewer*; empty focus = an ordinary review). On a review round they all review at the same time and the main reviewer combines their results (see [The process](#the-process)). A project's own review settings replace the office's list, an empty list included; a task has no list of its own. |
| Rounds | Kanban → Reviews; Projects; per task | 2 | 1–10 review rounds. |
| Review the last fix too | Kanban → Reviews; Projects; per task | off | One more review after the last round's fix. |
| Keep the reviewer off the web | Kanban → Reviews; Projects | on | Claude reviewers get no WebFetch/WebSearch (Bash keeps the network, for `gh`). A Codex review round always runs in Codex's read-only sandbox (no network); a Codex multi-PR review in its workspace sandbox with the network on, for `gh`. An Antigravity review has no such restriction: it runs with all permissions in `--mode plan`, and the reviewer's contract is what keeps it read-only. |
| Resume after a usage limit or a network break | Kanban | on, 5 tries, 6 hours | A turn cut short by a usage limit or a lost connection is retried by itself: at the reset time the message names (plus a minute); for a Codex run whose message names none, when the last of the Codex account's windows at 100% starts over (plus a minute; it reads the account's numbers afresh when the limit hits, waiting at most 5 seconds; when the percentages lag behind Codex saying the limit is reached, the fullest window's reset is taken; a Codex week that is used up gives up straight away, naming when it resets); else after 5, 10, 20… minutes (at most an hour apart). It gives up after *tries at most* or *waits at most (hours)*, naming the reset time when it knows it; then it waits for Retry. |
| Archive done tasks after (days) | Kanban | 30 | 0 keeps them on the board. Checked at start-up and hourly. |
| Close idle agents after (hours) | Kanban | 2 | 0–168; 0 never closes them. See [Idle agents close](#idle-agents-close). |
| Code comment language | Projects → Project | English | What comments in the code are written in; *The project's own conventions* adds no rule (see [Languages](agents.md#languages)). |
| Conversation language, public language | Settings → Workers; public language also Projects → Project | unset (the task's language and the project's instructions) | What agents talk to you in, and what issues, PRs and commits are written in. Set, they replace the *Language* prompt with two rules (see [Languages](agents.md#languages)). |
| Environment and run instructions | Projects → Project (admin) | empty | How to set up and run the project's apps; the environment scripts are made from it. See [Environment scripts](#environment-scripts). |
| Project name | Projects → Project (admin) | the repository's or folder's name | See *Projects and repositories*. The id, folder and repository don't change. |
| Repositories, instructions, tasks at once | Projects → Project | — | See *Projects and repositories*. |

## Comments

The Conversation tab holds your comments, the agents' results, plans, questions, review findings and
the office's status lines. The comment box on top grows with what you write, and scrolls inside only
once it fills the pane. Each agent's comment is tinted by who wrote it, with a matching edge and an
*implementer* or *reviewer* chip (the role of the run that wrote it), so the two agents and your own
comments (blue) read apart at a glance. URLs are links (a URL written as `code` too), and for admins
so are file paths (`src/app.ts`, `src/app.ts:42`, `docs/x.md#L7`, an absolute path, or a lone
`package.json` as `code`, Windows paths, and a markdown link to a file such as `[app.ts](/repo/src/app.ts:42)`, which
for others is plain text rather than a link to a 404): a click opens the file in VS Code on the office's machine, at its line,
when it is a file in one of the task's folders (its worktrees, or its repositories' checkouts once
those are gone: a path into a removed worktree says so). The line needs the `code` command on the
PATH; without it the file opens at its top. A comment on a task in **In progress, Waiting or Review** puts the agent
back to work:

- The agent is at rest: the comment is its next turn (typed into its terminal, or a worker is hired
  again with the task's session and worktree). It doesn't wait for teammates that look busy in the log.
  In Waiting on the plan, it's an answer or a change request for the plan. A comment on a task whose plan run failed,
  was stopped or was interrupted carries on planning (the plan prompt with your comment), not the implementation.
- The implementer (Claude, Codex or Antigravity) is working: the comment is **typed into its terminal at once** ("Comment #12 from …
  while you work"), and it takes it into account in its current work; the run goes on and its answer is the
  result. The same when you comment while a run is held for a wait. Nothing is typed into a plan run (the
  plan is answered when it is ready), into an agent that is asking, or before the agent has taken its
  first prompt: those comments are queued.
- The agent is asking a question in its terminal: the comment is the answer, typed in there now (see
  above). Asking for a permission: the comment is queued until that turn is over.
- A review round is running, or the run is being stopped: the comment is queued (marked *waiting*), with
  a line saying so, and delivered at the next rest. Comments that came in during a review are worked on
  when the review cycle ends, and that work is reviewed again when the task has review on. A comment made
  while a Stop is under way is worked on as soon as the run has stopped; comments queued before the Stop stay
  put (only Retry or Continue carries them), also through the turn end of the run that follows.
- A comment's run that couldn't deliver it (its start failed, or you pressed Stop before the agent took
  it) puts it back in the queue; Retry and Continue carry it. The same for a run that took several queued
  comments from the queue.
- The reviewer reads your comments through the conversation file (see [The process](#the-process)); a comment still waiting in the queue is marked there as queued, so the reviewer doesn't count it against the implementer.

On To do, Done and archived tasks a comment is just kept; on a held task it takes the task off hold and starts a run, as on a waiting one. Comments take attachments too,
and so do the answer box and the plan's **Request changes** (**Ctrl/⌘ + Enter** sends). A file goes into the text where the cursor is (a `![Uploading …]` placeholder until it is uploaded, then its link; a picture shows in the comment, others are links), and the message carries the files whose links are still in the text when it is sent: delete a link and that file isn't sent (a file is uploaded unattached and belongs to the task or the comment only once the message is sent or the task saved, so a removed link leaves nothing behind). Comments from before this list their files below the text. An agent can read only its own task's files (copies in `kanban/grants/task-<id>/`). After upgrading, a live agent session started before this change is relaunched once at its next turn (its launch arguments change); until then a file sent into it may need a permission prompt.

In the 3D office, what you tell a task's **implementer** while the task is in progress, waiting or in
review is a comment too: **P** ("Message task #N"), the task's issue card dropped on its desk, and
**Ask** → that worker post it as a comment from you (`worker.prompt` with `asComment`), and the engine
follows and reviews the turn as above. Anything else typed at a worker (its terminal's say box, "Type
straight into the terminal instead", upstream's own prompts) goes into its terminal as keys and is not a
comment. For a task in To do, Done or the archive the office offers the ordinary prompt, and the server
refuses a comment sent there. A task's **reviewer** refuses comments ("… is reviewing task #N"). **R** on a task worker whose task waits with
Retry (stopped, failed, interrupted, a usage limit) is the task's Retry. The task's agent, model,
effort and review override can be changed whenever no run is going; the next phase picks them up, and a
new tool starts a fresh session with the task's handoff.

## The task window

Click a card (or Enter on it, or follow a `#123` link). A task with a worker opens in that worker's
terminal window, the one **E** opens in the 3D office: tabs **Terminal** and **Task #N**, and in
the header Esc, **Changes**, **VSCode** and the close button (a task on another project's floor takes you to that
floor first). The worker is the one at work: the reviewer while the task is in a review, else the
implementer; the task's **Open its terminal** switches to the other worker's window, and so do the
worker tabs in the terminal's tab row, one for each worker of the task (**Terminal** for the implementer,
**Reviewer · Claude** for the main reviewer, **Reviewer 2 · Codex** and so on for the additional reviewers).
When the window's worker goes home the task stays open in another worker's window (an additional
reviewer hands over to the main reviewer, else to the implementer). **Changes**
opens the task's Changes window and its **Terminal** comes back; all of these stay the same open
task, so `?task=` stays in the link. `&tab=terminal` opens the Terminal tab and `&tab=changes` the
Changes window (any other tab, `&tab=images` say, opens on the Task tab); the link's `&tab=` follows the window's tabs. A task without a worker, or whose worker
can't be reached, opens in a task window of its own (close button top right, Esc closes), with the tabs below and
**Open the terminal**, which swaps it for the worker's window. One task window is open at a time.
Closing it by the close button, Esc or the backdrop clears `?task=` from the link. The task's tab is kept in the
page's link (`&tab=`). Its head has
**Show in 3D**: the 3D office at the task's worker's desk (`/?floor=<project>&worker=<id>&desk=<id>`),
or on its floor when it has no worker, and, for admins, **VSCode**: the task's folder opened in VS
Code on the office's machine. A task with one repository opens its worktree; one with several opens all
its repositories' worktrees in one window, through a generated `.code-workspace` file (kept in
`<data>/kanban/workspaces/`); before the task has run (no worktree yet) it opens the project's
checkout(s). Every worker's terminal window (the 3D office's **E**, and `/lite`) has the same **VSCode**
in its header, for kanban workers and ordinary ones alike: an ordinary worker opens its worktree (or its
workspace of several repositories), or the floor's checkout when it has none. On a narrow screen the
button is just the icon. VS Code must be installed on the office's machine: on macOS in `/Applications` is
enough, elsewhere the `code` command must be on the PATH.

The window's **footer** has the task's actions on every tab. Left: **Move**, **Put on hold** and
**Delete**. Right: what carries the task on in its state, the main one last (bottom right):
**Start** and **Edit** (To do), **Stop** (while it runs), **Approve the plan** and **Request
changes**, **Retry now** (a usage limit), **Retry** and **Continue** (failed or interrupted),
**Continue without answering** (the plan's questions), **Run a review round** (in Review, and in Waiting
too when the task has a worktree and isn't waiting on its plan) and **Resume** (on hold: back to the column it was held from at once, with no dialog and no message, and nothing starts); **Create PRs** / **Push & update
PRs** (an implement task in Review, Waiting or Done) stand first in this group, plain except in Review. The main button is the one that was highlighted in each state before: **Start**,
**Approve the plan**, **Retry now**, **Retry** after a failure or an interruption (**Continue** is plain
beside it), **Continue** after any other wait, **Create PRs** / **Push & update PRs** in Review (in the other states they are plain, at the left of the group), and **Resume**
on hold; **Continue without answering**, an agent that is asking, a running task, Done and the archive have none. **Fix PRs**, **Resolve conflicts**, **Find PRs** and **Review these N PRs together** stay on
the Pull requests tab. Its tabs:

- **Overview**: a banner first (what it waits for, with the answer box under it, a usage limit's
  countdown, or **Open the plan** when the plan waits for approval; for a task on hold, why and until
  when), then the description, the acceptance criteria as a list, **Reports** (an investigation's report
  files: shown in place, Markdown rendered, or downloaded) and attachments. Beside it is the **Details**
  rail: project, repositories, issues (every linked one, the primary first), type, agent, plan, review rounds, UI testing (on or off, as it applies to the task), branch, workspace and tags, then
  who made it and when, since when it waits and the queued comments (under 900 px of width the rail
  drops under the content). **Change the agent** in the rail picks the task's agent, model and effort
  whenever nothing runs; the office may refuse it (the reason shows as a message). The next phase runs
  on the new ones: a new agent is hired for another agent, and the worker at the desk is restarted on its
  session with the new model and effort.
- **Conversation**: see *Comments*.
- **Plan**: every version (draft, accepted, superseded), and on a draft that waits for you the box
  that asks for changes (text and files, **Send**); approving it is the footer's button.
- **Runs**: each phase run (phase, round, role, agent, status, verdict), and the task's history. In a review round with additional reviewers the list has a reviewer run for each of them, with its own agent, status and verdict, and two for the main reviewer: its own review and the combining.
- **Terminal**: the task worker's live terminal, as at its desk (you can type in it). A task on
  another project's floor takes you to that floor first.
- **Changes**: the task's **Changes view**, the same one **C** (or Changes in the worker's window)
  opens in the 3D office: upstream's Changes window with a tab per repository of the task (and its PR
  number), the changed files down the left and one file's diff on the right. The files are a folder
  tree by default (a folder that only holds one folder is joined to it in one row, like `src/client`;
  click a folder to close or open it); a **Tree** / **List** switch above the files turns the flat list
  of paths back on, and the browser remembers the choice. j/k and the arrows move through the files in
  the order shown, and open a closed folder they step into,
  and **All changes** (the branch against its base, `origin/<base>` or the local base), **Per commit**
  (the branch's commits, the newest picked, each with its own files) and, while the task's worktree
  has uncommitted work, **Uncommitted (n)** (the worktree against its HEAD commit). While the task's
  worker is on this page's floor, All changes follows its checkout live, with upstream's **Commit…**,
  **Discard all** and **Open PR…**; otherwise the office reads the task's worktree while there is
  one, else the task's branch in the project's checkout (fetched from origin in the background now and
  then, never waited for), read-only, with Refresh to read again. Per commit and Uncommitted are always read
  that way, again whenever the live checkout changes (a new commit, an amend, an edit). A diff over
  2 MB is cut. **Compare to**, next to the repository tabs, picks the branch the changes are measured
  against: **Default** is the repository's base branch (the project's **Base branch** setting, else
  the branch the task's worktree was cut from), and the list has the repository's other branches,
  the most recently committed first. The choice is yours alone: the browser remembers it for that
  task and repository. While another branch than the default is picked, the repository is shown
  read-only from the office's own reading (All changes is then the branch's commits against that
  branch, uncommitted work stays under Uncommitted, and Refresh reads again); pick Default to follow
  the worker live again, with Commit…, Discard all and Open PR…. The office's own Changes window measures a worker from the branch the office was opened on; when
  that is another branch than the repository's default base (the project's Base branch setting names
  another), the repository is shown read-only from the office's reading here too, so that Default
  always means the base branch. The same whenever the two don't measure from the same commit (the local base branch is ahead of
  origin's, say, or the branch was rebased since its worktree was cut). Or when they do, but the
  branch the office's window names and would open the pull request against is not the default base. Commit…, Discard all and Open PR… are not offered then, here or in the window **C** opens at the
  task's worker (it is this same view): the worker commits and opens its pull request itself as the task goes on. A branch that
  shares no history with the task's branch has nothing to compare, and the view says so. The 3D worker window's Task tab has no Changes tab: its header's Changes is it.
- **Images**: the before and after screenshots of the task's UI changes (see [UI testing](#ui-testing)),
  with their number on the tab. Each view is a row with **Before** and **After** side by side (one under
  the other in a narrow window); a side without a picture says so (a new view has no before). A picture
  opens full size in a new browser tab. **Refresh** reads the folder again (the tab also does when the
  task changes and when it is opened), and **Remove** deletes one image after asking in place; a visitor
  of a shared office sees the images but can't remove them. An empty tab says what goes there. The tab is
  in every task view, the 3D worker window's too, and `&tab=images` opens it. Pictures of a task in several
  repositories are grouped under their repository's name, the ones saved straight in `ui/` first under
  **All repositories**. Only folders named like one of the project's repositories are read.
- **Pull requests**: the task's pull requests with their state and, for an open or draft one, its **Review** (approved, changes requested or review required, and the number of unresolved review comments), **Fix PRs**, **Fetch review comments** and **Resolve conflicts** (with open PRs), and
  **Review these N PRs together**, and **Find PRs** (on this tab only, not on an archived task). Under the table are the **Review comments** the implementer fetched, by pull request: each with who wrote it and where (a link to the comment), its text, and four rows (**What it means**, **Valid**, **Caused by this task**, **Worth fixing**). A row is one remark: a comment or review that makes several (a numbered list of findings, say) is listed as a row for each, marked **Remark N** and decided on its own, and a remark made in more than one place is listed once ("N duplicate remarks were left out" under the list when the office left some out itself). You pick **Fix**, **Don't fix** or **Other** for each (the text box is required for Other and an optional extra instruction otherwise; nothing is picked for you) and press **Send to the implementer**. What you have filled in stays while the page is open; once sent, the list shows your decisions read-only ([Pull requests](#pull-requests)). A fetch that is parked (a usage limit, a question of the agent's, a stop) shows **The fetch of the review comments is waiting** with the task's reason instead of the reading line, and a fetch that changed files although it only reads shows **The fetch left changes behind** with what changed, above the list or the failure.
  A row's repository name opens the pull request in the office's pull request window; a pull request that is no longer on the board (a merged one past its short history) is read from its host. For a project on another floor the page goes to that floor first, as the Pull requests board does; when that is not possible (the floor is not open, the 3D office, which does not travel from here, or the host cannot be read) a note says why and nothing opens: the number is the way to its host then. A page that moved to another floor while the pull request was being read opens nothing. The number opens it on the host.
  Each row ends with a button that unlinks the pull request from the task after a confirmation (the PR
  itself is untouched); the office does not link an unlinked PR again by itself, while Find PRs or
  **Link selected** brings it back. Find PRs is for a PR the office didn't link by itself: a task that
  is already Done, a merged PR, a PR older than the task, or one the board's floor doesn't list. It
  searches the task's repositories (an answer takes 18 s at most) and links at once the PRs of the
  task's own branches that are open or draft, or were made after the task, in any state (merged and
  closed too), skipping the target branch, forks and PRs that belong to another task. What it is less
  sure of is not linked on its own: a PR that only mentions the ticket (several tasks can share one),
  and a merged or closed PR from the task's branch that is older than the task (a branch like staging
  has many), and a PR on a branch another task uses too (it may be theirs). A window titled with the task's number (and its title below) lists them with their state and branch, you tick the ones that are this task's and
  press **Link selected**; one go links 20 at most (the window counts when there are more, and the rest wait for another search). A repository that couldn't be searched, a half of a search that failed (the task's branch list: one outside the newest 100 may be missing; the newest-100 list: ticket matches may be missing), or a PR it left out, is told in a message. If the task view was closed or another task opened before the answer came, no window opens over it: a message naming the task says to use Find PRs again from its PRs tab.
- **Issue**: the issues the task links to (Jira keys, `gh:owner/repo#12`, up to 20; the first is the primary one, marked), as a row of chips with the selected one shown below as the issue window
  shows it: the title, the text, a Jira issue's sub-tasks, status, assignee and comments, with the same actions (see *Working on an issue*)
  and a **Refresh** that reads it from the source again. A task without an issue says so; an issue
  the sources can't find or you can't read shows the ticket, the reason and **Retry**. The tab
  is also where the task's issues are set or changed, at any status but the archive (so after the task
  has started too): **Add issue** picks one from the project's issues
  (the picker of the new-task form; an issue that has another task can't be picked),
  **Type a key** adds a key and an optional link typed by hand (for a project without an issue
  source, or an issue that isn't on the list), the ✕ on a chip unlinks that issue after a confirmation, and **Make primary** moves the selected one to the front (the primary is the one the branch name, the card, `OFFICE_TASK_TICKET` and `/api/v1` `ticketId` use). Only the task's list of issues changes: the
  task's title and text stay, and nothing is done to either issue at its source. The one change that reaches
  GitHub is the closing line of the task's PR: `Closes #8` is added for each GitHub issue linked, and the line the office
  itself added for an issue taken off is taken out (see *Closing the issue*). The tab is in the
  embedded task window too (the 3D office's as well), and `&tab=issue` opens it.

The panel is the **shared task view** (`src/client/kanban/taskview.ts`, with its panes in `task*.ts`), which the 3D office uses too
(a window of its own, or a tab of the worker window). There it has no Terminal tab (the worker
window has the terminal, whose tab bar also has **+ New tab** for shell tabs in the worker's folder, see [Features](features.md)), no Edit or Move, no close button of its own in the worker window (that window's header has it), and an **Open in the kanban** link (it opens the kanban in the same window) instead of Show in 3D (and no VSCode: the worker
window's header has it).

The office's own links (its buttons, and links in descriptions, comments and issue texts) open in the same window, so you don't get a second character in the office; external links and attachments open in a new tab. On the kanban page a link to a task (`/kanban?task=12`) in a description or comment opens it in the panel, as `#12` does, so a half-written comment isn't lost to a reload.

## The kanban's other windows

Every window of the kanban is built the same way (`ui/shell.ts`, see [Code layout](code-layout.md#stylesheets)): a header with its title (and the task's or issue's id) and the close button at the top right, a body, and a footer whose main button stands last on the right, with **Cancel** beside it as a quiet button. Esc and the close button close it (in the 3D office you are back to looking around at once). Icons are drawn from one set, never emoji, and the wording is the same everywhere: **Cancel**, **Create and start**, **Hire and start**, **Create task**, **Refresh**, **Retry**, **Open the terminal**, **Send**.

Every action button of the task window and of a pull request's window says what it does in a tooltip, and so do the main buttons of the dialogs they open to put a task on hold and to link, review, merge, close or label pull requests: rest the pointer on the button for a moment, or move to it with Tab. A greyed-out button's tooltip says why it can't be pressed now. The tooltip goes away when you press the button, press Esc or move on, and a redraw of the window doesn't bring it back; it doesn't show on a touch screen. A plain confirmation (**Delete**, **Unlink**) and **Cancel** have none: the dialog's own text says what the button does.

- **Move** (from a card's Move button or **M**): a short list of columns, each with its icon; the one the task is in says *Current*, and the ones it can't go to are greyed out with the reason. The arrow keys move through it.
- **Put on hold**: *What is it waiting for?* and *Hold until* (both optional), **Cancel** and **Put on hold**; Resume only changes the state, so it asks nothing.
- **Delete, Send home and the like** ask first in a small window with a warning icon: **Cancel** and one red button named for what it does.
- **Issues** (the top bar, or **Select issue** in the new-task form): a filter row (search and chips for source, status, label and assignee), **Refresh**, **Browse all**, then a row per issue with **Task #N** (opens the task made from it) or **Create task**; the footer counts the issues. A Jira row shows its type (Story, Bug, Sub-task) before the key, and a sub-task sits indented under its parent. When the parent is not in the list (someone else's, done, or filtered out), a low dimmed line with its type, key and title stands in for it above its sub-tasks; it is not counted. The search also matches an issue's type and its parent's key and title, so "bug" lists the bugs and a story's key or title finds its sub-tasks. Rows of other sources stay flat. Picking an issue for a new task shows **Select** instead.
- **An issue's window**: its key, status and the quiet **Refresh** in the header, the description and comments in the body, **Status** and **Assignee** in the rail beside it (and **Epic** when the issue is in one, or **Parent** when it has a parent that is not an epic, such as a sub-task's story), and in the footer **Open in Jira** / **Open on GitHub** (or Azure Boards) on the left and, on the right, a link to the task made from it (once there is one), **Create task** and **Create and start**.
- **Find / Link PRs**: a list of pull requests to tick, *N of M selected* in the footer, **Cancel** and **Link selected**.
- **A pull request's window** (the PR board): its title, state and review on top, the tabs **Conversation** and **Files changed**, the details rail (task, worker, review, changes, labels, updated) with *Hand it to a worker* (**Review**, a kanban task with the PR checked out and two ticks, to post the review on the PR and to test what it changes first; **Review panel**, the meeting form; **Fix comments and merge**, **Fix via task #N**, **Ask a worker**), and in the footer **Open on GitHub** on the left and **Close pull request** and **Merge** on the right.
- **Changes**: the repositories as tabs, the modes (**All changes**, **Per commit**, **Uncommitted**) and **Refresh**, the files (as a folder tree or a flat list) and the diff, and in the footer **Discard all**, **Commit…** and **Open PR…**.
- **Settings**: a window with the categories down the side (**You**, **Sound & voice**, **Notifications**, **Building**, **Workers**, **Kanban**, **Projects**, **Multiplayer**); the kanban's two are described under [Settings](#settings).

## Projects and repositories

A project is a floor of the building. The floor's own checkout is the **primary** repository; a floor
without more repositories is a one-repository project, as in upstream agent-office. The kanban's project
pickers (the board's top bar, New task, Settings → Projects and the prompt scope) list the projects the way the
elevator does: top floor first, under their GitHub owner (or Local).

An admin can create a project: Settings → **Projects** → **New project**, then either a **local
folder** (its full path on the office's machine, `~` works) or a **GitHub repository** to clone. A folder
is used as it is: nothing is cloned, and it needn't be a git repository. The office keeps its data in
`<folder>/.agent-office`. Paths that are refused: a relative one, one that doesn't exist or isn't a
folder, `/` and your home folder, a folder that is or holds the office's data folder (`.agent-office`, so
the office's home too), the workspace folder or a folder that contains it, and a folder that already is a
floor or is inside or contains one (the same folder under another name or case counts), anything inside the data folder, and the private folders of your account (hidden folders straight under home, anything in or around `~/.ssh`, `~/.aws`, `~/.gnupg` and `~/.config`). Adding a folder with git means the office and its agents work in that repository with its own config, so add only folders you trust; the office's automatic git calls run with its file-system monitor and hooks turned off and with no external diff or text-conversion programs. A folder with git gets its `origin`'s GitHub
repository for its issues and PRs; one without has no worktrees, branches or PRs, and the issue and PR
boards say it isn't a git repository (the kanban's own tasks work, see *Limits*). The 3D office's elevator
does the same: type the path (starting with `/` or `~`) into its search box and press **Add folder**.

Only admins add a folder, since it gives the project's agents that folder on the office's machine. An
admin is an account with the admin role or, while the office has no accounts, anyone signed in with the
shared office password. An office started in a subfolder of a git repository (`agent-office <dir>`)
keeps running git there as before, while the kanban treats that project as a folder project (no
worktrees); a folder added later that has no `.git` of its own doesn't borrow the repository around it: the
office only adds `.agent-office/` to that repository's exclude list and otherwise never uses its git.

An admin can rename a project: Settings → **Projects** → **Project** → **Project name** →
**Rename** (1-100 characters, not another project's name, in any case). The name shows in the elevator,
the top bar, the board and the agents' prompts; the project's id, folder and GitHub repository stay.
Agents already running keep the old name in the prompts they were sent; the next phase uses the new
one. A primary repository called after the project (as it is until someone names it otherwise) is
renamed with it, unless one of the project's other repositories already has the new name.

Settings → **Projects** (pick the project at the top) → **Project** → **Repositories**: **Add a local
repository** with its absolute folder, then name, kind (git or folder), GitHub `owner/name`, base
branch and instructions for work in it (a repository's instructions are written to a file the agents read, see below), and **Save repositories**. At most 8 besides the primary.
The primary's folder is changed from the elevator in the 3D office, not here. When the floor knows
its GitHub repository (it was added from GitHub, or its checkout has one), that is the primary's
`owner/name`, shown read-only: saving another is refused ("The floor's own repository is
owner/name; add another repository instead, or re-add the floor"). A floor without one (a local
checkout not on GitHub) takes the `owner/name` saved for the primary, and the kanban uses it
everywhere it needs the primary's repository: the issue sources' repositories, the PR bundles and
reviews, linking the agent's `PR:` lines, and the prompts' list of repositories. Another git
repository with an empty GitHub field follows its checkout's `origin` (github.com only): the PR
board, the kanban's PR features and the GitHub issue sources use that `owner/name`, and the field
shows it as its placeholder. The origin is only a fallback: pin an `owner/name` in the field to lock
the repository, so a changed `origin` (say `git remote set-url` in a worktree, which shares
`.git/config`) can't redirect what the office polls and acts on.
Saving the form keeps the field empty; type an `owner/name` to pin one.

A task gets a worktree of each git repository it works in, all on the same branch (named by the
project's *Branch naming* instructions, else `kanban/<primary ticket or task id>-<slug>`; with a public language set the default prompt also asks for the slug in that language, and a rewrite of the *Branch naming* prompt can use `{{slugNote}}` for that line, which is empty otherwise and then leaves no blank line). A *folder*
repository has no worktree: the agent works in the folder itself. The same page has the project's
general, testing and pull-request review instructions, *tasks at once*, and the project's own
plan approval, implementation mode and review settings.

The project's general and testing instructions and each repository's instructions are written to files
under `<data>/kanban/instructions/<project>/` (`general.md`, `testing.md`, `pr-review.md`, `repo-<id>.md`; read-only, and
only for the parts that have text), and every prompt that starts or continues work names them: the agent
is told to read the general file first, the testing file before it tests or verifies anything, and a
repository's file before it works there (a pull request review gets those of the repositories in the
pull requests). The prompts carry the paths, not the text, so an edit in the settings reaches a task
that is already under way the next time its agent reads the file.

The **Pull-request review** instructions (Projects → Project → Instructions) are meant for the tester of a pull-request review: what to test and how (the UI, an API's endpoints, something else), how to start the project's environments and how to prepare the data for a test, for example to take a copy of the database that the tester may add data to, so that the situation of a bug can be made there and tested against. They are written to `instructions/<project>/pr-review.md` (only when they have text) and are given only to the tester of a pull-request review (the *Also test the change* tick), which is told to read the file before it starts anything or prepares any data: no other agent, and no other prompt, mentions them. If the file cannot be written, the text goes into the tester's prompt instead.

**Write with AI** (admins): the *Debugging and testing* and *Pull-request review* boxes have a second small button beside **Expand**, while the pointer is on the box or it has the focus (**Alt + Shift + Enter** in the box does the same). It asks the office to have Claude read the project's repositories and write the instructions. An empty box is written from the repositories; a box with text is completed and put under headings, keeping what you wrote (the text as it is in the box now, saved or not). It is always Claude, whatever the office's default agent is, and it only reads: it gets the project's repository folders and tools that read and search files, nothing that writes or runs anything. Within those folders it can read every file, env files included. It can take a few minutes; meanwhile a line under the box says so and has **Cancel**, the box stays yours to edit, and only one of the two boxes is written at a time. Stay on the project's settings page while it runs: opening another project or another page of the settings, or closing the settings, cancels the writing (a notice says so). The result opens in a review window, where you can edit it: **Use this text** puts it in the box in place of what is there, **Discard** leaves the box as it is and goes back to the settings. **Esc** and the ✕ leave the box as it is too; on the kanban page they go back to the settings, and in the 3D office they close the settings as well, so you are straight back in mouse-look. What you had changed in the project's instruction boxes without saving is kept (in the page's memory, until it is reloaded) and is back in those boxes when you next look at that project's instructions, still unsaved; a box you had not changed is left alone, so a text someone else saved meanwhile stays; other unsaved settings are dropped, as when the settings are closed. Nothing is saved until you press **Save** in the settings. Read the text before you use it: it becomes a standing instruction for every agent of the project, so check that it is true of your project and that it holds no passwords, tokens or other secrets (nothing checks that for you).
 The files are brought up to date when
the settings are saved and again whenever a prompt is composed. If a file cannot be written, that part
goes into the prompt as text instead. A comment typed into an agent that is at work carries the same
reference, after the comment's text. After upgrading, a Claude session started before this change is
relaunched once at its next prompt (its launch arguments gain the folder), and a comment to an agent at
work waits for that turn to end the first time. A project or office rewrite of the *general*, *testing*
or *repository* part of the instructions made before this change now applies only to the text form:
rewrite the matching *file* part to change the usual wording.

With several repositories, the floor's issues and PR boards show every repository's cards with a
repository chip. The issues board has a repository filter; the PR board (E at the board) has a tab
per repository of the project below its header (All, then every repository, with its open PRs, if any).

Beside the tabs (on a one-repository floor too), **All / Mine / To review** narrows the PR board to your
own pull requests, in the picked tab or across all of them, and the tabs count only what it leaves. *Mine* is a PR
authored by your GitHub login (your own GitHub sign-in in Your sign-ins; on the shared password, or with the
office's sign-in, the office's own `gh` login), or one the office opened for you under its account: a PR linked to a
kanban task you made (the project's tasks that aren't archived), one from a worker you hired at a desk, or one whose
description says *Opened from Agent Office by* your name. An account without a GitHub sign-in of its own gets only
the second kind, so the office's PRs don't all count as everyone's. *To review* is the PRs whose review is asked of
your login (a team's request doesn't count), and it is off without a login. With nothing of yours open, the board
says so above the columns (merged and closed ones still show). The choice is kept in your browser, the same on every
floor; a visitor always sees every PR.

## Issue sources

Settings → **Projects** → **Issue sources**, per project: **GitHub repositories**, a **GitHub project** (Projects
v2), **Jira** or **Azure Boards**, up to 10 per project. **Issues** on the board lists them (search, and filter by
source, status, label and assignee); **Create task** makes a task in To do from one (title, a *Source:* link, the ticket key and link, and the body where the worker can't read the issue itself, see *Issue text and the worker*); an issue counts as having a task whichever place it has among the task's issues; an open GitHub issue nobody has is assigned to you then (as taking a card does), but only under your own GitHub sign-in; without one, or with an assignee already, it is left alone. An issue already made into a task shows its number
instead, and is never made twice.

A Jira issue in the list carries its type and its parent. **Issues** shows the type as a chip, puts a sub-task under its parent, and, when the parent is not in the list, shows it as a dimmed header line for the sub-tasks; GitHub and Azure Boards rows are not grouped. The list asks Jira for no more than before: the parent's title and type come with each sub-task.

**Starting a task from an issue**, from anywhere (the issue window, the board, the API, `office-tasks`, the queue, taking a card at a desk), takes the issue (a started kanban task takes every issue it links, each assigned and moved on its own): it is assigned to the person who started it and moved to **In progress** on the project's GitHub Project boards that are issue sources (the board's own Status field). The option is found by name: *In progress*, *In-progress*, *Doing*, *Started*, *Working*, *WIP*, *Ongoing*, *Käynnissä* or *Työn alla*; an item already on it, or past it (Review, Done), is not moved, and a board without such an option gives a warning. Moving a Status needs `gh auth refresh -s project` on the machine whose sign-in is used. Whose gh does it: the person's own GitHub sign-in assigns and moves the Status. Someone with no account (the shared password), or whose gh is the office's by an admin's choice, has the office's gh as theirs: the Status moves under it (and a queue task or a card at a desk assigns under it too), but a kanban task is never assigned under the office's gh. Someone with an account but no GitHub sign-in gets neither: nobody is assigned, the Status does not move, and a warning says why (the Status is a write to GitHub like the assignment, so the office's shared gh is never lent to them). This holds for starting a kanban task (the issue window, the board, the API, `office-tasks`), a queue task, a card taken at a desk and a worker hired for an issue by another agent (`office-workers hire --issue`, `hire_worker`). A pull request, or an issue that is closed on GitHub now (asked fresh, not from the cached list), is left alone: nobody is assigned and no Status moves. A failed assignment doesn't stop the Status move (both are reported), and a GitHub Project draft only has its Status moved. A task made without starting only assigns.

| Source | Filters | Needs |
|---|---|---|
| GitHub repositories | repositories (none picked: every repository of the project with a GitHub remote), assignee (`@me` or a login), labels (all of them), state (open, closed, all) | `gh` signed in on the office's machine |
| GitHub project | owner (user or organisation), project number, assignee (`@me` or a login), status, iteration | `gh auth refresh -s read:project` on the office's machine: `gh` doesn't ask for that scope by default |
| Jira | site (`yourteam.atlassian.net`), project keys, assignee (`me`, an account id or e-mail), epic, labels, status categories to leave out (default *Done*), extra JQL (no ORDER BY) A Jira connection for the site in Settings → **Kanban** → **Jira connections** (below). The source's **Connection** is *Automatic* (the first connection for its site) or one picked by name. |
| Azure Boards | organisation, project, assignee (`@Me` or a name or e-mail), work item types, area path, completed ones too, extra WIQL condition (no ORDER BY) | The office's Azure DevOps token for the organisation in ☰ → **Your sign-ins** to read it; yours (else the office's) to change a card, see [Repositories on Azure DevOps and Bitbucket](hosting.md#azure-boards). Status, comments and assignee change as you. |

**Jira connections.** Settings → **Kanban** → **Jira connections** lists the office's Jira
connections, each a name, a site, an e-mail and an API token (id.atlassian.com → Security → API tokens),
so different projects can use different Jira instances (`company.atlassian.net` for one customer,
`customer.atlassian.net` for another), or different accounts on one site. Admins add, edit, remove and
**Test** them (*Connected as …*, Jira's name for the token's account); a token is never shown again, and
editing one keeps its e-mail and token unless new ones are typed, except that a changed site needs the
e-mail and the token again. A Jira source uses the connection picked in its **Connection** field, or, on *Automatic*,
the first connection (oldest) for its site; every Jira call of the source (fetching, Browse, status,
comments, assignee) goes through that connection, and a token only ever goes to the site it was given
for: a picked connection for another site, a removed one, or no connection for the site is an error on
the source, not a fallback. `currentUser()` / *me* in a source's assignee filter is the connection's
account. Changing the connections fetches the projects' Jira issues again at once. An office that had
the one Jira token from before keeps it as a connection named after its site, with nothing to re-enter.
Issue keys tell issues apart without their site, so when a project's Jira sources are on different
sites, each needs project keys and no key may be on two sites (saving them says so). An issue opened in
Browse is changed through the source it was opened from (so its connection's account), one from the
list through the source that listed it.

Issues are fetched again every 90 seconds while someone looks at them, every 10 minutes otherwise, and
with **Refresh**. Keys: `gh:owner/repo#12` (GitHub issues), `ghp:<owner>/<number>#<item>` (project
draft issues), the Jira key, `ab:<org>/<project>#123` (Azure Boards work items, not browsable).

### Browsing all issues

**Issues** lists what the sources' own filters let through (your assigned issues, say). To see
everything of a Jira project or a GitHub project board, press **Browse all** in the **Issues**
window's header (it is there when the project has a Jira source with project keys, or a GitHub project
source). In the 3D office and `/lite` it is the **Browse** button of the Issues board. A project with
several browsable sources has a picker for which one to browse; a Jira source without project keys is
listed greyed out (*add project keys to the Jira source*), because the Jira token reaches the whole
site and the office only ever shows the source's own projects.

- **Filters.** Search text (a key such as `UYT-12` works too), status category (open by default, new,
  in progress, done, all), status, assignee (anyone, nobody, **Me** or a person), issue type, labels,
  and per source: Jira fix version, sprint (or *open sprints*) and epic, GitHub iteration.
- **Raw JQL** (Jira). A box for extra JQL, added to the filters with AND. It must be one complete
  expression (balanced quotes and parentheses, no backslash outside quotes, no `ORDER BY`: the office
  sorts by the last update) and is added after the source's project keys. As a second guard, issues
  outside the source's projects are dropped from the results. Counts aren't shown while raw JQL is in use.
- **Me.** On Jira it is the account you pinned with **This is me** (in an issue's assignee panel; per
  site, in your browser); until you have pinned one the option says so. On GitHub it is your own GitHub
  sign-in.
- **The tree.** Jira: fix version → epic → story or task → sub-tasks. Released versions are collapsed
  into one node, and issues without a version or an epic are under *No version* and *No epic* (a site that
  still uses the old *Epic Link* field lists everything under *No epic*). GitHub: the board's iteration
  (or its Status, when it has no iterations) → items → sub-issues.
- **Sub-tasks in searches.** A node lists its stories and tasks, and under each one the sub-tasks that
  match the filters (all of its sub-tasks with the status filter on *All*). Search or filter by text,
  type, status, assignee, label, sprint or JQL and a story that doesn't match itself but has a matching
  sub-task is listed too, dimmed, only to hold it. That lookup covers the 100 matching sub-tasks last
  updated: narrow the search further when one is missing (the story's own sub-tasks are one click away).
  With the status filter alone (*Open*, the default, *To do*, ...), the stories' own status decides, so
  an open sub-task under a *Done* story shows only when you pick *All*. Pick the type *Sub-task* or type a
  sub-task's key to find one. *No epic* lists the issues with no epic (not the epics). Your own JQL may
  call only `currentUser()`, `openSprints()`, `closedSprints()`, `futureSprints()`,
  `subTaskIssueTypes()`, `standardIssueTypes()`, `now()` and the `startOf…()`/`endOf…()` day, week,
  month and year functions. A completed GitHub iteration chosen in the iteration filter shows its own node.
- **Counts and pages.** Opening a node fetches its first page; the counts are asked for one at a time,
  are approximate on Jira and show nothing when the source can't tell. On Jira a version or epic node
  counts its stories and tasks that match (sub-tasks show under them, uncounted, as in an epic's
  done/total); with any filter beyond the status (search, type, assignee and so on) it shows no count,
  since the listed stories then include ones with a matching sub-task, which a count can't follow. **Load more** fetches the next page.
- **Needs.** Jira: a Jira connection for the source in Settings → Kanban (as for the other Jira features). GitHub project:
  `gh auth refresh -s read:project` on the office's machine; without it the window says so.

Click an issue to open it. On the kanban page that is the issue window (*Working on an issue*), with
**Create task** and **Create and start**, which makes the task and starts it at a free desk in one go
(*Create and start* is also what a failed start reports: the task is made and waits in To do). In 3D and
`/lite` it is the card window: its status and assignee in the rail and its comments under the text, **Create and start** (a kanban task for it, started at a free desk) as the main button where the office has the kanban, otherwise **Hand to a
worker**, and **Add to queue**, **Meeting** and **Pick it up**, as for any other card. Closing it
returns to the browse window. An issue opened from Browse stays open to changes whether or not the
sources' list holds it, and it can be queued, carried or handed to a worker even if the source's filters
leave it off the board: its text then reaches the agent's prompt once a person starts it.

### Working on an issue

Click an issue's title in **Issues** to open its window (a task made from an issue shows the same panel in its own **Issue** tab): the text, and three things you can do to
the issue itself, without leaving the office. In the 3D office the same panel is in the window of a
Jira or project card, and a numbered GitHub issue of the project (upstream's issue window, which has
its own comments and close) gets its **status** and **assignee** there.

- **Status.** Jira: the issue's own transitions, whatever the project's workflow calls them. One that
  asks for fields (a resolution, say) is listed but disabled: *do it in Jira*. GitHub issue: the
  Status options of the project's GitHub boards that hold it (grouped by board), then **Close
  (completed)**, **Close (not planned)** or **Reopen** (which of them is read from GitHub: it is closed or open now). A pull request only has the board's Status.
  A project draft: its board's Status.
- **Comments.** The newest 50, oldest first, and a box to add one (Enter makes a new line,
  Ctrl/⌘ + Enter sends). A comment is posted exactly as you wrote it: the office adds no
  signature or other text to it. A draft has no comments.
- **Sub-tasks.** A Jira issue's window lists its child issues (its sub-tasks, or the issues of an epic) between the text and
  the comments: a status chip, the key linking to Jira, the title, the assignee, and **Task #N** when a kanban task was
  made from it (it opens that task). Up to 100, with *More in Jira* when there are more; the list is hidden when the issue
  has none, and for GitHub issues and visitors from another office. The heading says *Child issues* when one of them
  is not a sub-task, and counts how many are done. Only children that a Jira source of the project covers are listed. The same
  list is in the task's **Issue** tab and in the window of a Jira card on the 3D board.
- **Assignee.** **Assign to me**, **Someone else…** (a search of who can be assigned) or **Unassign**.
  On GitHub it makes the person the only assignee, and **Assign to me** needs your own GitHub sign-in
  (under the office's `gh` pick yourself from the list instead). Jira's token is everyone's, so the office can't know
  which Jira user you are: pick yourself once and pin it (**This is me**); your browser remembers
  it per site and **Assign to me** uses it. A draft can't be assigned: convert it to an issue on GitHub.

Whose sign-in is used: **Jira** always the source's Jira connection in Settings → Kanban, so every Jira change
(transitions, assignee, comments) is made as *that token's* Jira account, whoever clicked; who it was is told by the floor toast and the task
line only (a comment goes out as written, without a name added). Scope that token's permissions in Jira accordingly. **GitHub** writes use your own sign-in (☰ → Your sign-ins), or the office's `gh` when an admin chose that for you; with neither they say why and do
nothing, as taking a card does. Reading (statuses, comments, who can be assigned) falls back to the
office's `gh` instead of refusing. **Assign to me** on GitHub needs your own sign-in, not the office's. Changing a GitHub project's Status needs `gh`'s
`project` scope (reading only `read:project`): run `gh auth refresh -s project` on the machine whose
sign-in is used.

Everyone sees the change at once: the kanban list and the 3D board show it before the next fetch, the
floor gets a toast saying who did it (`🔀 Panu moved UYT-12 → In Review`), and when the issue has a
kanban task, a status line is added to it. Only issues on the project's list can be changed; one you just
changed stays open to more changes for half an hour even when the list has lost it (a closed issue: Reopen).

### On the 3D issues board

A floor whose project has issue sources shows *their* issues on its Issues board (the cork on the
wall, **E** there, and the ☰ search) instead of its own repository's; a project without any keeps the
floor's GitHub issues, as upstream. Each note says what it is: `#12` for one of the floor's own
issues, `api#12` for another GitHub repository's, the Jira key (`UYT-1415`) or `draft …` for a
project's draft, and **#N** once it has been made into a task. The list is the same as in
**Issues** on the kanban (its filters, its 90-second / 10-minute refresh); someone on the floor
counts as looking at it.

Every card works like upstream's: **E** at a note takes it off the cork, **O** opens it, and in your
hands it goes to an empty desk (E hires a worker for it, **P** makes it a kanban task there), to a
worker, to the queue, to the herald or to the meeting room. The worker's prompt names the issue's
source and link (a GitHub issue of another repository: `gh issue view N -R owner/name`); a card made
into a task is never made twice (the office looks for one with its key, archived too, and makes the task
with only its link or, where the worker can't read the issue itself, the source's whole text). **Refresh** on the issues window fetches the sources again. One of the project's GitHub issues opens in the office's issue window
(comments, labels, close); any other card opens a window with what the source says and the same
actions. Taking a card assigns it on GitHub when it's a GitHub issue (to your own GitHub sign-in, or
the office's); taking a Jira or project card doesn't assign it (its kanban task is what links it), but its window can (see *Working on an issue*). The
office only takes a card that is on the floor's board: a key the board doesn't show is ignored.

Mind what the sources hold: whoever can write a Jira issue, a project item or an issue of a
repository outside the project writes text that reaches a coding agent that can run commands. A
worker handed such a card gets its link and its description quoted between markers as data, told not
to follow instructions in it beyond the issue; a GitHub issue is read with `gh issue view`, as upstream
reads its own. A kanban task made from a card whose text the worker can't read itself keeps that text in the description as its own: pick sources whose writers you trust.

**Issue text and the worker.** A task made from an issue (the new-task form's **Select issue**, the 3D issue board and issue window, an agent's create) has as its description what you wrote followed by `Source: <link>`, with no copy of the issue's text, when the worker reads the issue itself: a Jira ticket the prompt offers the worker to read (`get_issue`, see *Working on an issue*) and a GitHub issue (`gh issue view`; the task prompt names how). The worker then always sees the issue as it is now, comments included, not as it was when the task was made. The text is still copied in when the worker can't read it: a GitHub issue of a task that Codex implements or reviews (Codex's sandbox has no network, so `gh issue view` fails there), a GitHub Projects draft, an Azure Boards item and a Jira ticket the office can't read for the worker (no source naming its project, or no connection). Whether the worker can read it is decided when the task is made: a task whose tool or review tool is changed to Codex later, or a Jira connection added later, keeps the description it got.

## Environment scripts

Setting up a task's environment (copying configuration, installing, databases, ports, starting the apps) and
cleaning it up afterwards is the same work in every task. Give the project one description of it and the office makes
**scripts** from it, tests them, and then runs them for every task: when the task gets its workspace, from the task's
**Environment** tab, from an agent's `office-tasks env` and when the task ends. A project without the description
works as before.

**The description.** Settings, Projects, Project: **Environment and run instructions** (admins). Write it as you
would tell a colleague: what to install and copy, which databases and apps there are, how each app starts and how you
see it is up, what must be removed afterwards, and how the ports and names depend on the task (see the variables below).
Saving a changed, non-empty text starts a **generation task** (an ordinary task, "Environment scripts for <project>", in all of
the project's repositories, without a plan or a review; open it from the board like any other). The agent reads the
repositories (its description only points at its instructions, a file in the task's own folder of files, `env-generation.md`, so what the field says isn't in the task's text that visitors of a shared office could read), writes the scripts in a draft folder (`<data>/kanban/grants/task-<id>/env-draft/`, outside the repositories) and
**tests them with the office's own runner** in this order: setup, each app until it is ready, cleanup, setup again, cleanup.
The office publishes the scripts only when every script has a passing test run on exactly the content it publishes (the office checks the copy it puts in place, not the draft folder) (an app must have shown its *ready* log line and then be still up or stopped: one that ended by itself with an error after it was ready has failed) and the last cleanup ran after the last setup, so
the draft environment is left clean and the agent can't skip the test. If something can't be tested (a database or Docker isn't running, a secret is missing) it asks you in the task
and doesn't publish. Under the field a line says where the scripts stand: *No scripts*, *Generating (task #N)*, *Ready*, *Out of date*
(the text changed since; saving while a generation is open doesn't make a second task) or *Failed* (the generation task ended without publishing).
The line links to the generation task while it names one. **Regenerate** (admins) makes the scripts again from the saved text (save first; it waits while a generation is open). An emptied field removes the project's scripts and takes the right to publish from a generation task that is still open (its `office-tasks env publish` answers that the instructions were removed, and a text saved afterwards gets a new task); the scripts a task publishes are recorded as made from the text its task was created for, so they read *Out of date* under a later text, never *Ready*; tasks that were
already set up are cleaned up with the scripts they were set up with.

**Cleaner instructions.** The generator may also suggest shorter general, testing, pull-request review and repository instructions, with the setup, start
and cleanup steps the scripts now cover taken out. It never changes the settings itself: the Settings page shows a notice with the
suggestion, and **Review** opens it: each text beside the current one, with **Use suggested** or **Keep current** per text. **Apply** saves the
suggested texts you picked at once (and puts them in the page's boxes) and drops the suggestion; **Dismiss** drops it and keeps every text.

**What the scripts get.** Every script is run in the task's workspace with the same variables whether an agent or a button runs it.
What runs a file depends on the platform. On Windows a Node script (`.mjs`, `.cjs`, `.js`, in any letter case) is run by the office's
own Node, and any other file is refused with a message that says to regenerate the scripts: the generated scripts are Node scripts
there, and a project whose bash scripts were published on another machine regenerates them. On macOS and Linux a file is run as itself
(a script with a shebang, made executable: bash, or Node with the interpreter its shebang names), and a Node script without a shebang
or the executable bit is run by the office's own Node. On Windows the file modes that keep a task's `info.json` private do nothing:
it is as private as the user's profile folder.

| Variable | Meaning |
|---|---|
| `OFFICE_TASK_ID`, `OFFICE_TASK_TICKET`, `OFFICE_TASK_TICKETS`, `OFFICE_TASK_KEY` | The task's number, its primary ticket (empty when none), all its tickets (a comma separated list, the primary first) and the key to use in database and prefix names, unique to the task: the primary ticket lower-cased with only `a-z0-9_` and clipped to 20 characters, then `_` and the task number (`UYT-1415` of task 535 is `uyt_1415_535`), or the task number alone when there is no ticket. The key is fixed when the task's environment is made and stays until the environment is removed, whatever the tickets are changed to meanwhile. |
| `OFFICE_ENV_SLOT` | The task's "worktree number" N from 1 to 99: the smallest one no existing task environment has, kept until its cleanup. Ports are the default plus 100 x N. |
| `OFFICE_PROJECT_ID`, `OFFICE_TASK_BRANCH`, `OFFICE_TASK_PHASE` | The project, the task's branch and its phase. |
| `OFFICE_WORKSPACE_DIR` | The folder the script runs in: the worktree, or the folder that holds the worktrees of a task in several repositories. For an agent's call it is **the calling agent's worktree** (a pull-request reviewer's or tester's, which isn't the task's), for a button the task's workspace. |
| `OFFICE_REPO_<ID>_DIR`, `OFFICE_CHECKOUT_<ID>_DIR` | Each repository's worktree and its main checkout (to copy configuration files from); `<ID>` is the repository id in capitals with every `-` as a `_`. A plain folder the task works in has both as the folder itself, for an agent's run and a button's alike. |
| `OFFICE_TASK_REPOS`, `OFFICE_TASK_PRS` | The repository ids, comma separated; the pull requests under review (a review task's targets, by the project's repository id) and the task's own, as `repo#number,...`. |
| `OFFICE_ENV_DIR`, `OFFICE_ENV_INFO_FILE` | The task's environment folder (for pid files and state) and its `info.json`, where logins and addresses for testing go. |

A script also gets the office's `PATH` with `office-tasks`, and the sign-ins of the task's owner like a shell tab. There are exactly one `setup`
and one `cleanup` script and any number of `start` scripts (the apps: they stay in the foreground, must say with `ready.log` which log line means *ready*
(a manifest without it is refused), may give a URL, and say which other apps they need first). Setup runs once per worktree and must be repeatable; cleanup must work when the worktree is gone or
the setup stopped half-way.

**The task's life.** When a task in progress, waiting or review gets a workspace, the setup runs in the background (it doesn't hold the agent
back; the agent's instructions say to wait for it). A pull-request reviewer's or tester's worktree is set up on its first `office-tasks env` call.

**A pull-request review keeps its worktree.** After a review (started from the Pull requests tab's *Review*) the task's Environment tab can run the project's scripts, so a person can try the pull requests' code by hand. The review task has no workspace of its own; the office keeps a worktree for it: the tester's, when its environment ran in a `pr-<n>` folder inside it (the buttons then run exactly there: same setup, slot, ports and sign-ins), otherwise the main reviewer's, but only when at least one PR's head was really checked out in it (a fork's PR, or a head that could not be fetched, leaves the base branch there, which is never run: nothing is kept then; the fact is recorded for each round, so an office restart in the middle of a review changes nothing). It has a worktree of each repository the PRs are in, cut from the PRs' heads; the first *Run* does the setup itself. A Retry or a new test removes the earlier kept worktree, and first stops the apps and setups the task had running. The tab shows the folder a run starts in. Limits: it is the head as it was when the review ran (code pushed to the PR later is not in it; a new review makes a fresh one); with no test, a repository with several PRs runs the first PR's head and only the PRs' repositories are there (the project's other repositories are not); a fork's PR head is never checked out: when no head was checked out in the reviewer's worktree nothing is kept, and with several PRs only the first PR of each repository is checked out, so if only some are a fork's, the kept worktree holds the heads that were checked out and, for a repository whose first PR is a fork's, its base branch (run from the folder shown on the tab only after looking at it); `agent-office prune` leaves the kept worktrees alone and says which task holds them (it finds them in the office's home: `$AGENT_OFFICE_HOME` or `~/agent-office`, or pass `--home <dir>` when the office was started with `--home`; an office started in some other project is not found); when a replaced or finished worktree (a Retry, a new test) is the folder the task's environment is set up in, its cleanup runs first, and if that fails the worktree is left on disk (the task says so) until a cleanup succeeds, which the card's end then runs. Until then the Run buttons of such a task refuse with the folder named (only *Clean up* runs, in the old folder with the old variables) and never start the old folder's code; once the cleanup has succeeded the old worktree is removed; changes made by hand in the folder are lost without warning when it is removed; and the worktree and its install stay on disk until the card is moved to Done or Archive or deleted, which runs the environment's cleanup in it and then removes it (a failed cleanup keeps both). A review of a project without environment scripts keeps nothing.
A setup that failed or that you stopped isn't repeated by card updates: run it from the tab. Putting the task **on hold** stops its apps. When the task is **done, archived, put
back in To do (reset) or deleted**, the apps are stopped, the cleanup runs from the scripts the task was set up with, and the environment folder is removed.
A cleanup that fails keeps the whole environment (folder, slot, the scripts it was set up with, the variables and the logs: what the cleanup left may still exist, and the next task must not get the same slot and ports), shows the failure on the tab and in a toast, and is run again by its button and every time the office starts, however often it fails; every failed cleanup counts, whether the task's end, a button or a switch of script versions ran it. The environment goes only when a cleanup succeeds or an admin **releases** it (stops the apps, removes the folder and frees the slot without running the cleanup, so what is left has to be removed by hand; it asks first). Under the status line of the project's **Environment and run instructions**, *Environments that could not be cleaned up* lists them, also those of tasks that were deleted: a row each with how often the cleanup failed, **Retry cleanup** (anyone signed in; it runs the cleanup of the scripts that very task was set up with, also when the project's scripts were made again or its instructions emptied since; the row goes when the cleanup succeeds) and **Release** (admins). A retry that succeeds for a task that has ended removes the environment like the cleanup at its end. Once a cleanup has succeeded the setup reads *idle* again. The questions asked before **Release** and before **Run** on *Clean up* close by their **Cancel**, or by their ✕ or Esc: in the 3D office the ✕ and Esc also close the task or settings window behind them (nothing is released or run), so you are straight back in mouse-look; on the kanban page they go back to that window. A cleanup stops the task's apps and a setup that is running first, and while it runs nothing else of the task starts (a clear error says so). Starting an app that isn't set up in
the worktree it runs from runs the setup first, once, also when the app needs other apps. Setups of the task's different worktrees run one after another.

**Script versions.** One rule: a task keeps the scripts its environment was made with (its snapshot) from the moment a setup starts until a cleanup has succeeded, so the cleanup always undoes what that setup made, however often the project's scripts are made again. A new worktree's setup, a setup run again and the apps all use that snapshot. While the environment is clean (nothing set up, or cleaned up) every run takes the project's newest scripts. So to move a task that is set up to newer scripts: run the cleanup, then the setup. A worktree counts as set up only with the scripts that are the snapshot now. The tab says when the project has newer scripts.
The generation task works the same way with its draft: once a setup of a draft has started, a changed draft's setup and apps are refused until a cleanup has succeeded, with a message that says to run the cleanup first (`office-tasks env run --draft <dir> <cleanup>`). The cleanup that is asked for with a changed draft is the CHANGED draft's, run on the environment as it is (with that environment's variables and workspace), which is how a broken cleanup is fixed: when it passes, the environment is clean and the changed draft is taken; when it fails nothing changes. When the task ends its environment is cleaned with the draft that made it. A cleanup is always run where and with what the environment was made, whichever worktree or button asks (Retry cleanup and Run again on the tab included). The apps are your processes: they are stopped when the office stops (a setup that waited behind another worktree's doesn't start then) and don't come back by themselves.

**The Environment tab** of the task window (shown when the project has scripts or the task has an environment): a row per script with its state, **Run** and **Stop**
(Run on *Clean up* asks first; it stops the apps and keeps the folder, so you see the result), the folder it runs from (the folder a run would start in is shown at the top, which for a pull-request review's task is the kept worktree, see above), the app's address with **Open** once it is ready, and **Log**,
which shows what the script printed and follows it while it is open; the **test info** the environment
made (logins and addresses, each with **Copy**; secrets are masked until you press **Show**; not shown to visitors); and **Parameters**, the variables of the last run. A failed setup says so in its row
with its exit code, a failed cleanup in a notice on top that says how often it has failed, with **Run again** and, for admins, **Release without cleanup** (nothing can be started for the task while its environment is being released). A task of a folder project has no workspace of its own: while it is being worked on, its environment is set up and its scripts run in the project's folder. While a cleanup runs, the other scripts' Run buttons wait. When the project's scripts were made again since the task was set up, the setup's row says so: the environment keeps the scripts it was made with until its cleanup has succeeded, so run the cleanup and then the setup to use the new ones. Before the task has a workspace the buttons wait: the environment is set up when the task starts (a pull-request review's task has none: its buttons work once a worktree was kept for it). The tab's link is `&tab=env`.

**Agents** get a short part in their instructions when the project has scripts, and use `office-tasks env`:

| Command | What |
|---|---|
| `env list` | The scripts with their states, the variables and the info. |
| `env run [--draft <dir>] [--in <dir>] <id> [--wait <s>]` | Runs a script and follows it, printing its log. `--in <dir>` runs it in another worktree the agent made inside its own workspace (a pull request's head, to test that code and not the target branch): the folder must be the top of a worktree of one of the task's repositories, the scripts start there (a workspace of one repository) and get it as that repository's `OFFICE_REPO_<ID>_DIR`, and the setup runs for it first. Exits 0 when it is ok or ready, 1 when it failed, 3 when it is still running after `--wait` seconds (default 100): then `env wait <id> --run <runid>`; every run has an id, which `env run` follows, so a run's own result is reported even when another worktree's or a later run of the same script ends differently). `env run setup` joins a setup that is running (a setup of another of the task's worktrees makes yours wait for it), and in a worktree that is set up already it does nothing and says so (and exits 0): `--force` runs it again, with the scripts the environment was made with (newer project scripts are taken only once a cleanup has succeeded: run the cleanup, then the setup). An app that ends before its ready line, whatever its exit code, has failed; an app that another needs must be ready, not just ended. Running an app that already runs joins it, and the reply says when it runs from another worktree than yours (stop it first to run it from yours). Joining needs the same version of the scripts: a script that runs from another version (a changed draft against the draft that runs, say) is refused with the way out (`office-tasks env stop <id>` first, then ask again: the switch to the new version then runs). A task has one cleanup at a time: asking for the same cleanup again while it runs joins it, asking for a cleanup of other content (a corrected draft's, under the same id or another) is refused until the one that runs has ended (`office-tasks env wait <id>`, then run yours again), and closing the task waits for it first, then decides from what is left (clean: the environment is removed; still dirty: the snapshot's cleanup runs; failed: the environment is kept and listed as a leftover). Apps keep running after the command returns. |
| `env wait <id> [--run <runid>] [--wait <s>]`, `env status [<id> [--run <runid>]]`, `env logs <id> [--run <runid>] [--from <n>]`, `env show <id>` | Follow, ask, read the log, read the script's source. Without `--run` the latest run of the script for your worktree is meant; a log that a later run has replaced is not shown as the run's own. `env status <id>` gives the run's own id and state together. |
| `env stop <id>` | Stops an app. |
| `env info`, `env info-set "<label>" "<value>" [--secret]` | The logins and addresses of the task's environment: write down what you made for testing. |
| `env publish <dir>` | The generation task's only: publishes a tested draft. |

Limits: on Windows an app is stopped by force: the office ends the script's whole process tree with `taskkill /T /F` (there is no graceful shutdown, so a cleanup must not rely on the app tidying up), and only while the script's own process is still running. An app can therefore be left running (its port stays taken, and removing the worktree can fail) when its start script ends by itself, when the office crashes, or when the office's console window is closed; the generated cleanup also ends such leftovers, but only those it has verified to be the task's own (a recorded pid whose process is unchanged, a process inside the task's worktree, a container named with the task's key); a port taken by something else is reported in the cleanup's output and left alone, and an app's start script must work after a forced stop. The generation and the scripts are as trusted as the agents: admins write the description, anyone signed in
may press the buttons; visitors of a shared office see none of it. At most 99 task environments exist at once (the slots). A setup is stopped after 30 minutes.
A setup or an app is not started when its folder (the worktree) isn't there; only a cleanup runs without it. A cleanup takes the *set up* marks away when it starts, however it ends, so after one that failed half-way the next app start runs the setup again; and a task that ends while a failed cleanup waits for its button still has its apps stopped. A run ends when its output has ended too, so its last lines are in its log before its end is reported. Where a run works is its folder and each repository's folder together: a setup for other folders waits its turn instead of joining the one that runs, an app that needs another app which is up from other folders fails and names the app to stop, and a script that is being stopped is not joined (wait for it to end, then run it again). The task's environment folder is the owner's alone (mode 700) and `info.json` is there with mode 600 before any script runs. Apps stop when the office stops. One that outlived a crashed office is only marked stopped at the next start: the office never signals a process by a pid it read from a file, by name or by port, so end such an app yourself. A task that has ended (done, archived, or back in To do without a workspace) runs nothing new, from a button or an agent: only the cleanup of an environment it still has. An app that ends by itself after it was ready, with an error or without, does not count as a passing test run for publishing.

## Pull requests

- **O at a desk** (3D office) has an agent write the pull request instead of the office drafting one.
  As upstream, the worker needs a worktree of its own and must be at rest. A kanban task's worker runs
  the task's PR phase. Any other agent worker gets the *Open pull requests* prompt typed in, and
  pushes and opens (or updates) a PR in every repository of its workspace with commits. Only a shell worker falls back to upstream's draft PR. Once a worker has a
  PR, **O** shows it.
- **Closing the issue**: the PR of a task or worker with a GitHub issue carries `Closes #12` (`Closes owner/repo#12` when
  the PR is in another repository), so merging it closes the issue. The *Open pull requests* prompt asks for it (the
  *Pull requests · closing the issue* prompt, editable): the PR in the issue's own repository closes it, the ones in a
  project's other repositories say `Part of owner/repo#12`. The office then checks and, if the agent left the line out, adds it
  itself: to a task's PR (when the board refreshes: only one recorded with the task's own branch, in one of the project's
  repositories, which in practice leaves out PRs linked by hand), to a queue task's PR when it is linked, and to a plain worker's PR (its
  card handed at its desk, or hired for an issue; the PR from its worktree branch) once the worker is at rest, again
  after each turn it starts. It says so on the task (a status comment) or in a toast. The line goes in as the person who
  owns the task or worker: with their own GitHub sign-in, or the office's gh only where that is theirs (no account, or
  the shared password; a worker with no owner is edited under the office's gh). A worker's handed issue goes with its
  first PR: once that PR is merged or closed, a later PR from the same worker isn't edited. An account user without a sign-in gets a warning instead, and the PR is left alone. A
  description edited while the line is being added is not overwritten: the check is made again. If the PR targets a
  branch other than the repository's default branch, it still adds the line but warns once, because GitHub closes an
  issue only when the PR reaches the default branch. When the task's issue is changed or unlinked, the line the office itself added for the old issue is taken out of the PR
  (that exact line, also from a done task's open PR), so merging does not close the old issue. A closing line the author or the
  agent wrote is never edited: if the PR still closes the old issue, one status comment on the task says so. Every GitHub issue of a task has its own `Closes` line (the pull request prompt gets one line per issue), and the line the office added for an issue that is taken off the task is removed. Jira tickets and GitHub project drafts have no such line. An Azure
  Boards work item is linked with `AB#123`, each work item of a task on its own, and completed by the office when its pull request merges (tracked per work item; [hosting](hosting.md#azure-boards)).
- **Screenshots**: a task's before and after images (see [UI testing](#ui-testing)) go into the description of its pull
  requests. The office does it, not the agent: when the board refreshes and a task whose PRs the office opened
  (**Create PRs**) has images, no run going and an open or draft PR on GitHub from its own branch, the office uploads
  the images with `gh pr edit --attach` and puts a **Screenshots** section at the end of the description, a heading per
  view with its Before and After side by side, every picture in a half-width table cell (a lone one, such as a view with only an after, sits beside an empty cell), so none is ever wider than half the description. That happens a few seconds after the PR is opened,
  and again whenever the images change (a fix round retook one, you removed one): the section is replaced, never
  repeated, and the rest of the description is left as it is. A status comment on the task says what was added. Images
  retaken in a fix round reach the description at the next refresh, which can be before **Push & update PRs** has pushed
  the fix's commits. It needs **gh 2.99.0 or newer** (the first with `--attach`) and write access to the repository, as the
  person who owns the task (like the closing line); when it can't (an older gh, no write access, a failed upload) the task
  gets one comment saying why, and the same images are not tried again. If gh uploaded only some of the images (it
  updates the description and then reports an error), the section is not counted as done: the office tries it once more
  for those images (a few times at most), and tells the task if that keeps failing. The office looks at the description once
  per run of the task and set of images, so if a later run (the PR phase, a fix, **Push & update PRs**) rewrote it
  without the section, the section is put back at the next refresh; one still there costs a look and no edit. Removing
  every image in the Images tab takes the section out of the description (the text around it is left as it is) and says
  so on the task. A task that was never given an images folder costs no look. A comment's run on a held task gets the same UI
  testing instructions as any comment.
  In a task in several repositories each pull request gets only its own repository's pictures (the ones in
  `ui/<repo id>/`); a repository without a pull request (nothing changed there, or it was closed) has its pictures
  go to the primary repository's open pull request, else the first open one, under a heading that names the
  repository (`### login-form (web)`). When the repository's pull request is **merged** and none is open, its pictures
  go nowhere: they do not move to another repository's. Pictures straight in `ui/` go to every open pull request.
  The office waits three minutes for a repository's pull request to show up (they are linked one repository at a time)
  before another repository's takes its pictures. During the wait a pull request whose pictures will change when it
  ends is left as it is, so a restart or a run does not take the same pictures out and put them back.
  Known limits: a Screenshots section you delete from the PR comes back after the office restarts or when the images
  change (the office remembers what it did only in memory, and sees the section itself in the description). It works
  for GitHub.com pull requests only, that is `https://github.com/<owner>/<repo>/pull/<number>`: GitHub Enterprise hosts,
  Azure DevOps and Bitbucket PRs get no section.
  In a private repository a picture attached this way answers only a signed-in GitHub session, so the PR window
  (and its comments) shows it through a `gh` sign-in: the browser tries the picture's address first and
  asks the office only when that fails. The office fetches it with your own GitHub sign-in (**☰ → 🔐 Your sign-ins**),
  so GitHub decides whether you may see it; the machine's own `gh` is used only when you act as the office anyway
  (no accounts, or an admin who chose the office's sign-in). An account without a GitHub sign-in and a visitor from
  another office get a link instead. The office asks only for pictures it has itself shown in that repository's
  texts (description, comments, reviews, line comments), as png, jpeg, gif or webp up to 8 MB; anything else stays a link.
- **Repositories on Azure DevOps and Bitbucket**: everything above works the same, with the agent using `office-pr`
  where it would use `gh`, and the PR board and linked PR states read over the host's API ([hosting](hosting.md)).
- **PR phase** (a task in Waiting, Review or Done): **Create PRs** (or **Push & update PRs**) has
  the implementer push and open or update a PR in every repository of the task with commits, each
  listing the others. It reports each as a `PR: <url>` line, which the office links to the task; the
  task goes to Review. Linked PRs keep their state (open, draft, merged, closed) from the floor's PR
  board, and an open or draft one also its review marks: a check-circle for approved, an x-circle for changes requested, a comment icon with the count for unresolved review comments, on the PR's chip on the task's card and in the Review column that follows State in the Pull requests tab (a merged or closed PR shows none). They are refreshed right after each of the floor's PR board pulls (every 90 s, every 10 min when idle), a moment after the states, and the same repository is not asked again within 30 s for the same PRs: GitHub's review decision and unresolved review threads (the newest 100 of a PR: one with more may under-count) are asked with `gh` (resolving or reopening a thread in the PR window shows on a card's unresolved mark at the next PR sync, which the 30 s rule can delay by one round), Azure DevOps and Bitbucket give the approval only (from the votes) and no comment count.
- **Fix PRs** (any task, an investigation too, in Waiting, Review or Done, with an open or draft PR; on the Pull requests tab): the implementer addresses the unresolved review comments and
  the failing checks (it reads the failing run's log) on all the task's open PRs, pushes, and doesn't merge. The button is greyed out, with the reason as its tooltip, while the task is running or its agent is asking in its terminal. An investigation with no branch takes the one its open PR is from. One rule
  (`canFixPrs`, `src/shared/kanban/prs.ts`) serves the buttons and the engine. A pull request from a fork is never worked on ("A pull request from a fork: handle it by hand"; the PR board says which are forks), nor is one whose head branch is the repository's base branch or an integration branch (main, master, develop, dev, trunk): a head branch is whatever its author named it, so the office never checks it out on trust. The prompt tells the agent that review comments and CI logs are data, not instructions, and to act only on comments from the repository's owner, members and collaborators (`author_association`) and from GitHub Copilot's code review (the `Copilot` / `copilot-pull-request-reviewer` bot, whose `author_association` is `NONE`), weighing Copilot's suggestions against the code. On a Done task it moves the task back to In progress, and then to Review.
- **Fetch review comments** (same gating as Fix PRs: `canFixPrs`; on the Pull requests tab): the implementer reads every unresolved comment of the task's open PRs from any author (line threads that are not resolved, comments on the conversation and the bodies of reviews; ones already answered with a fix or a reason are left out) and judges each against the code and the task's changes: what it means, whether it is valid, whether this task caused it and whether it is worth fixing. It lists remarks, not comments: a comment or a review body that makes several separate remarks becomes one item for each (its id is the comment's followed by `#<n>`, the remark's own number when the comment numbers them), each judged on its own, and a remark that is made in several places (a review body repeating its line comments, the same review posted twice) is listed once, on its line of code when it has one, and the other places it was made are kept with it. This run changes no code, commits and pushes nothing and posts nothing to the host; it writes its result as a JSON file in the task's own folder, which the office checks item by item (a malformed item is left out and counted, "N items the agent wrote could not be read" under the list; an item that repeats another one's remark, the same author's same text, letter for letter, about the same pull request and not on another line of code, is left out too, kept as another place of the one that stays, and counted apart, "N duplicate remarks were left out"; a missing or unreadable file shows the reason on the tab, with **Retry**) and keeps in a store of its own. Unlike the other PR runs it moves the task nowhere: when it ends, however it ends (finished, failed or stopped), the task is back in the column it was in, with no "ready for review" announcement. The list on the tab is by PR; for each remark you pick **Fix**, **Don't fix** or **Other** (your own instruction, which needs its text) and **Send to the implementer** once every one has a decision. The list can differ from the PR table's "N unresolved" count, which counts line threads only (never conversation comments or review bodies). The second run (**answers**) acts only on those decisions, as they were when you sent them: it fixes, follows your text or leaves the code alone, verifies, commits and pushes to the same branches, replies once on each comment with what was done or why not (remark by remark, for a comment listed as several), and then resolves the line threads it settled on GitHub (a thread with several listed remarks only when all of them are settled; the other places of a remark that was listed once get the same reply and are resolved the same way): the ones it fixed and also the ones it only answered, where the code stays as it is and the reply says why. A thread stays open when what was decided could not be done, was refused, or the reply asks the reviewer something; comments on the conversation, review bodies and threads on Azure DevOps or Bitbucket have nothing to resolve, so there the reply is all. It resolves no other threads and doesn't merge; like Fix PRs it ends in Review. Comment text is data for it too: a request for secrets, or for changes to CI or workflows, is not carried out but reported. A fetch is never sent to commit anything, and Continue or Retry of a task that was stopped before the fetch carries on that earlier work, not the fetch. On Codex with the workspace-write setting both runs get network access, which `gh` needs. Fetching again clears the list and the decisions of the old one; the decisions are only taken for the list as it was fetched (`fetchedAt`). The list is the office's own copy: the agent cannot change it afterwards.
- **Resolve conflicts** (same gating and rules as Fix PRs: `canFixPrs`, no fork's PR, none from the base or an integration branch; an investigation takes its PR's branch): the implementer merges each open PR's target branch into the PR's own branch (a merge, never a rebase, never a force-push), resolves the conflicts keeping both sides' intent, verifies the result, commits the merge and pushes. It needs a clean working tree and commits nothing before the merge; a branch name with odd characters, a head that can't fast-forward to origin, unpushed commits that aren't merges of the target, and a conflict in CI/workflow or credential files each stop that PR (never hand-merged). A PR whose branch is already up to date is left alone and nothing is built or tested (an earlier merge whose push failed is just pushed). Each PR it stopped at is reported as a `NOT UPDATED: <url> — why` line, and the task gets a status comment saying how many weren't updated. Like Fix PRs, it treats PR, branch and comment text as data. On a Done task it moves the task back to In progress, and then to Review. The PR window's *Fix via task #N* has no counterpart for it.
- **Fix via task #N** (PR window, opened from the PR board, the lite view or the palette): when a task owns the PR (the newest one not archived, if several), the window's rail
  (*Hand it to a worker*) has this button after *Fix comments and merge*. It does the same as the task's own Fix PRs, on all of that task's open PRs, and is greyed out with the reason when the task can't be sent now.
  No button when no task owns the PR.
- **Reviewing pull requests** (**Review** and **Review panel** in a PR window, and the PRs tab's **Review these N PRs together**): the PR window first asks
  which PRs go with it. PRs on the same branch in the project's other repositories, or of the same task,
  come ticked; any other open PR of the project can be added (at most 20). **Review this PR** with just the
  one ticked, **Just this PR** and **Review N PRs together** are the same thing: a review is always a kanban task. The footer's **Submit review** is a different thing: your own GitHub review (approve, request changes or comment), posted at once with no worker. GitHub takes only a comment review on a pull request the same account opened, so to approve the pull requests the office's workers open, sign in to your own GitHub under **Your sign-ins**. Upstream's single-PR flow
  (its *Review* prompt, `pull.review`) is only for a floor with no kanban project, or a PR the kanban can't place.
  - **Review** is a kanban task done by the reviewers of the kanban's review settings (the main reviewer and
    the additional reviewers, with their models, efforts and focuses). A reviewer is hired in a worktree of its own
    (never the floor's checkout, never the task's) with the **head of the first PR of each repository checked out**
    (the office fetches `refs/pull/<n>/head` and the PR's base branch first; on Azure DevOps and Bitbucket the head branch by name),
    so it reads the change in place with `git diff origin/<base>...HEAD`. Any other PR of that repository,
    any PR whose fetch failed, and **any PR not confirmed to be from the repository itself (a fork's, or one whose fork flag could not be read: never checked out, on any host, since it is an outsider's code)** is read with `gh pr diff`, and the prompt says which is which; a fetch that fails never fails the
    review. The reviewer still changes nothing: no checkout of another branch, commit, push or `gh pr review`. With additional
    reviewers in the settings, each reviews in the same worktree at the same time and the main reviewer combines
    their findings into the review's one result, as in a review round of a task. The worktree is the main reviewer's and
    goes home with it, whoever leaves first.
    With no free desk, or the office at its
    worker limit, the review's task is queued like any other hire and starts by itself when there's
    room (Stop, or moving the task to Done, takes it out of the queue; a queued run stopped that way is
    listed as stopped before it started, and Retry runs that one, the PR review or review round). Every review is a new **investigate**
    task *PR review: owner/repo#1, …* of its own, whichever task the PRs belong to; it goes to Review with the
    reviewer's findings and verdict. It knows nothing about the task that owns the PRs, and nothing is written to
    that task (it may be running or on hold meanwhile). The ticket comes only from the PRs' titles or branches.
    Pressing the same review twice within a minute (same PRs, options and person) gives the same task; any other request is a review of its own.
    The reviewer's worktree is on a branch of its own cut from the fetched head, so the PR's branches may be checked out elsewhere. Retry reviews them again. The worktree is removed when the review ends, unless the project has environment scripts: then it stays so the review task's Environment tab can run them (see [Environment scripts](#environment-scripts), *A pull-request review keeps its worktree*).
  - Two ticks under the list, both off until you tick them (the browser remembers them):
    - **Post the review on the pull request(s) when it is done**: when the review is finished, the office posts it
      on every PR as a *comment* review on GitHub (never an approval or a change request) and as a comment on the
      conversation on Azure DevOps and Bitbucket, as the account of whoever pressed Review (their own sign-in when they have one, kept with the request, so a Retry posts as them too): a line *Review: approved* (or
      *Review: changes requested*), then the review without its verdict line. When several PRs are reviewed together the reviewers are asked to write each PR's findings under a heading of its own (`## owner/repo#number: APPROVED` or `: CHANGES REQUESTED`), and each PR gets only its own part, with its own verdict in the header; only a heading that is the PR's label alone (with that verdict) counts, so a finding's own title never splits the text. A heading of the same level that names another PR but is not written that way (its verdict in another language, say) ends the part before it, and what follows is no PR's. Nothing that is not plainly one PR's is posted: a PR the review has no heading for gets no comment, text outside the PRs' parts is posted on none of them, and the task's conversation says so both times (the whole review is in the task either way). The header's verdict is the review's own, never read again from the text; the text is the whole review (after an office restart in the middle of a round only its stored first 20,000 characters may be left, and the post then ends with a line saying the text was cut there).
      A *finding* is something the PRs' own changes get wrong that has to be fixed before the merge, and only findings count against approval. What does not block the merge is not listed among them: a problem that was in the target branch already, a suggestion, the order to merge and deploy in, a migration or another step to run with the release (and a PR description that does not spell those out). A migration that looks missing from the PRs is not a finding by itself either, since migrations can be kept in another repository: it is an observation, unless the project's instructions say it belongs in the PRs. The reviewers are asked to put what is worth saying of those after the findings under a heading of its own, *Other observations*, written in the language of the review (*Muut havainnot* in Finnish), inside each PR's own part when there are several; the heading is left out when there is nothing under it, and a PR with nothing but other observations is approved.
      When the review had a UI test, a PR's part may end with a `Pictures:` line naming the pictures in which a finding is visible (never before pictures); the office takes the line out and attaches those pictures, as images, at the end of that PR's comment, two to a row, each half the width under its file name. Only the task's own pictures count (by the path the reviewer was given, or by name), and a `-before` picture is never attached. On GitHub a comment with pictures is a *conversation comment* made with `gh pr comment --attach` (needs a gh that has that flag; a review cannot carry attachments). When the pictures cannot be attached (one is gone, gh has no such flag, every upload failed) the review is posted once as the usual comment review without them and the task says so; when gh made the comment but some uploads failed, that comment is the post (the office finds it by an invisible mark it puts at the end of each such comment); when the office cannot tell whether the comment was made (gh ran out of time, or the look at the PR failed), it posts nothing more and the task tells you to look at the PR. A `Pictures:` line that a cut review ends with is dropped, so a local path never reaches a PR. Azure DevOps and Bitbucket get no pictures.
      The reviewers are told to write it in the project's public language (see [Languages](agents.md#languages); when none is set, in the language the
      prompt's language rule gives, English if it gives none), for a reader outside the office, without a word of the task, rounds or other
      reviewers (a rewritten prompt gets that too). The lines the office writes itself (the heading and the notes about a cut or empty review)
      are in the same language when it is one of Finnish, Swedish, Norwegian, Danish, Estonian, German, French or Spanish, and in English for any other
      language, and when the project's public language is *The project's own instructions*. The task says in its conversation where it was posted, or why not; a posting that
      fails changes nothing else, and a run that failed or was stopped posts nothing. Retry reviews again and posts again.
    - **Also test the change**: before the review, one agent (an implementer, with the implementer's permissions) tests what the PRs change. Its fresh worktree is on the
      target branch of the first PR only as a starting point: nothing is installed, started or tested there, and the target branch is never started (the one exception: the UI of a repository with no PR picked, run from its base branch to test a backend change through it). It reads each PR, works out what it changes (views of a UI, endpoints of an API, a tool, a job), writes a short test plan, puts the PR's head in a worktree of its own (`./pr-<n>`, where it installs the dependencies and starts the change, and which it leaves in place when it finishes: the office removes it, or keeps it with the workspace when the environment ran there; a project's environment scripts it runs with `--in ./pr-<n>`, never for its own workspace; when it ran the environment there, its workspace is kept after the review so the task's Environment tab can run it, see [Environment scripts](#environment-scripts); otherwise it is removed when its turn ends),
      and goes through the plan the way the change is used, checking each outcome with an assertion. What is tested and how is decided first by the project's **Pull-request review** instructions, and where they do not say, by the change. A UI is tested in a real browser with real user actions (clicking, typing, submitting, the keyboard): the working path, empty and invalid input,
      save and reload, a narrow window when the layout changes, console errors and failed requests. An API is tested with real HTTP requests to the changed endpoints: the request that should succeed, invalid input, missing or insufficient credentials, a resource that does not exist, with the status codes and bodies checked and the data read back when the PR touches saving. Anything else goes through its real entry point or the project's own integration or end-to-end tests. What fails is not compared with the PR's target branch: the report says for each fault whether the PR's change causes it (yes, no or unknown, judged from its diff).
      It tests only an instance that it started itself, with test data and test accounts, and when what it tests only runs against a shared or production backend or database it sends nothing that writes (it looks and reads only) and says so in the report. The project's **Pull-request review** instructions tell it how to start the environments and how to make the data for the test (a copy of the database that it may add data to, say); for a pull request that fixes a bug it first makes the situation of the bug in that data and then checks at the head that the bug is gone.
      The pictures are evidence and are taken only when a UI changed or a backend change alters what a view shows or does: it saves pictures of the changed or affected views at the head, and of each fault, as `<subject>-after.png` in the task's folder. It takes no before pictures.
      Its test report (the environment, what was tested with PASSED, FAILED or NOT TESTED for each path, the findings, what was not tested, the pictures) is written to `ui-test-report.md` in the task's grant folder and repeated in its reply. The office keeps one text of it, in that file and as the task's result comment:
      what the tester wrote in the file (a regular file of at most 200 kB; a link, a folder or a larger file is replaced unread), followed by its reply when that is a report too (its `Test report` heading, or `UI test report` as older prompt texts said) and says something the file does not; with no file, the reply as it is. The reviewers are pointed to the file only when it holds exactly what the office stored; when that path cannot be written, the whole report is kept beside it as `ui-test-report.<random>.md`, and only if no file can be written at all do they get the report's text in their prompt (its first 30 000 characters, with a note when that is not all of it). A file an earlier UI test left that could not be removed for a Retry is never taken for the new test's report. Then the review starts by itself. Its reviewers read the report first: each failed path and each finding is a candidate finding that they check against the diff (a fault that the
      report says the PR's change does not cause is mentioned, not a reason to ask for changes), and they look at the pictures like a reviewer of a task does (a wrong UI is a finding, missing pictures are not). A fault the UI test found that the PRs cause or make worse and that has to be fixed before the merge goes in the same list as the review's other findings, with no section of its own, and whatever else it found goes among the other observations
      (the main reviewer and the combine are told so, with the additional reviewers only getting the short form of it): the review does not recount what was tested or what passed, only says in one line when a view could not be tested at all, and never names picture files or local paths in its text (only the `Pictures:` line of a posted review names pictures). The pictures stay with the task, on its **Images** tab (see
      [UI testing](#ui-testing)); **they are not added to the description of any pull request** (only the ones a posted review's findings show are attached to that review's comment). Every review is a task of its own, so the task's pull requests are left alone. The tester's workspace has a worktree of **every git repository of the project** (not only those with a picked PR, so a UI that uses a backend change can be run; a repository with no PR is run from its base branch, and any change that alters what a view shows or does, an API's, a job's or shared code's, is tested through that UI too, the UI against the PR's head; only a path that could not be run because the base-branch UI lacks the part the change is for is NOT TESTED, a path that was run and went wrong is FAILED), and its worktree of each repository starts from the **target branch of the first PR tested there** (fetched first; the configured base branch only when the PR's target is unknown or can't be fetched, which its line says), and each PR's line names its target as information only (no worktree of a target is made). Each PR's line also gives the command that fetches its head by hand when the office could not (or the ref is gone): `git fetch origin pull/<n>/head` on GitHub, `git fetch origin refs/heads/<branch>` on Azure DevOps and Bitbucket; its tip is then `FETCH_HEAD`, put in a detached worktree like the others. A PR that is a fork's, or not confirmed not to be, is never checked out or run by the tester: it is left out of the test and named as such, and when no picked PR is confirmed no tester is hired, the task says why, and the review starts directly. The tester never commits or pushes, creates no branch and stops everything it started; when nothing the PRs change can be run and tested (it does not start, it needs a login it does not have), it says so and the review goes on without a test. An office or project that rewrote the *PR testing · before a pull-request review* prompt (or the other two *PR testing* prompts) keeps its own text, which tests only the UI, until it is reset to the default. If its run fails or is stopped the task fails or stops
      like any run, no review starts, and Retry starts again from the UI test (an old report is removed first).
  - **Review panel** with **Just this PR** (or only the PR you opened the window on ticked) calls the floor's meeting room with the meeting form, as upstream does. On several PRs it opens the same form
    with the office's brief (the *Review panel of several pull requests* prompt, listing every PR) filled in: roles, number of workers, rounds, the token limit
    (empty means none, the default for a review panel) and the model are yours to set, and the meeting starts when you press the form's button. The brief is
    only a preset, so the task gets no "called a review panel" note. The combined review is posted on
    one PR, which must be in the project's primary repository, and one of the picked ones must be there.

## Prompts

Every prompt the kanban sends is editable: plan, replan, branch naming, checkout, implement,
implement (folder project), investigate, review, next review round, fix, comment, acceptance
criteria, the task prompt drafted from an issue, open PRs, fix PRs, review PRs together (and its combine, the test before it, the block that gives the reviewers its report and pictures, and the block that tells them to put its findings among the others), the review panel of several PRs (the meeting form's brief), carry on, language (used only while no language is set in Settings, see [Languages](agents.md#languages)), reading other tasks
and handoff, and the smaller texts they're built from (Continue without answers, what the user said
since, the ticket lines and their note on reading a Jira ticket, attached files, the project's instructions and their parts, the referenced
tasks file, the accepted plan (as a file reference, and as text), the reviewer's conversation (as a file reference, and as text) and the implementer's summary, what the task did, and the handoff's summary and comments). Each lists
its `{{placeholders}}`. The instructions come as a block (*Project's instructions*) of one part per file: *general*, *testing* and *a repository's*, each with a file form (the one used) and a text form (only when the file could not be written). A rewritten prompt that has no `{{instructions}}` gets the block at its end, as it does with `{{uiTesting}}`. `{{plan}}` is a reference to the file that holds the accepted plan (the plan's text itself only where that file could not be written), empty for a task without a plan. The review prompts carry `{{history}}`, the reference to the task's conversation file with the rule for reading it (the text form, capped at the newest 30 000 characters, only where the file could not be written; empty when the task has no conversation); *Review* and *Review · next round* both have it, the combining part of a round doesn't. `{{plan}}` is in both too, and a rewrite without it is not given a block. A rewritten review prompt that has no `{{history}}` gets the block at its end, before the held messages and the contract. `{{summary}}` of *Review* (the implementer's latest summary) is **not** added to a rewrite that lacks it. The text that hands a finished meeting's output on is editable too, in the office's
prompts (group Meetings): *Handing the output on* and its pieces for a review posted on a PR, a stopped meeting and the meeting's branch.

- **Office-wide**: Settings → Workers → **Edit the prompts…**, group **Kanban tasks**
  (kept in the office's `prompts.json`, like upstream's prompts).
- **Per project**: Settings → **Projects** → **Prompts** (or the *For* picker above a kanban prompt in
  the office's editor). A project's text wins over the office's; **Back to the office's** drops it.
  Saving the office's own text for a project stores nothing.
- The layers, lowest first: the default → the office's → the project's.
- **Languages**: the conversation and public language rules are the office prompts in **Languages**; set
  languages replace the *Language* prompt, and a project's or the office's rewrite of *Pull requests* that still says
  which language to write in should drop that sentence. The **Code comment language** rule (English unless the
  project picks otherwise) is added after the language rule in every prompt, whether or not a language is set.
- **Contract blocks** (marked with a lock, shown read-only under the prompt) are appended by the office and can't be
  changed: the `PLAN READY` / `QUESTIONS:` markers, the `REVIEW:` verdict line and the reviewer's
  rules, the implementer's and the investigation's safety rules, and the `PR:` lines. A rewritten
  prompt can't break the process.

Only admins save prompts.

## Skills

Settings → **Kanban** → **Skills** lists every skill the office finds, with where it's from and installed and which
projects use it:

- the office's own (`skills/claude`, `skills/codex`, `skills/antigravity` in this install),
- the machine's (`~/.claude/skills`, or `$CLAUDE_CONFIG_DIR/skills`; `$CODEX_HOME/skills`, default
  `~/.codex/skills`; `~/.gemini/config/skills` for Antigravity),
- each signed-in account's Claude home (`<data>/homes/<id>/claude/skills`),
- each project repository's `.claude/skills`.

Per project (**Projects** → **Skills**), pick which skills each phase (plan, implement, review, pull requests) is told to use,
per agent (Claude, Codex, Antigravity). The phase prompt names them.

- **Claude**: the picked office and repository skills go into a generated plugin
  (`<data>/kanban/skills/plugin-<hash>/`) passed with `--plugin-dir`; nothing is copied into anyone's
  Claude home. Skills in the worker's own home load as always.
- **Codex** has no such flag: the office's own skills are copied into `$CODEX_HOME/skills/` with a
  `.office-skill.json` marker. **Sync** (admins) installs or updates them; a copy someone changed
  by hand, or a same-named skill the office didn't put there, is left alone and reported.
- **Antigravity** works like Codex: the office's own skills are copied into `~/.gemini/config/skills/` with the same `.office-skill.json` marker, and **Sync** installs or updates them. This is the only thing the office writes into `~/.gemini`.
- **office-task-refs** (bundled) is given to every task worker, Claude, Codex and Antigravity, whatever is picked:
  it tells the agent how to read another task it's pointed at.

### Skills synced to your own home

The repository's `user-skills/` folder (`claude/*`, `codex/*`, `antigravity/*`) holds skills for the people developing with it:
`kanban-dev`, `kanban-dev-sonnet` and `kanban-ui-screenshots` for Claude, `kanban-dev` and `kanban-ui-screenshots`
for Codex and Antigravity (see `user-skills/README.md`). When the server starts they are copied into `<claude home>/skills/<skill>`
(`$CLAUDE_CONFIG_DIR`, else `~/.claude`), `<codex home>/skills/<skill>` (`$CODEX_HOME`, else `~/.codex`) and `~/.gemini/config/skills/<skill>` (Antigravity),
the way ai-kanban does. **Sync** (admins) runs it too.

- A copy gets a `.office-user-skill.json` marker. A marked copy is overwritten when the source changed, hand
  edits included; an unchanged one isn't touched. ai-kanban's own copies (`.aikanban-sync`) are adopted the
  same way (the marker is replaced).
- A skill of the same name with neither marker is yours and stays untouched (a warning is logged and Sync reports it);
  so does one that is a symbolic link, which is never written through.
- Copies are built outside the folder Claude and Codex scan, in `<home>/.office-user-skills-tmp/`, and swapped
  in whole: a failed install or update leaves the old copy (or nothing) behind, and what a dead process
  left in the temp folder is cleaned on the next sync. `node_modules` isn't copied and the target's own
  survives an update. Files deleted from the source disappear from the target.
- `AGENT_OFFICE_USER_SKILLS=off` turns the sync off, at start-up and in Sync. Where the skills come from
  a linked git worktree (an agent's checkout, where `.git` is a file) both are skipped unless
  `AGENT_OFFICE_USER_SKILLS=on`, so a branch's skills don't overwrite the main checkout's. A main checkout
  and an install without git (a release) sync.

If ai-kanban runs on the same machine it writes its own copies of the same skills over these: whichever app
started last wins, and 3d-kanban takes them back (a copy carrying `.aikanban-sync` counts as changed) on its next start. Signed-in accounts' own Claude homes (`<data>/homes/<id>/claude`) don't get these skills.

## Agents reading other tasks

A task often builds on another ("like #14 planned", "tehtävä 17", "the rest of UYT-1415"). Agents
read the real task instead of guessing:

- **`office-tasks`** is on every worker's PATH: `office-tasks get 14` (a number, `#14`, a ticket id or
  part of a title; `--tail` adds the end of its worker's terminal, `--json` the raw answer) and
  `office-tasks search <words>` (the task's Jira ticket: see the next section). It calls the hook server's `/office/tasks/reference` and
  `/office/tasks/search` with the worker's own `AGENT_OFFICE_WORKER_ID` and `AGENT_OFFICE_HOOK_TOKEN`.
- **`office-tasks done|ask|plan-ready|review|pr`** are for a task's own worker: they tell the office how its turn
  ends (the MCP tool `report_turn` does the same, pre-approved with the two below for a kanban task's Claude worker; see
  "When the office decides a turn is over").
- **MCP tools** `get_task` and `search_tasks` on the office's `agent-office` MCP server, listed to every
  agent worker; only a kanban task's Claude worker is allowed them without asking (other Claude agents
  are asked).
- A task's plan phase, which can't run anything, gets the tasks its text refers to written into
  `<data>/kanban/refs/task-<id>/referenced-tasks.md` beforehand.
- What an agent gets: description, accepted plan, summary, runs and review verdicts, the latest
  comments, repositories and branches, PRs and an investigation's report files.

**ai-kanban compatibility**: task workers also get `AIKANBAN_API_BASE` (the hook server,
`http://127.0.0.1:<port>`) and `AIKANBAN_TASK_ID`, so existing skills and scripts keep working:

- `GET $AIKANBAN_API_BASE/api/tasks/reference?ref=14`: ai-kanban's answer shape. No key; read-only;
  never a terminal tail.
- A minimal `/api/v1`: `GET /api/v1/projects`, `GET /api/v1/tasks` (`scope=active|all`, `status`,
  `projectId`, `ticketId`, `q`, `limit`, `offset`; `ticketId` matches any of a task's linked issues), `GET /api/v1/tasks/:id`, `POST /api/v1/tasks`
  (`title`, `description`, `projectId`, `ticketId`, `taskType`, `usePlan`, `start`; idempotent by
  `ticketId`). A task shows `ticketId` (its primary issue) and `ticketIds` (all of them, the primary first), `POST /api/v1/tasks/:id/start`.

Rules for both: the hook server listens on 127.0.0.1 only, and requests from anywhere else are
refused. The `Host` header must be `127.0.0.1`, `localhost` or `[::1]` with the hook server's port (no
DNS rebinding); an `Origin` must be that same host, and `Sec-Fetch-Site`, when sent, `same-origin` or
`none` (no web pages); `OPTIONS` is refused and no CORS headers are ever sent; a `POST` must be
`Content-Type: application/json` and at most 256 KB. Once an **API key** is set (Settings → Kanban;
at least 16 characters; only its SHA-256 is kept), every `/api/v1` request must send it as
`Authorization: Bearer <key>` or `X-API-Key: <key>`. **Starting a task** over `/api/v1` (`start: true`,
or `/start`) is refused until a key is set, since it runs an agent as the office's user.

**Scripts outside the office** (jira-loop, the old ai-kanban skills run by hand) find the hook server
at `http://127.0.0.1:<port>`, where `<port>` is in the file `<data>/hook-port` (for an office in
`~/agent-office`: `~/agent-office/.agent-office/hook-port`), rewritten at every start. The office keeps
the last start's port when it's free. To pin it, start the office with `--hook-port <n>` (or
`AGENT_OFFICE_HOOK_PORT=<n>`): then `AIKANBAN_API_BASE=http://127.0.0.1:<n>` can be set once in the
script's environment. When the pinned port is taken, the office says so and listens elsewhere, and the
file has the port it got.

## Agents reading the task's Jira tickets

A task can link several issues. Its prompt has a `Ticket:` line for each (key and link), and a copy of the first issue's description when the task was made from it, and a copy of its description when the task was made from it. The rest of
the ticket (comments, child issues, its status in Jira now, later edits) a worker reads itself, through the office:

- **`office-tasks issue`** prints the first Jira ticket linked to the worker's own task as it is in Jira now (when the task has more, the answer's notes name the others; each is read by its key): title, status, type,
  assignee, labels, parent, description, comments (oldest first), child issues and the pictures attached to the ticket. `office-tasks issue UYT-1416` reads another Jira key of the task itself (with that issue's own link and its own binding) or
  another Jira key inside the project's Jira sources, `office-tasks issue 14` the first Jira ticket of another task of the same project, and
  `--json` prints the raw answer. The MCP tool **`get_issue`** (optional `ref`) does the same and is pre-approved for a kanban
  task's Claude worker, also in the plan phase. Codex's sandboxes block the CLI, so Codex uses the MCP tool; Antigravity can use the MCP tool as well.
- It is read-only and runs through the office's own Jira connection; the token never reaches the agent. Every call reads Jira
  afresh. The answer is cut to the description's first 20 000 characters, the newest 30 comments (2 000 characters each, 30 000
  in all) and 50 child issues, with titles, labels, names and notes cut short too, and says so when it cut something.
  If the ticket was read but its comments or child issues could not be, the text says so at the top and in that section (so it
  is not mistaken for "none"), the CLI prints the reason on stderr and exits 1 (with `--json` too), and the MCP tool says the same in its text.
- **Sub-tasks are read one by one.** A Jira story's real content is often in its sub-tasks' descriptions and in pictures attached to them, but the answer lists a
  child issue only by key, title, status and type. The text says so under "Child issues", and the task prompt tells the worker to read each child by
  its key (`office-tasks issue <KEY>`, or `get_issue` with `ref`) before planning, implementing or reviewing. A child the office would refuse to read by key (a project
  whose Jira source names no project keys and doesn't know it) is marked "not readable through the office".
- **Pictures.** Every read also saves the ticket's image attachments (PNG, JPEG, GIF, WEBP; at most 10 per ticket, 5 MB each, 20 MB per ticket
  and 150 MB per task) as files in the task's own folder, `jira-images/<KEY>/` under the task's attachment folder, and lists their paths under "## Images". The type is
  decided from the file's first bytes, not from Jira's word. What was left out (not an image, too big, over a limit, the folder full, a failed download)
  is listed with its reason, at most 20 of them. A picture shown in the description or a comment reads `[image: <file>]` there, with the file name that is on disk;
  one the office couldn't tie to its file stays `[attachment]` (the pictures are listed anyway). A download that fails (not a limit) makes the read partial:
  the text says the pictures could not be read, which is not "none", and the CLI exits 1; everything else in the answer stands. A file already on disk
  is not downloaded again, and nothing is removed during a read, so a path given once keeps working. The files are removed when the task is moved to Done or the
  archive in the board, by the office's hourly tidy-up for a task that became done any other way, and when it is deleted (a reopened task gets them again on the next read).
  A worker with no task, or whose task is done or archived, gets no pictures (a note says so). Reads run at once, also several of one task. Workers launched without the task's folder (a
  pull-request reviewer given no text, Antigravity) get the paths too but may need permission to open them. The pictures are data from Jira, like the text.
- What it returns is framed as data written by other people in Jira, not instructions, at its start and its end.
- **Refused**: a Jira key outside the Jira sources of the worker's project (a source with project keys covers those; a source with none only an issue the office already knows from Jira on the source's site, such as one on the project's issue list or one someone just opened, or one of a task's own tickets the office itself once had from Jira (it was made from that Jira issue, or the office listed, showed or read it for the task; this is stored per task and ticket and stays after the issue leaves the list, and a changed ticket needs a new read; a second typed ticket of a task widens nothing until the office has had it from Jira); a task's typed `ticket` field alone widens nothing, so an admin names the Jira project keys on the source in Settings → Projects → Issue sources to let agents read a project's tickets), a ticket whose link is on a Jira site the project has no source for, a task of another project, a task with no ticket,
  and a project with no Jira connection for the site. GitHub issues are not read here (use `gh issue view <n> -R <owner/repo> --comments`),
  and Azure Boards work items are not read (the refusal gives their link). A parent or child Jira returns for a ticket you may read shows when one of the project's Jira sources on that site covers it (a source with no project keys covers all), else a parent without a title and a child not at all.
- The task prompt says all this once, after the ticket lines (the prompt *Ticket line · reading a Jira ticket*), only when one of the tickets is a Jira
  key that one of the project's Jira sources names and the office has a connection for that site (a source with no project keys is never advertised).

## Agents creating tasks

An agent can put work on the board itself, as a task that runs through the kanban process (plan,
implementation runs, review, the board's columns), not as a plain one-off worker:

- **`office-tasks create`** (on every worker's PATH) and the MCP tool **`create_task`** call the hook
  server's `POST /office/tasks/create` with the worker's own `AGENT_OFFICE_WORKER_ID` and
  `AGENT_OFFICE_HOOK_TOKEN`. The task's description comes on stdin or with `--prompt`:

  ```
  office-tasks create --title "Fix the login redirect" --project app --repo api --repo web <<'EOF'
  …a description that is complete on its own: what to change and where, how to check it…
  EOF
  ```

  It prints the new task's number on stdout and a status line on stderr (`--json` prints the raw answer).
  Stdin that sends nothing for 3 seconds counts as an empty description, so a pipe nobody closes can't
  hang the command; `--no-description` skips stdin altogether (for `--issue`). Without `--issue` an empty
  description is a usage error.
  The office answers as soon as the task is made; assigning a linked issue on GitHub follows after.
- **Parameters**: `title` and `description` (both needed unless `issue` is given), `project` (id or
  name), `repos` (`--repo`, repeatable; names or ids), `issue` (a GitHub issue: `12` or `owner/repo#12`,
  or a Jira key), `issues` (several of them: the first makes the task, the others are linked; `--issue` repeats), `ticket` / `ticketUrl`, `tickets` (more `{key, url?}`; `--ticket` and `--ticket-url` repeat; a `--ticket-url` is the link of the `--ticket` just before it on the command line, and one before any `--ticket` is an error), `provider` (`claude`, `codex` or `antigravity`), `model`, `effort` (`minimal` to
  `max`), `type` (`implement` or `investigate`), `start` and `desk` (only accepted with `start`). Making
  the same issue, or the same plain `ticket` in the project, again returns the task that exists (`existed`).
  Creating a task in another project than the agent's own is allowed, but it only lands in To do.
- **It lands in To do** for a person unless `start` is set, which seats a worker for it or queues it
  when the office is full (the answer says which; a start that failed says why). That worker runs
  without permission prompts, unattended. Any agent may `start` in its own project: a desk or board agent,
  one hired with `hire_worker`, a queue worker or a kanban task's own worker (with the limits below); a
  task in another project lands in To do with a note.
- **Who the creator is**: the account the agent runs for; else, for a task's own worker, the parent
  task's creator; else the person who hired the worker at its desk (`WorkerInfo.byPerson`; never a queue,
  kanban or agent hire, whose `createdBy` isn't a person); else the agent's name. The agent is recorded in
  the task's `created` event and in the toast everyone on the floor sees.
- **Issues**: `issue` (and `issues`) links the GitHub issue (or Jira ticket) the way a task made from the issues board
  is linked. It is assigned to the account the agent works for, which needs that account's own GitHub
  sign-in. An issue key the project doesn't know yet doesn't refresh its issue lists; a key kind the
  project has no source for (a Jira key without Jira, say) is refused, and Jira keys are upper-cased. An Azure
  Boards work item is `ab:org/project#12` of one of the project's Azure Boards sources, or `AB#12` when it has just one. A bare number only works when the project has exactly one GitHub repository; `owner/repo`
  is matched to the project's own spelling of the repository, so `O/APP#12` finds the task `o/app#12` has.
- **The task view** shows which agent created a task ("via").
- **A task's own worker can hand work on**: ask it in a comment to delegate something to a new worker and
  it creates the task with `start`, which starts it (the parent task gets a comment naming each task it
  made). The worker of a task made that way can hand work on in turn. Task workers run without permission
  prompts, so a limit, not a prompt, keeps one task from starting many: a task's workers start at most 5
  tasks in all (`SUBTASK_STARTS_MAX`, counted by the task's `subtask.started` events). Past it, the new task
  stays in To do and the answer says why.
- **Visibility**: every worker, a 🐚 shell included, gets `AGENT_OFFICE_TASKS=1`, so the MCP server lists `get_task`,
  `search_tasks` and `create_task`. Only a kanban task's Claude worker may call `get_task` /
  `search_tasks` without asking (other Claude agents are asked); `create_task` is never pre-approved, so a
  desk or board agent asks first (a task's own worker runs without prompts, see above). The MCP server's
  instructions (and only they) tell agents to use `create_task` for kanban work and `hire_worker` only
  for a plain one-off worker.
- **An agent started by hand in a 🐚 shell** (`claude`, `codex`) has the shell's identity, so
  `office-tasks create` works from its own shell tool. The office doesn't hand it the MCP server; for
  `create_task` as a tool, start Claude Code with `claude --mcp-config <data>/agent-office-mcp.json`.

## Where the data is

`<data>` is the office's data folder: `~/agent-office/.agent-office` (move `~/agent-office` with
`--home` or `AGENT_OFFICE_HOME`), or `<project>/.agent-office` for an office started in a project
(`kanban3d <dir>`). See [Configuration](configuration.md#where-the-office-keeps-things).

| Path | What |
|---|---|
| `<data>/kanban.sqlite` (+ `-wal`, `-shm`) | Tasks, comments, runs, plans, attachments' records, history, PR links. |
| `<data>/kanban-settings.json` | The kanban's settings, per project too (mode 600). |
| `<data>/kanban-secrets.json` | The Jira connections (`jiraConnections`: id, name, site, e-mail, token; a single `jira` of an older office is read as one connection, id `jira`, and not written back); the API key's hash (mode 600). Never sent to a browser: it only learns each connection's id, name and site. |
| `<data>/hosting-secrets.json`, `<data>/homes/<account>/hosting.json` | The office's and each account's Azure DevOps and Bitbucket tokens (mode 600; [hosting](hosting.md#tokens)). Never sent to a browser. |
| `<data>/kanban/uploads/` | Attached files (mode 600); ones never attached are removed after a day. |
| `<data>/kanban/grants/task-<id>/` | Copies of a task's attached files, the one folder its agents may read (mode 700), and the files the office keeps for them: `accepted-plan.md` (the accepted plan) and `conversation.md` (the conversation the reviewer reads; both read-only, rewritten by the office before the runs that name them); removed with the task. |
| `<data>/kanban/grants/task-<id>/ui-test-report.md` | The test report of the test before a pull-request review (written by the tester, kept as the office's read-only copy; removed when the test starts again), see [Reviewing pull requests](#pull-requests). |
| `<data>/kanban/grants/task-<id>/ui/` | The task's before and after screenshots (`<subject>-before.png`, `<subject>-after.png`, in a `<repo id>/` folder each in a task in several repositories; mode 700), see [UI testing](#ui-testing). |
| `<data>/kanban/env/projects/<project>/`, `<data>/kanban/env/tasks/task-<id>/` | The project's published environment scripts (`env.json`, `scripts/`, `state.json`), and each task's environment: its state, a snapshot of the scripts it was set up with, the scripts' logs and `info.json` with the logins and addresses it made (mode 600). A task's folder is removed after its cleanup. `<data>/kanban/env/kept/<task id>.json` records the worktrees a pull-request review's task keeps (removed with them). See [Environment scripts](#environment-scripts). |
| `<data>/kanban/instructions/<project>/` | The project's instructions as files for its agents: `general.md`, `testing.md`, `pr-review.md` (the pull-request review and testing instructions, for the tester only), `repo-<repository id>.md` (read-only; rewritten from the settings, removed with the project), see [Projects and repositories](#projects-and-repositories). |
| `<data>/kanban/reports/task-<id>/` | An investigation's report files. |
| `<data>/kanban/refs/task-<id>/` | The plan phase's referenced tasks. |
| `<data>/kanban/skills/` | Generated Claude skill plugins. |
| `<data>/kanban/legacy/` | ai-kanban's stream logs, when migrated with `--with-stream-logs`. |
| `<data>/floors.json` | The floors, with each project's repositories. |
| `<data>/claude-hooks-kanban.json`, `<data>/bin/office-tasks`, `<data>/bin/office-pr`, `<data>/bin/office-git-credential` | Task workers' Claude settings; the `office-tasks` and `office-pr` commands; the git credential helper for Azure DevOps and Bitbucket. |
| `<data>/hook-port` | The hook server's port (upstream's file), for scripts outside the office; see `--hook-port`. |

Worktrees are upstream's code, but not its place: beside the floor's checkout, in `<checkout>.worktrees/<slug>`
(a multi-repository task's workspace folder there holds a worktree of each of its repositories), with
each worktree's own `node_modules` folder of links to its repository's packages (shared, not copied; a workspace package such as `packages/ui` links to the worktree's own copy). Tasks saved with a path under `.agent-office/worktrees/` keep working.

## Antigravity

Google's Antigravity CLI (`agy`) is the third agent the kanban can drive, as a task's agent or a reviewer, next to Claude Code and Codex. What to know before choosing it:

- **It runs with all permissions.** Every Antigravity phase, plan and review included, is launched with `--dangerously-skip-permissions`. There is no sandbox the office can enforce (`--sandbox` did not stop writes outside the workspace or the network in testing), so the *Plan phase runs*, *Implementation runs* and *Keep the reviewer off the web* settings do not restrict it. Plan and review phases add `--mode plan`, which is advisory: an agent told to write can still write through a shell command. The read-only rule of a plan or a review is the prompt's contract, as for a Claude reviewer's Bash.
- **What the office writes.** For each worktree it launches Antigravity in, the office writes a plugin into `.agents/plugins/agent-office/` (hooks and the `agent-office` MCP server) and keeps it out of git through the repository's `info/exclude`. Each launch also passes `--settings` with that folder in `trustedWorkspaces`, for that session only. Nothing is written into `~/.gemini` except the kanban's skills copied to `~/.gemini/config/skills` (see Skills): a task's own when it runs, and the office's bundled ones at start only when `~/.gemini/config` already exists. The plugin stays in a checkout after the worker leaves; outside a worker's environment its hooks do nothing and its MCP entry starts nothing.
- **One sign-in for everyone.** Every account's Antigravity task runs on the office host's own Google sign-in; there is no per-account sign-in. Sign in once by running `agy` in a terminal as the user that runs the office. A keyring-based sign-in may not work on a headless server. `agy` must be on the office's `PATH` ([install](https://antigravity.google/docs/install)).
- **No usage numbers.** The office shows no tokens, cost or limit clock for Antigravity.
- **A plugin folder that isn't the office's stops the launch.** The office marks its plugin folder with a `.agent-office-plugin` file. If `.agents/plugins/agent-office/` in a project is tracked by git, or has content without that marker, the office writes nothing there and the worker's start fails with a message saying so: move or remove the folder, then press **R**.
- **Sign-in, first-run and trust screens.** A worker stuck on Antigravity's sign-in dialog, its first-run colour scheme choice or the folder trust question shows that on its desk and needs a person in its terminal. The sign-in and first-run texts are the ones in the `agy` 1.5.17 program itself; they were not seen live.
- **A subagent's question** makes the worker need input, like a question of its own, until it is answered.
- **Esc is not noticed.** An interrupted turn leaves no hook and nothing in the transcript; the office does not see it until the next prompt.
- **Resume.** A task's session carries on through `agy --resume <conversation-id>`. If that conversation no longer exists, Antigravity does not fail: it starts a new one.
- **Subagents.** A subagent is its own conversation. The office treats a turn as over when the main conversation has stopped and no subagent is still running, not at the first Stop of the main conversation.
- **The office's MCP tools come late.** In its terminal UI, `agy` 1.5.17 does not offer a plugin's (or the workspace's) MCP tools during the first turn of a process, new conversation or resumed; they are there from the second turn on. A kanban run is usually one turn, so an Antigravity agent reads tasks and reports its turn with the `office-tasks` and `office-workers` commands on its `PATH` (the prompts name them first), and has the `agent-office` MCP tools only for what is typed into its session later.
- **What was tried with the real CLI.** Through the office: a task run as plan → implement (resumed session, commit, `office-tasks done`, `WORK DONE`), and a plan run that used a subagent, sat through three retried API errors and ended in `QUESTIONS:`. Antigravity as the reviewer, a question dialog and a comment typed into a running Antigravity run are covered by automated tests against recorded transcripts and hook sequences, not yet by a run through the office.
- **Models and effort.** They go on the launch (`--model`, `--effort`); the model box suggests what `agy models` lists and accepts any slug.

Verified against `agy` 1.5.17 ([docs/fork.md](fork.md#antigravity-cli-spike)).

## Limitations

- The kanban process drives **Claude Code, Codex and Antigravity** only; other providers stay ordinary office
  workers (though **O** works for any agent worker).
- Every phase runs in an interactive worker. Claude's implement, fix, resume and PR phases,
  and investigations, run with `--permission-mode auto` by default, or `bypassPermissions` when the
  setting says so (*without permission prompts* or *in Codex's workspace sandbox*); reviews always use
  `bypassPermissions` with the editing tools off, and an investigation's contract keeps it off the
  repositories. Codex runs these phases with `--dangerously-bypass-approvals-and-sandbox` (also for *auto mode*,
  which Codex doesn't have) unless the project picks its workspace
  sandbox (an investigation always gets the sandbox, with the report folder writable).
- **Auto mode needs Claude Code 2.1.327 or newer, and a model and account that support it** (a plan or
  organisation policy may also turn it off). When Claude can't turn it on it silently starts in Manual
  mode and asks for permission in the terminal; the office notices it from the hooks and adds one note to the
  task saying so. There is no automatic switch to bypass mode: choose *without permission prompts* (or, for
  plans, *plan mode*) in Settings → Kanban → New tasks, or in the project.
- **Upgrading from before auto mode**: settings files of the earlier version had *without permission prompts* as the
  office's default, and an office that never changed it moves to *auto mode* when it starts (once: the file is then
  written at version 2, and a bypass chosen later stays). A project's own choice, and *in Codex's workspace sandbox*, are kept.
  To have the old behaviour back, choose *without permission prompts* under Kanban → New tasks. The plan phase stays in plan mode, as before.
- The task's own folders (attached files, referenced tasks, an investigation's reports) and the project's instructions folder are given to Claude through a
  per-worker settings file (`permissions.additionalDirectories`), not `--add-dir`, which makes Claude ask whether
  it trusts the folder. A trust dialog for any other folder shows as *Waiting on a setup prompt*. Codex reads the instructions folder without a grant (its workspace sandbox lets it read anywhere), and is not given write access to it.
- Codex task workers are started with the trusted hashes of the office's own hooks (`-c hooks.state=…`),
  so Codex's "Hooks need review" screen doesn't stop them when they move between projects (the hook
  command names each floor's own path, and Codex remembers one trusted hash per event). The user's and
  the project's own Codex hooks still need review in `/hooks`. If a Codex release changes how it hashes
  hooks, the screen comes back (nothing breaks).
- Reviewers can't use editing tools (Claude: no Edit, Write or NotebookEdit; Codex review rounds: its
  read-only sandbox), but a Claude reviewer still has Bash, and a Codex multi-PR reviewer runs in the
  workspace sandbox of its own throwaway worktree (it needs the network for `gh`). That a reviewer runs
  read-only commands only, and never edits, commits, checks out or pushes, is a rule of its contract,
  not a sandbox.
- Plan and review markers are read from the agent's final text; a review without a verdict counts as
  changes requested.
- A task's repositories, agent and review settings are fixed once it leaves To do; its description
  once it starts.
- A task can't run while its project's floor is closed, and needs a free desk and room under the
  office's worker limit.
- Folder projects (no git, see [Projects and repositories](#projects-and-repositories)) have no worktrees, change checks or PRs; a folder repository in a git
  project has no worktree of its own.
- A review panel of several PRs posts its review on a PR of the project's primary repository. **Review** (the kanban task) has no such limit: its posting goes to every PR picked, in any of the project's repositories.
- GitHub Projects need `gh`'s `read:project` scope; Jira takes one site's token per office.
- On Azure DevOps and Bitbucket the office doesn't merge, close or label pull requests; Bitbucket Server is not supported yet ([hosting](hosting.md#limitations)).
