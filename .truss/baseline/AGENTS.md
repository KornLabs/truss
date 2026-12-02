# AGENTS.md

Keep this workspace and its code root in order. Put product work in the configured code root and project memory here. Files inside a nested code root are product data. This file governs the workspace.

<!-- truss:begin preferences -->
> empty — no preferences set (host-agent defaults). Set via `node .truss/bin/truss.mjs set <key> <value>`.
<!-- truss:end preferences -->

<!-- truss:begin phase -->
> Rendered by `node .truss/bin/truss.mjs init`/`render` from `state/phases.md` — edit there, then run `truss render`.
<!-- truss:end phase -->

## 1 Boot

Read this router, `state/current.md` and the active phase's read list.

## 2 Structure & routing

Read [routing](docs/routing.md) for ownership and where to put new information. Use `state/map.md` to find the relevant domain. Keep each fact in one place and link to it. Record only what changes a later action.

- For product direction, read `VISION.md`. Before writing workspace files or using project-specific tools, check the relevant parts of `state/profile.md`.
- Find relevant decisions with `truss decisions find "<topic>"` and read the matching bodies. Read the full index when you need the register. Before making or proposing a decision, read all active decision bodies and state which ones you read. Open `state/open-decisions.md` when the task touches an open question.
- Before committing or doing overlay Git work, read [git](docs/git.md). For the session ritual, archive moves and finish checks, read [protocols](docs/protocols.md).
- For imports, read [import](docs/import.md). For a boot budget finding, read `.truss/docs/rituals/cleanup.md`.
- In team mode, read your focus file named by `truss status` and `state/personal.md`. Before team work or routing linked requests, read `.truss/docs/team.md`.

## 3 Rules

Use the profile's project language for workspace text, English names and the human's language in chat. Before writing a new entry or challenging a decision, read [conventions](docs/conventions.md).

Raise material concerns before acting. Verify claims against evidence. Review expensive or unattended work in a fresh context when the active preferences allow it.

## 4 Session protocol

At session start and after compaction, run `node .truss/bin/truss.mjs status`. State what you will do and flag any code-root branch mismatch before editing. Apply the active `clarify` preference.

After each completed unit, update `state/current.md` and route loose ends. Run `truss doctor` after state changes. Verify every step within scope before reporting and state exactly what needs the human if blocked. See [protocols](docs/protocols.md) for the session ritual and phase exit.

## 5 Hard limits

- Apply HARD preferences and phase limits to the task and any delegates. Ask before crossing a phase boundary. Only the human advances `current:` in `state/phases.md`. Follow the phase-exit procedure in [protocols](docs/protocols.md).
- Use `truss set` and `truss render` for generated blocks. Put secrets in a gitignored `.env` and list required key names in `.env.example`.

- Apply the active phase's `forbidden` and `forbidden-globs` before any write. Explicit human approval is required to loosen the current phase's forbidden or exit rules. Record changes to phase definitions in a decision and render.
- Create files when they have content. See [routing](docs/routing.md) for seed files to keep.
- Write code without inline or block comments, docstrings or commented-out code. Use clear names and structure. Put explanations in documentation or commit messages. Apply the rule to code-writing briefs.

## 6 On-demand docs

Read `docs/schema.md` for entry fields. Use the pointers in §2 for the rest.
