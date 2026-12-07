# dsh-engineering-team

**English** | [简体中文](README.md)

Organizes several DSH sessions into an organization with positions, manuals and approval gates, instead of a pile of ad-hoc child chats.

- You talk to one **leader**.
- A **position** exists independently of its session: sessions can be rotated while the position, its manual, its log and the documents between positions stay in the workspace.
- Adding or removing a **department** needs your approval; adding or removing an **executor** needs the leader's. Until approved the position does not exist at all.
- Positions are **silent by default**: no session, no quota, until work is given to them.
- Messages between positions are one-way, append-only **relation documents** — one file per direction, hash-chained — and a position can only read the document addressed to it.
- **Tasks** are separate from messages: state, owner, dependencies, artefact references and acceptance.
- **Version work**: a task opens a branch and a worktree, and a merge request needs a recorded test verdict plus your approval before the plugin runs `git merge`.
- **Rules** are layered — the project conventions plus the department rules from the root down to the position — and enter each onboarding prompt; an edit is submitted as a draft and only takes effect after you confirm it in the panel.
- **Usage** is counted per session and per position — facts only, no price guessing.

## Requirements

- DeepSeek Harness **0.2.1-rc.3 or newer** (`0.2.2-rc.*` and `0.3.0-rc.*` are included).
- git in the workspace for the branch / worktree / merge features; skip them and git is not needed.

## Install

**From GitHub (recommended)** — in DSH open **Plugins → + Add plugin** and enter:

```text
github:wth373737/dsh-engineering-team
```

then **restart DSH once**; the host half and the client panel are both assembled at startup.

**From a local checkout (development)** — add the package to a profile (`link:<path>` / `file:<path>`); the bundled `cordis.patch.yml` inserts the row. `plugin_manager`'s `install_bundle` pointing at the directory works too.

This package has **no runtime dependencies** and imports no `@deepseek-ai/*` package: a `link:`-installed workspace plugin cannot resolve the harness's own packages, so the tool declarer is bundled in `lib/core/tool.js`. The `@deepseek-ai/dsh` entry in `package.json` is a peer declaration only, stating the host version it is built against.

Optional config: `maxRunning` — how many company sessions may run at once (default 3).

## Use

A pill appears on the tool row; click it to make this session the leader, then open the "organization" panel:

- positions as an indented tree, each with a readable manual, the tail of its log, pinned model and permission, its own submit quota, and the edges it may send to and receive from;
- pending approvals (new/removed departments and executors);
- an audit timeline across positions (open/close/arrive/wake/submit/archive/manual edits);
- rotation: a position shows turns / threshold and is flagged when due; a superior rotates a subordinate with `team_rotate`, or automatic rotation runs it when idle. Only you can take over the leader;
- tasks grouped by state (blocked / awaiting acceptance / in progress / todo / done), with branch, dependencies and artefacts; acceptance or return-with-reason;
- reports, and a merge queue where a merge needs a passing test verdict and your click; conflicts stay in a merge worktree.

Settings live under **Settings → 编制系统**: concurrent-session cap, audit size, five submit quotas, three rotation thresholds, auto-rotation, base branch, worktree directory, branch prefix, verify command, merge executor, merge-needs-approval, branch-before-review.

## Tools

All positions: `team_status`, `team_read`, `team_send`, `team_broadcast`, `team_conventions`, `team_rules`, `team_submit`, `team_read_layer`, `team_archive`, `team_hire`, `team_fire`, `team_release`, `team_rotate`, `team_handover`, `team_task_create`, `team_task_update`, `team_task_list`, `team_task_start`, `team_task_commit`, `team_merge_request`, `team_merge_verify`, `team_merge_resolve`.

Leader only: `team_approve`, `team_report`, `team_open`.

## Mechanical guarantees vs prompt-only

Enforced in code: one live session per position; append-only documents; write-once layer packages; edge direction; archive before rotation; hire/fire approval; an approval creates a position but not a session; the company directory is written only through the `team_*` tools; read isolation (`read`/`glob`/`grep` judged by path, shell access to the directory refused).

Prompt-only: whether an archive is complete and whether a summary is faithful. The UI labels the two classes separately.

## Direct-submit quota

`team_submit` counts against the current session and resets on rotation: leader unlimited, test-department lead 8, test executor 6, department lead 4, executor 2.

## Development

```sh
node --check lib/index.js
node test/store.test.mjs
node test/delivery.test.mjs
node test/guard.test.mjs
node test/quota.test.mjs
node test/tool.test.mjs
node test/tools.test.mjs
node test/errors.test.mjs
node test/settings.test.mjs
node test/turns.test.mjs
node test/tasks.test.mjs
node test/git.test.mjs
node test/usage.test.mjs
```

All tests are plain `node:test` and do not need a running harness. The delivery path is covered with a fake ctx: lazy wake-up, parent/sibling/cross-branch carriers, the concurrency cap and pinning.

## Known limits

- The read fence is decided from path text; a deliberately crafted shell command can still get around it. It guards the main road, not a sandbox.
- Permission pinning lands after a session starts, so the first turn has a small window.
- The organization chart is an indented tree, not a graphical canvas; edges are shown as position-id lists.
- SSE is a process-wide broadcast shared by every company; the client re-fetches on the event, so data does not cross.
- The worktree directory and the company data directory are only warned about, never added to your ignore file for you.
- Worktree isolation is cooperative: the session cwd is moved and a narrow guard blocks `git commit/merge/push` at the repository root, but a shell can still go back to the main tree or use relative paths. Real per-directory isolation needs per-session file scopes in the host.
- Conventions are injected only at onboarding (first wake or rotation); a session already running must re-read them or call `team_conventions`.
- Usage is flushed when a session goes idle: a crash or a never-idle session loses that slice, and only events after this version are counted.
- Relation documents have hard limits — 64 KiB per entry, 1 MiB per file; anything larger is refused and pointed at `team_submit` layer packages.

## License

MIT