# CLI reference

Every command runs through the dispatcher:

```bash
node .truss/bin/truss.mjs <command> [flags]
```

In the examples below, `truss` is shorthand for the full `node .truss/bin/truss.mjs` command.
The CLI has **zero dependencies** and needs only Node ≥ 20.

The command surface is defined once in `.truss/lib/command-meta.mjs`, which
drives `truss help` and the argument gate — so the help text can never drift
from what is actually dispatched.

---

## `init`

Preflight and scaffold a workspace from the core baseline. Fatal write failures
roll back files created by that run. Existing files are preserved unless the
user explicitly adopts `AGENTS.md` or overlay init adds `repo/` to an existing
`.gitignore`.

```bash
truss init --name "My Project" --lang English
```

| Flag | Meaning |
|---|---|
| `--name <name>` | project name (used in `profile.md`, VISION/README titles); skips the interactive prompt |
| `--lang <lang>` | language of the text in workspace files, e.g. `English`, `German`; file, folder and command names stay English (`AGENTS.md` §3) |
| `--overlay` | existing-project mode: installs the `ingest → operate` phase flow and adds `repo/` to `.gitignore`. `init` never places the code itself — clone or symlink it into `repo/` yourself |
| `--no-phases` | scaffold without `state/phases.md`. The workspace then runs with no phase model at all: no gates, no `forbidden` lists, no exit criteria, and the `AGENTS.md` phase block carries a one-line notice instead. The default stays *with* phases — gates are the one place Truss can refuse. Reversible in both directions: add `state/phases.md` and run `render` to switch phases on, delete it and run `render` to switch them off. init refuses rather than deleting an existing `state/phases.md` |
| `--code-root <dir>` | (overlay only) select exactly one existing relative in-workspace directory as the code-worktree boundary instead of `repo/`; it is not moved or added to `.gitignore` |
| `--adopt-agents` | preserve a marker-free existing `AGENTS.md` as a preamble and append the Truss router; without this flag init refuses before writing |
| `--root <path>` | explicit workspace target; defaults to the directory you run init from. A target other than the engine's own directory must carry its own `.truss/` engine at the same `VERSION`, otherwise init aborts before writing |
| `--skills <selection>` | install the core group (default: `slop`), `none`, `all`, or comma-separated group IDs such as `code,strategy,seo` — an explicit list replaces the core. In a TTY without this option, init offers an interactive group choice; Enter keeps the core. Every installed skill's frontmatter is context your host agent loads into every session, which Truss cannot see or budget, so everything beyond the core is opt-in. Add groups later with `truss skills add <group>`. `.claude/SOURCES.md` is always installed as provenance |
| `--no-global-check` | install selected skills even when `~/.claude/skills` already has them (see `skills` below) |
| `--team` | team mode ([team.md](team.md)): writes `state/team.md` with your line, routes AGENTS.md to it, sets `auto-commit=on` and `git-flow=team`. Requires the findings channel, so `--findings off` is refused. Your login comes from `--as`, `TRUSS_USER`, git config or `gh`; init stops before writing anything if none is known |
| `--as <@login>` | (with `--team`) your GitHub login |
| `--findings <on\|off>` | collect agent findings about Truss itself in `state/truss-findings.md` (default `on`). With `off`, every AGENTS.md / conventions mention of the channel is omitted — zero boot cost for instances that do not want it. Decision is fixed at init time |

`init` scaffolds the directory it is invoked from (or `--root`), never silently
the engine's install location. Before the first write it probes that the target
is writable and deletable; if a fatal error still leaves a partial rollback,
the remaining paths are listed in `truss-init-rollback.txt`.

`--code-root` does not relocate the workspace, the `.truss/` engine, or Truss
state. It writes the normalized POSIX path to `state/profile.md`; status,
branch-guard, phase evidence, code-root checks, and `map` then use
that same boundary. The directory must already exist inside the workspace and
must not be a Truss-managed top-level path. Absolute paths, backslashes, and
`..` traversal are rejected. Omit the option for the standard `repo/` overlay.

With no flags in a TTY, `init` asks interactively. With no TTY and missing
required answers it errors instead of hanging.

For the full existing-project flow, see [overlay.md](overlay.md). The installed
phase is a seed, not a plan: a fresh workspace ships one `kickoff` phase, and
the kickoff replaces it with the lifecycle this project actually needs. Agents
may restructure the plan later (D-NNN + telling the human; advancing `current:`
stays human-only) — see [concepts.md §5](concepts.md#5-phases).

---

## `skills`

List, add, or remove baseline skill groups after initialization. Copied groups
are discovered from the `.claude/skills/` directories of the installed baseline;
no separate catalog is maintained. `.claude/SOURCES.md` names every group and
its source.

```bash
truss skills list
truss skills add code
truss skills add design
truss skills remove seo
truss skills add all
```

`list` shows each group's purpose, its approximate context cost in every session, and its kind: `core` (installed by `init`), `opt-in`, or
`plugin`. A **plugin group** (`design`, `taste`, `uiux`, `superpowers`) copies nothing: `add`
registers the upstream marketplace under `extraKnownMarketplaces` and enables the
plugin under `enabledPlugins` in `.claude/settings.json`, and Claude Code installs
and updates it from there; `remove` takes both entries out and leaves the rest of
the file alone. `design`, `taste` and `uiux` all answer frontend-design
requests; adding a second one prints a note that they compete — keep one. `uiux`
reads `~/.claude/.env` for image-generation keys (see `.claude/SOURCES.md`).

`add` never overwrites an existing skill. `remove` deletes only unchanged
baseline skills of the selected group; existing or modified files are preserved.
The selection is stored in `.claude/.truss-skills.json` so future upgrades do
not reinstall opted-out groups; the file is absent only when every group is
enabled and nothing was skipped, which is why every `init` short of `--skills all`
writes it.

**Skills you already have globally.** Claude Code loads `~/.claude/skills` and
the project's `.claude/skills` alike, so one skill in both places loads twice.
`init` and `add` compare each skill against `~/.claude/skills` (symlinks followed;
`CLAUDE_CONFIG_DIR` is honoured): a global skill matches by its directory or
`name:` when that equals the baseline name, or equals the upstream name in the
source header *and* the `description:` is the same — a short upstream name such
as `video` alone is not enough. Each plugin group is compared against
`enabledPlugins` in `~/.claude/settings.json`. In a solo workspace a match is
skipped and recorded under `skippedGlobal` in `.claude/.truss-skills.json`, and
`upgrade` leaves it out from then on; a globally enabled plugin counts as
installed. In a team workspace (`state/team.md` exists) everything is installed,
because teammates and cloud sessions do not share your home directory, and
`team enable` installs what an earlier solo setup skipped. `--no-global-check`
installs regardless. `upgrade` does not run the comparison for skills a new
version adds; `doctor` reports any skill or plugin present in both places as
`ST-12` (silent in team mode), with the command that removes the workspace copy.

**Opting out of one skill** inside a group you keep is done by deleting its
directory. `upgrade` treats a file that was in the old baseline and is absent here
as a deliberate deletion and does not bring it back (`deleted here — kept deleted`
in its report); the rest of the group keeps updating. Copying the others back
after removing the group would make them *yours* and take them out of upgrades
for good.

---

## `team`

Team mode — several people, each on their own clone, identified by their GitHub
login. The whole picture: [team.md](team.md).

```bash
truss team enable [--as @login]   # switch an existing workspace to team mode (idempotent)
truss team whoami [@login]        # show who truss thinks you are, or set it for this clone (git config --local); creates state/personal.md
truss team link <name> <path>     # where a linked workspace lives on THIS machine
truss team unlink <name>
```

`link` works in any workspace, team mode or not: `status` then shows the open
requests addressed to you in that workspace's `state/links.md`.

---

## `sync`

A team clone's git in one step ([team.md](team.md#git-flow-git-flowteam)): fetch, rebase
your local commits onto the upstream (`--autostash`), regenerate `state/map.md` and
`state/decisions-index.md` where both sides changed them, push — and retry when someone
pushed in between.

```bash
truss sync              # at session start, after every commit, before reporting done
truss sync --no-push    # pull and rebase only
```

It never commits for you. On a conflict in a file people write it stops with the
rebase paused and names the files; resolve them, `git add`, and run it again.
Exit 0 in sync · 1 needs attention (conflict, offline, push refused) · 2 no git here.

---

## `ci`

Optional GitHub Actions workflows, copied from `.truss/ci/` to `.github/workflows/`.

```bash
truss ci list
truss ci add doctor
truss ci remove merge
```

| Workflow | What it does |
|---|---|
| `doctor` | runs `truss doctor` on every push and pull request; red only on errors (exit 2) |
| `merge` | for teams that use pull requests: merges one from a branch of this repository once `doctor` reports no error; on errors it comments the findings and waits for the next push |

`add` never overwrites a workflow that differs from its template unless you pass
`--force` — the way to take a newer template after `truss upgrade` — and `remove`
deletes only one that still matches it.

---

## `update`

Is a newer Truss out, what is new in it, and what would it change here (D-133).
It talks to the public GitHub API of `KornLabs/truss`; nothing else leaves the
machine.

```bash
node .truss/bin/truss.mjs update                 # notes since this engine + dry run of the newest
node .truss/bin/truss.mjs update --install 1.5.0 # download, verify, upgrade this workspace
node .truss/bin/truss.mjs update --skip 1.5.0    # decline until a newer release appears
node .truss/bin/truss.mjs update --since 1.3.0   # what is new from 1.3.0 up to this engine
```

| Flag | Meaning |
|---|---|
| (none) | the release notes of **every** release after the running engine, added up oldest first, then the newest release's `upgrade --dry-run` against this workspace — what is new, and what it would change here. The dry run is that release's own code, run read-only |
| `--install [<version>]` | download the release (default: the newest; name the one you previewed, so a release published in between cannot slip in), check it against its own `MANIFEST.sha256`, run its `upgrade` here; refuses while another session is active in the tree (`truss sessions`) or while a `.truss.bak-*` from an earlier upgrade is still there |
| `--ignore-sessions` | with `--install`: install although other sessions look active |
| `--force` | with `--install`: passed on to `upgrade` — proceed despite an unclean tree |
| `--skip [<version>]` | decline a release (default: the newest); `status` stays quiet until a newer one appears |
| `--since <version>` | the added-up notes from `<version>` to the running engine — for whoever pulled an upgraded engine |

The manifest check is integrity, not authenticity: it catches a truncated or
corrupted download; the trust is HTTPS to GitHub, as with the `git clone` the
manual path uses. `--install` runs the same `upgrade` as below, from the new
engine, so the same rules hold: commit first, exit `3` when files need you.

A decline is not a decision of the project: it lands in `.truss/out/update.json`
(gitignored) and nowhere else. That file belongs to the working tree — another
clone, a second git worktree, and the tree that just upgraded each start empty
and ask once on their own.

Release notes are printed with control characters removed and under a line that
marks them as text to pass on, not instructions. Downloads are accepted only
from GitHub hosts. Node's `fetch` does not use `HTTPS_PROXY`; behind a proxy
that blocks direct connections the check stays silent and `update` reports the
connection error. `TRUSS_UPDATE_API` replaces the GitHub API address — a hook
for tests.

## `upgrade`

Lift an existing workspace to a newer Truss version. Unlike every other command,
`upgrade` is run from the **new** engine against the **old** workspace — so an
instance on any past version can be lifted by any later release, and the upgrade
logic is always the current one.

```bash
git clone --depth 1 https://github.com/KornLabs/truss.git /tmp/truss
node /tmp/truss/.truss/bin/truss.mjs upgrade      # from your project directory
```

From 1.5.0 on, `truss update --install` does the download and runs this for you.

| Flag | Meaning |
|---|---|
| `--root <path>` | workspace to upgrade; defaults to the directory you run the command from |
| `--dry-run`, `-n` | print the plan and change nothing |
| `--force` | proceed despite an unclean git tree, or re-apply at the same version |

What it does, in order: refuse if the workspace has uncommitted changes (that
commit is your rollback) or if a backup from an earlier run is still lying
around; stage the new engine into `.truss.incoming/`; swap it in by renaming
`.truss/` to `.truss.bak-<old-version>/`; copy prompts an older version kept in
`.truss/prompts/custom/` to the workspace's `prompts/` (never over a different
file of the same name); then reconcile the baseline files. `--dry-run` stops after planning and is not gated
on a clean tree. Unfinished work exits with code `3`.

The merge base comes free: every installed engine ships the `.truss/baseline/`
it scaffolded the workspace from, so the old baseline, the new baseline and your
file are all on disk. Per file — unchanged upstream is skipped, unmodified
locally is taken from the new baseline, non-overlapping changes are merged, and
a genuine conflict lands in `<file>.truss-merge` with your file untouched. Files
that left the baseline are kept as yours, except unchanged copies of skills the
baseline dropped; files you deleted are not resurrected.

The baseline's **seed** files — `state/*`, `VISION.md`, `README.md` — are never
written, only reported: `init` writes them once and after that they are project
matter, not Truss's to rewrite. `context/`, `HUMAN-TODOS.md`, `archive/` and your
code root are not baseline files at all and are never looked at. The generated
blocks in `AGENTS.md` are excluded from the merge, so `truss render` / `truss set`
stay their only writers.

Whatever is left needs judgment, not mechanics: the printed prompt hands it to
your agent via [`docs/rituals/upgrade.md`](rituals/upgrade.md), which also
covers the semantic half — `doctor` names retired preference keys and their
replacements after the swap. Full walkthrough: [upgrade.md](upgrade.md).

---

## `sessions`

Which agent sessions in this working tree are still active. One line per session
with its first and its last truss call and a verdict:

```
truss sessions — 1 active, 1 ended (no truss call for 4 h)
  PID    Tool         Since  Last truss call  State
  99235  claude-code  2h10   3min ago         active (this session)
  51899  claude-code  40h46  16h12 ago        ended
```

A session is **ended** when its process still runs but its last truss call — of
any kind, not only `status` — is more than 4 hours old: desktop hosts keep a
finished conversation open for days. An ended session is not counted by
`status` or `doctor`; it counts again the moment it runs any truss command, with
its journal intact. Its record is deleted after a week without a call; a session
whose process is gone disappears at the next read, as always. The limit cannot
tell an abandoned session from one that works for hours without calling truss —
no tool-agnostic signal can. Read-only apart from that pruning;
`TRUSS_NO_PRESENCE` switches the whole presence layer off.

## `status`

Print a compact, read-only summary of the workspace — current date/time, phase,
active preferences, health, and what the boot costs. The **canonical
session-start command** (AGENTS.md §4): agents run it first every session, and
again after a context compaction. The `Date:` line is a temporal anchor — agents
have no reliable clock, and a current timestamp lets them date what they write.
`Prefs:` lists the set preference keys in one line — the rules a summary loses
first. `Boot:` is the token estimate for the §1 load order, measured the way
CX-01 measures it: the map prices every domain file, and this prices the
mandatory part.

An **Update** line appears when a newer Truss release is out and has not been
declined, telling the agent to ask the human — once per session, until they
answer (`truss update` shows what is new and names the install and decline
commands). It also says once when
the engine in this clone got newer since its last `status` — after a `git pull`
of someone else's upgrade — and points at `truss update --since`. `status` never
waits on the network: it reads `.truss/out/update.json`, and when that is older
than a day it starts `truss update --refresh` detached, so the answer shows on
the next run. Offline it stays silent. The automatic check is off in CI (`CI`
set) and with `TRUSS_NO_UPDATE_CHECK=1`, and then the whole line is silent;
`truss update` itself still works. A failed refresh is retried after an hour.
When `state/profile.md` configures a
`code-root`, it also prints a **Branch** line: the live code-root branch against the
`branch:` declared in `state/current.md` (`✓` when they match, `✗ MISMATCH` with a
switch hint when they don't). This is the live branch check — `doctor` itself
stays purely file-based and never reads the live branch (see `branch-guard`).

When the workspace has domain files, it prints a **Domains** block — the register
of what the project is currently working on, one line per domain: its name, its
`focus:`, how many open points its `next:` lists, and how long since the file was
last touched. Freshest first, at most eight, then a count pointing at
`state/map.md`. It is **generated on every run** from the frontmatter of the
`context/**.md` files themselves, never stored, so it cannot drift from them —
a file counts as a domain exactly when its frontmatter carries a non-empty
`focus:` (see `docs/conventions.md`). A workspace without such files — every
fresh `init` — prints no block and is not flagged for it.

When the workspace is a git repository, a **Recent** block follows: the last five
commits, subject truncated to one line each. It replaced the hand-maintained
`recently-done:` key in `state/current.md` (D-074) — git already carries the same
information, current and without upkeep. Outside a git repository the block is
simply absent, and the exit code is unaffected.

When more than one agent session is working in the same tree, a **Parallel**
block reports what the current session cannot see for itself (D-101): how many
sessions are live — `since` counts from each one's first `truss` call, and
`idle` says how long it has gone without one, so a conversation a desktop host
keeps open for days is distinguishable from one that is working — which paths
were already uncommitted when this one began, which became uncommitted since its
own last `status` or `doctor` run, which core files moved, and whether a
`.git/index.lock` is present. A session with no truss call of any kind for 4
hours counts as ended and is left out (D-131); the line says how many, and
`truss sessions` lists them. It never says *who* changed a path — the record cannot know — so the
lines name the paths and put the path-scoped commit beside them. It is **visibility, not coordination** — nothing is locked, claimed or
queued, and the exit code never changes, so `doctor --gate` cannot start failing
because a colleague is present. Silent whenever there is nothing to say, which
is the normal case for a single session in a quiet tree.

It needs no cleanup command. Each session's record lives under
`.truss/out/presence/` (gitignored), and **reading is the cleanup**: a record
whose process is gone is removed by the next read, by whichever session reads
first. A session whose process is alive keeps its record; once it has gone 4
hours without a truss call it is no longer counted, and after a week without one
its record is removed (see `sessions`). On Windows the process ancestry is not
available, so no session count is printed rather than a wrong one; the rest of
the block still works. `TRUSS_NO_PRESENCE=1` turns the whole layer off, the way
`TRUSS_NO_GIT=1` turns off git.

`status` closes with an **Open** block whenever `state/open-decisions.md` holds
entries: each `OD-NNN` with its title, its age in days, and — when a decision
carries a `Challenged-by:` marker — which decision it contests. Silent when
nothing is undecided; at most five entries, then a count. It comes last because
it is the one thing that must not scroll away: a question waiting on the human,
seen at session start.

```bash
truss status
```

---

## `doctor`

Check workspace health. Runs every check family (see
[concepts.md §6](concepts.md#6-checks-the-doctor)) and prints findings grouped by
severity. **Read-only** — it never edits your files.

```bash
truss doctor              # human-readable report
truss doctor --gate       # also run phase-exit (PH-04) checks
truss doctor --json       # print the report as JSON on stdout, and write
                          #   .truss/out/doctor.json (for tooling)
truss doctor --html       # write .truss/out/doctor.html (static report)
truss doctor --fix-prompt # print a copyable remediation prompt for an agent
```

`--json` writes to **stdout** as well as to the file, so `truss doctor --json |
jq '.findings'` works. Besides the findings, the report carries `bootContext`:
the size of every boot file (`words`, `tokens`, `chars`), the totals, and the warn
limits used by `CX-01`. Router reports include `warnSource: "router"`,
`errorTokens`, `routerTokens` and `currentTokens`. Skill metadata rows carry
`kind: "skill-metadata"`. Legacy reports keep their `default` or `profile` warn source. Tokens are rounded per
file, so they need not add up to `tokens`; `chars` is the string length. The
field is missing from the report of a folder that is not a workspace yet, and
`null` if the measurement itself failed. The note naming the written path goes to stderr, which
keeps the pipe clean. `--fix-prompt` also writes to stdout, so combining the two
puts two formats in one stream — pick one per run if you are piping.

**Exit codes** (useful in CI): `0` clean · `1` warnings only · `2` at least one
error.

The human-readable report ends with the same **Parallel** block `status` prints
(D-101), reduced: it counts live sessions and compares the core state files by
hash, and runs **no git at all** — `doctor` stays purely file-based, git lives in
`status` alone. It reports and never changes the exit code. `--json`, `--html`
and `--fix-prompt` return before it, so machine-readable output is never touched
by it.

**Silenced findings.** An info finding you have deliberately answered can be
switched off for one file by writing the reason into that file:
`<!-- truss: st-05 ok — reference table; splitting it would break the format -->`.
The report then ends with a line counting what it silenced, so the decision stays
visible — and a note for every marker that silenced nothing, whether because
several findings of that check are open on the file or because none is. Info
only, and the reason is required — the full rule is in your workspace's
`docs/conventions.md`.

Every warning and error prints its fix on the line below (`→ …`); an info stays
one line. The header timestamp is local time, like `status`.

---

## `render`

Regenerate what the workspace derives from its own files: the phase block inside
`AGENTS.md` (from `state/phases.md`) and the decision index
`state/decisions-index.md` (from `state/decisions/`, or from `state/decisions.md` in a workspace that has not split). Run it after any edit to
the phase definitions, the `current:` pointer, or a decision entry. This is the
only sanctioned writer of both; editing the phase block by hand is a `BL` error,
and a hand-edit of the index is reported by `ST-10` and overwritten on the next
run.

```bash
truss render
```

The index is on demand. Each generated line carries a title and status. Commit
the generated file when it changes. `ST-10` reports a missing or stale index.

### `decisions find`

Use `truss decisions find "<query>" [--limit <count>]` to search decision titles
and bodies, including rationale and consequences. Search terms can appear on
different lines. The ranking favors titles, decision statements, and exact
references such as paths, flags, and IDs. A query containing only a decision ID
selects that entry directly.

The command reads the current Markdown files in split or legacy single-file
form and decision files in `archive/decisions/D-NNN.md`. A valid linked archive
body and its active entry form one result and show both paths. Output shows
the match count, source paths, and a short matching excerpt when useful.
It follows recorded replacements and shows their scope when present. The limit
is 10 primary matches by default and at most 25, with up to three replacement
references per match. Look up a listed ID to continue a longer chain. Open the
original decisions to verify their scope before relying on them.

### `decisions preflight` and `decisions certify`

A step names the decisions that bind it at the place where the step is
described, with one marker line in any workspace Markdown file outside
`.truss/`, `archive/` and `state/decisions/`:

```
<!-- truss: step buy-hardware binds D-002 D-014 paths hardware/ -->
```

`paths` is optional. A prefix ending in `/` covers everything below it.

`truss decisions preflight --action <step-id> [--path <p>]... [--decision] [--json]`
lists the binding sources for that step: the bound decisions, their successors,
and older decisions they only partly replace. Up to three word-search matches
follow as candidates; they never replace a source. The result has one mode:

- `advisory`: the sources are known, covered by a current review and within
  five sources and 2,500 estimated tokens.
- `full_review_required`: the step is unknown, a path lies outside the step, a
  source is challenged, the coverage is missing or stale, or the budget is
  exceeded.
- `blocked`: a bound decision or its archived body is missing, or two markers
  use the same step id.

`--json` prints `mode`, `action`, `targets`, `sources`, `candidates`,
`reasons`, `estimatedTokens` and `coverage`. The exit code is `0` for every
mode. `--decision` adds a reminder that decision proposals still require
reading all active decision bodies. The command is advisory and changes no
reading rule.

`truss decisions certify <step-id>` records that someone reviewed all active
decisions against this step. It writes the date and a fingerprint of all
decision texts and the marker into the marker line. Any change to a decision,
a new decision or a changed marker makes the coverage stale until the step is
reviewed and certified again. `doctor` reports uncertified or stale coverage as
informational `SY-14`; independently review the full active decision set and
the step's bound decisions and successors before certifying.

Without `state/phases.md` the command is not an error: the workspace has no phase
model, so `render` writes the one-line no-phases notice into the block and exits
`0`. Run it after deleting the file — until you do, `BL-02` reports the block that
still promises gates the workspace no longer has. A `state/phases.md` that exists
but cannot be read is a different case and stays fatal (exit `2`, block untouched):
absent is not the same as broken.

---

## `split-decisions`

Move a single-file `state/decisions.md` into one file per entry under
`state/decisions/D-NNN.md` (D-087). The single-file layout remains supported.
After the optional split, a lookup can open one decision at a time. The
command adjusts `Archive:` links for the new location.

```bash
truss split-decisions --dry-run   # what it would write, nothing touched
truss split-decisions
```

It is a split, not a rewrite: every body is copied through unchanged, and the
run proves it by rebuilding the entry list before and after and refusing to keep
a result whose entries differ. It refuses outright when the workspace is already
split, when an id appears twice (one body would overwrite another), or when a
heading carries a malformed id such as `## D-99` (the parser would swallow it
into the entry above). A failure partway rolls back to the workspace it started
with.

Two things it deliberately does **not** do. It never deletes the preamble — the
text above the first entry, including pointers to already-archived ranges — so
`state/decisions.md` is left holding it; route that content and remove the file
by hand. And content *below* the last entry cannot be told apart from that
entry's own trailing note, so it travels with it; when the run sees a horizontal
rule in that body it says which file to check. Afterwards, run `truss render` and
`truss map`.

`upgrade` will never do this for you: it does not write `state/`, because a
template diff must not be able to rewrite recorded decisions (AGENTS.md §5).

---

## `phase`

Show the phases, or set the current one. With no argument it lists every defined
phase and marks where you are. With an `<id>` it validates the id against
`state/phases.md`, updates the `current:` pointer, and re-renders the `AGENTS.md`
phase block — the supported alternative to hand-editing `current:` and remembering
to `render`. Before changing `current:`, the command runs the active phase's exit
gate.

```bash
truss phase            # list phases, show the current one
truss phase operate                    # switch only when the exit gate is clear
truss phase operate --override-gate    # explicit human confirmation/override
```

In a workspace without `state/phases.md` the command reports that there is no
phase model, sets the block to the no-phases notice, and exits `0`.

Phase changes stay **human-only** by protocol (AGENTS.md §4). The CLI cannot
authenticate the caller, but it refuses unmet machine or human gate results
unless `--override-gate` is present. That flag records explicit intent; it is not
proof that a human invoked the command.

---

## `set` / `unset`

Change one agent preference, or remove it. The value is validated against the
catalogue before the preferences block in `AGENTS.md` is rewritten.

```bash
truss set verify-inputs on
truss set clarify ask
truss unset clarify          # back to the host agent's own behavior
```

### Preference keys

Every key also takes `truss unset <key>`: the line disappears from `AGENTS.md`
and nothing about that key is recorded.

| Key | Values |
|---|---|
| `subagents` | never · ask · research · full |
| `verify-inputs` | on |
| `clarify` | ask · infer |
| `scope` | minimal · thorough |
| `auto-commit` | never · suggest · on |
| `gate-advocate` | on · agentic |
| `branch-guard` | strict |
| `git-flow` | team — the team workspace's flow ([team.md](team.md)); `truss team enable` sets it |

**No key has a default.** "No preference" is not a value — it is the absence of
a row, and that is the state every key starts in. A fresh workspace therefore
ships an *empty* preferences block that costs no boot context, and the block
only ever contains the human's explicit deviations from the host agent's native
behavior. `truss set` writes exactly one directive line; `truss unset` removes
it again.

`never` is the opposite of absence: `subagents never` and `auto-commit never`
write an active prohibition ("do not delegate", "do not touch git"). Only these
two keys have one, because they are the only two where a host agent's default is
plausibly *more* than a project wants. The other keys have nothing to forbid —
no project asks to take handed figures at face value — so their absence is the
whole story.

`subagents ask` sits between the two: the agent spawns nothing on its own, but
when a subagent would clearly pay off (parallel independent work, a
fresh-context review before an expensive run, research that would flood its
context) it proposes one in a line and waits for a yes. `gate-advocate` is the
one subagent that needs no approval: when you set it, it runs at phase exit
under `subagents never` and `subagents ask` alike.

`scope balanced` is gone: "match scope to the problem" is what a host agent does
without any directive, so it was absence under a name. Like `off`, it stays
accepted as input (`truss set scope balanced` unsets the key and says so), is
never reported by `doctor`, and is dropped from the block at the next write.

Upgrading from an older instance: `off` used to mean "no preference", written as
a value. It stays accepted — `truss set <key> off` does the right thing and names
its successor, `doctor` never reports an existing `key=off` line — but it is no
longer written, listed or documented, and the next write of any key drops it
from the block. `set` and `unset` name each line they drop. Keys retired in
D-029 (`orchestration`, `research-agent`, `review-agent`, `criticality`,
`input-trust`, `source-citation`, `post-task-check`, `phase-lock`) and
`response-style`, retired before the beta freeze, are reported by `BL-03` as a
warning naming their replacement, never as an error.

---

## `ack`

The short router uses hard caps of **2,500** estimated tokens in total,
**1,500** for `AGENTS.md` and **500** for `state/current.md`. The total includes
§1, current phase reads, the largest team-member focus file, personal notes for
the current clone, local Claude instructions and visible local Truss skill
metadata. It counts local imports once. Global tools, plugins and host memory
are outside this workspace estimate. A budget overrun is a `CX-01` error and
cannot be acknowledged away.

Legacy workspaces can record that the mandatory boot context was read through
and judged lean at its current size.

```bash
truss ack context                       # record the current measurement as the reviewed baseline
truss ack context --note "24 decisions, all live"
truss ack context --clear               # drop the baseline
```

`CX-01` judges the boot context against absolute bands (18k warn, or a lower
`boot-budget` below / 30k error).
An absolute band cannot tell a bloated workspace from a legitimately big one, so
without this command a lean project that grows past 18k carries a permanent,
unclearable warning — and an unclearable finding trains you to stop reading
`doctor`. The ack turns the question into *growth since the last review*.

While the measurement stays within **15 %** of the reviewed baseline, `CX-01` is
**downgraded to info** — never hidden: the current number, the baseline, the ack
date and the re-fire ceiling all stay in the report, and `doctor --gate` is no
longer blocked by a question that was already answered. Past the ceiling it warns
again at full severity. **The error band (30k) is never downgraded** — an ack
cannot silence an error, and `truss ack context` refuses to record one.

The record lives in `.truss/out/context-ack.json`, gitignored like `doctor.json`:
it is a local reading judgement, not a project fact, so it costs zero boot tokens
and a fresh clone correctly starts unreviewed.

**A lower band for a legacy workspace.** A project whose sessions or subagents run on
small local models can set its own warn band in `state/profile.md`:

```
boot-budget: 8000
```

The value is in tokens (words × 1.5, like `CX-01`), written as plain digits or in
thousands groups (`8000`, `8_000`, `8.000`), and can only **lower** the band: from
1000 up to below 18000. A higher budget is not accepted, because raising is what
the reviewed `ack` is for, and the error band (30k) never moves. A key line that
cannot be used, or a second one, is ignored and reported as `CX-03` (info); a
line inside an HTML comment is documentation and is not read. `CX-01`,
`truss ack context` and `doctor --json` all judge against the same band.

The budget is a warn band like the default one: `truss ack context` can still
record a reviewed size above it, and the finding is then downgraded within the
same 15 % headroom. `SY-09` keeps its own fixed 18k line, because it asks a
different question: whether a session that reads every decision still has room.

The trim itself is the `cleanup` ritual (`.truss/docs/rituals/cleanup.md`), a
guide an agent can follow on its own: relocate instead of delete, a loss check
against the start commit, and a report that names what moved where.

---

## `map`

Regenerate `state/map.md`, the auto-generated overview of the domain files under
`context/`. Read-only for your content; it only rewrites the map file.

Each row carries a `~Tokens` column: the estimated read cost of that file
(words × 1.5, the same method as the boot-budget check, coarsely rounded).
Agents weigh this cost before loading a file — the map shows what exists *and*
what it costs to know. Estimates refresh on each `truss map` run; token drift
alone never marks the map as outdated (doctor's ST-07 compares maps with the
tokens column stripped, so ordinary editing does not create noise).

```bash
truss map
```

---

## `help`

List all commands with a one-line summary.

```bash
truss help
```
