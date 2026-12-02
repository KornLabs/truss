#!/usr/bin/env node
// .truss/bin/truss.mjs — Truss CLI dispatcher
// Node >= 20, ESM, zero external dependencies.
// Usage: node .truss/bin/truss.mjs <command> [flags]

// ── Node version guard (must use CJS-safe syntax to run on older Nodes) ──────
const _maj = parseInt(process.versions.node.split('.')[0], 10)
if (_maj < 20) {
  process.stderr.write(
    `Truss requires Node >= 20 (found: v${process.versions.node}).\n` +
    `Please update Node.js: https://nodejs.org/\n`
  )
  process.exit(1)
}

// ── exitFlushed: process.exit() does not flush stdout ────────────────────────
// On a TTY stdout is synchronous, so exiting straight after printing is safe.
// On a POSIX **pipe** it is not: writes are queued and handed to the OS by
// libuv, and process.exit() drops whatever is still queued. Output longer than
// what the pipe accepted is cut mid-byte, with no error anywhere and a zero exit
// code — the reader gets a truncated document and no way to know.
//
// Measured, not deduced. `doctor --json` on a workspace with a 182 KB report,
// read by a consumer that had not started reading yet: 181526 bytes were still
// queued when exit was called, and 50454 of them never arrived. In CI it hit the
// small end of the same effect — a 9562-byte report cut at 8157 ("Unterminated
// string in JSON at position 8157", macOS/Node 20, run 33825489580). Linux has a
// larger pipe and hid it; the bug was never macOS's.
//
// The trade-off, stated plainly: against a consumer that never reads, this
// blocks where the old code exited. That is what every well-behaved Unix tool
// does on a full pipe, and it is the safe direction — silently losing 50 KB is
// not. A timeout here would only make the truncation rarer, never correct.
// Against a normal consumer nothing changes: same bytes, same exit code,
// verified byte-for-byte against the on-disk report.
//
// So every command that ends by calling exit goes through here — that is the
// class, and `tests/stdout-flush.test.mjs` keeps it that way. The Node version
// guard above is the one exception: it must stay CJS-safe, runs before anything
// else, and writes ~100 bytes to stderr.
async function exitFlushed(code) {
  for (const s of [process.stdout, process.stderr]) {
    if (s.writableLength > 0) await new Promise((done) => s.write('', done))
  }
  process.exit(code)
}

//
// M2: doctor (ST/BL/RF checks) + --fix-prompt + --json + exit codes
// M3: render, set, --gate, PH checks
// M4: init (workspace scaffolding)
// M5: SY/CX checks, doctor --html

import path from 'node:path'
import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { loadWorkspace, resolveRoot } from '../lib/workspace.mjs'
import { renderPhaseBlock, renderNoPhasesBlock, renderPrefsBlock, parsePrefsRows, formatTimestamp } from '../lib/render.mjs'
import { writeBlock } from '../lib/writer.mjs'
import { writePrefRows } from '../lib/prefs-writer.mjs'
import { PREFS_CATALOG, CATALOG_KEYS, isUnsetValue, RETIRED_KEYS } from '../lib/prefs.mjs'
import { loadBehaviorText } from '../lib/defaults.mjs'
import { runInit } from '../lib/commands/init.mjs'
import { runUpgrade } from '../lib/commands/upgrade.mjs'
import { runMap } from '../lib/commands/map.mjs'
import { runStatus } from '../lib/commands/status.mjs'
import { runPhase } from '../lib/commands/phase.mjs'
import { runSkills } from '../lib/commands/skills.mjs'
import { COMMAND_META, COMMAND_BY_NAME, inspectArgs } from '../lib/command-meta.mjs'
import { SEV_LABEL, FAMILY_NAMES, col } from '../lib/severity.mjs'
import { runAllChecks } from '../lib/run-checks.mjs'

const root = resolveRoot(import.meta.url)
const agentsMdPath = path.join(root, 'AGENTS.md')

const [,, command, ...args] = process.argv

// ── Helpers ───────────────────────────────────────────────────────────────────
function getVersion() {
  try { return readFileSync(path.join(root, '.truss', 'VERSION'), 'utf8').trim() }
  catch { return '?' }
}

// ── HTML report ─────────────────────────────────────────────────────────────
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/**
 * Render the doctor report as a self-contained dark-theme HTML page (GE-14:
 * zero dependencies, no CDN, no build). Lists every finding plus the full check
 * catalog (all families ST/BL/RF/SY/PH/CX) with a fired-count per check.
 */
function renderHtmlReport({ root, version, timestamp, gate, summary, registry, findings }) {
  const ts = timestamp.replace('T', ' ').slice(0, 16) + ' UTC'
  const projectName = root.split('/').filter(Boolean).pop() || root
  const status =
    summary.errors   > 0 ? { cls: 'err',  text: `${summary.errors} error${summary.errors   !== 1 ? 's' : ''} — fix before proceeding` } :
    summary.warnings > 0 ? { cls: 'warn', text: `${summary.warnings} warning${summary.warnings !== 1 ? 's' : ''}` } :
                           { cls: 'ok',   text: 'All checks passed' }

  const findingRows = findings.length === 0
    ? `<tr><td colspan="4" class="muted center">No findings — workspace is clean.</td></tr>`
    : findings.map(f => {
        const loc = f.line ? `${f.file}:${f.line}` : (f.file || '')
        const occ = f.occurrences > 1 ? ` <span class="muted">(×${f.occurrences})</span>` : ''
        return `      <tr>
        <td><span class="sev sev-${f.severity}">${SEV_LABEL[f.severity] || f.severity}</span></td>
        <td class="mono">${escapeHtml(f.id)}</td>
        <td class="mono">${escapeHtml(loc)}</td>
        <td>${escapeHtml(f.message)}${occ}${f.fix ? `<div class="fix">${escapeHtml(f.fix)}</div>` : ''}</td>
      </tr>`
      }).join('\n')

  const firedById = new Map()
  const firedSevById = new Map()   // highest actual severity a check fired (PH-04/CX-01 can escalate past their nominal severity)
  const SEV_RANK = { I: 0, W: 1, E: 2 }
  for (const f of findings) {
    firedById.set(f.id, (firedById.get(f.id) || 0) + (f.occurrences || 1))
    const prev = firedSevById.get(f.id)
    if (prev === undefined || SEV_RANK[f.severity] > SEV_RANK[prev]) firedSevById.set(f.id, f.severity)
  }

  const families = new Map()
  for (const c of registry) {
    const fam = c.id.split('-')[0]
    if (!families.has(fam)) families.set(fam, [])
    families.get(fam).push(c)
  }
  const catalogRows = [...families.entries()].map(([fam, checks]) => {
    const head = `      <tr class="fam"><td colspan="4">${fam} — ${FAMILY_NAMES[fam] || fam}</td></tr>`
    const rows = checks.map(c => {
      const fired = firedById.get(c.id) || 0
      const firedSev = firedSevById.get(c.id) || c.severity
      const badge = fired > 0 ? `<span class="sev sev-${firedSev}">${fired}</span>` : `<span class="muted">—</span>`
      return `      <tr>
        <td class="mono">${escapeHtml(c.id)}</td>
        <td class="mono muted">${escapeHtml(c.severity)}</td>
        <td>${escapeHtml(c.title)}</td>
        <td class="center">${badge}</td>
      </tr>`
    }).join('\n')
    return `${head}\n${rows}`
  }).join('\n')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>truss doctor — ${escapeHtml(projectName)}</title>
<style>
  :root { --bg:#0f1117; --surface:#1a1d27; --border:#2a2d3a; --text:#e2e4ed;
    --muted:#6b7080; --accent:#6c8fff; --error:#ff6b6b; --warning:#ffa94d; --ok:#69db7c; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
    font:14px/1.55 ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; }
  .wrap { max-width:960px; margin:0 auto; padding:32px 20px 64px; }
  h1 { font-size:18px; margin:0 0 2px; font-weight:600; }
  h2 { font-size:13px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:32px 0 10px; }
  .sub { color:var(--muted); font-size:13px; }
  .banner { margin:20px 0 6px; padding:12px 16px; border-radius:8px; border:1px solid var(--border);
    background:var(--surface); font-weight:600; }
  .banner.ok { color:var(--ok); border-color:#2c4a36; }
  .banner.warn { color:var(--warning); border-color:#4a3c24; }
  .banner.err { color:var(--error); border-color:#4a2c2c; }
  .counts { display:flex; gap:10px; margin:14px 0 4px; flex-wrap:wrap; }
  .chip { background:var(--surface); border:1px solid var(--border); border-radius:6px; padding:6px 12px; font-size:13px; }
  table { width:100%; border-collapse:collapse; background:var(--surface); border:1px solid var(--border);
    border-radius:8px; overflow:hidden; }
  th, td { text-align:left; padding:9px 12px; border-bottom:1px solid var(--border); vertical-align:top; }
  th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.05em; }
  tr:last-child td { border-bottom:none; }
  .center { text-align:center; }
  .muted { color:var(--muted); }
  .fix { color:var(--muted); font-size:12.5px; margin-top:4px; }
  .sev { display:inline-block; min-width:58px; text-align:center; padding:2px 8px; border-radius:5px; font-size:12px; font-weight:700; }
  .sev-E { background:rgba(255,107,107,.16); color:var(--error); }
  .sev-W { background:rgba(255,169,77,.16); color:var(--warning); }
  .sev-I { background:rgba(108,143,255,.16); color:var(--accent); }
  tr.fam td { background:#13161f; font-weight:700; }
  footer { color:var(--muted); font-size:12px; margin-top:36px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>truss doctor${gate ? ' --gate' : ''}</h1>
  <div class="sub">${escapeHtml(projectName)} · truss ${escapeHtml(version)} · ${escapeHtml(ts)}${
    summary.suppressed > 0
      ? ` · ${summary.suppressed} info finding${summary.suppressed !== 1 ? 's' : ''} silenced by a marker in the file it is about`
      : ''
  }${
    summary.unapplied > 0
      ? ` · ${summary.unapplied} marker${summary.unapplied !== 1 ? 's' : ''} silenced nothing (several findings of that check are open on the file)`
      : ''
  }</div>

  <div class="banner ${status.cls}">${status.text}</div>

  <div class="counts">
    <span class="chip"><b style="color:var(--error)">${summary.errors}</b> errors</span>
    <span class="chip"><b style="color:var(--warning)">${summary.warnings}</b> warnings</span>
    <span class="chip"><b style="color:var(--accent)">${summary.infos}</b> info</span>
    <span class="chip"><b>${summary.total}</b> total</span>
  </div>

  <h2>Findings</h2>
  <table>
    <thead><tr><th>Severity</th><th>Check</th><th>Location</th><th>Message &amp; fix</th></tr></thead>
    <tbody>
${findingRows}
    </tbody>
  </table>

  <h2>Check catalog</h2>
  <table>
    <thead><tr><th>ID</th><th>Sev</th><th>What it checks</th><th>Fired</th></tr></thead>
    <tbody>
${catalogRows}
    </tbody>
  </table>

  <footer>Generated by <span class="mono">truss doctor --html</span> — static snapshot, no auto-refresh. Re-run to update.</footer>
</div>
</body>
</html>
`
}

// ── Help ──────────────────────────────────────────────────────────────────────
function showHelp() {
  // Commands list is generated from the single command-meta source (COMMAND_META),
  // so help can never drift from what the dispatcher actually handles.
  const commandLines = COMMAND_META
    .map(c => `  ${c.display.padEnd(17)} ${c.summary}`)
    .join('\n')
  console.log(`truss ${getVersion()} — workspace health and state management
Workspace: ${root}

Commands:
${commandLines}

Init flags:
  --name <name>     project name (skips the interactive prompt)
  --lang <lang>     language of the text in workspace files (e.g. English)
  --overlay         existing-project mode: ingest→operate phases, .gitignore repo/
  --code-root <dir> select one existing in-workspace code root (overlay only)
  --skills <groups> core groups (default), none, all, or comma-separated groups
  --no-global-check install skills even when ~/.claude/skills already has them
  --no-phases       scaffold without state/phases.md (no gates, no exit criteria)
  --team [--as @me] team mode: state/team.md, auto-commit=on, git-flow=team (needs the findings channel)

Doctor flags:
  --gate        also run PH-04 phase-exit checks
  --html        write report as HTML to .truss/out/doctor.html
  --json        print the report as JSON on stdout (and write it to
                .truss/out/doctor.json)
  --fix-prompt  output a copyable remediation prompt for all findings

Exit codes: 0 = clean · 1 = warnings only · 2 = errors present
`)
}

// Per-command help. Derived from the same COMMAND_META entry the argument gate
// validates against, so the two can never disagree about what a command accepts.
function showCommandHelp(meta) {
  const flags = Object.entries(meta.flags)
  const lines = flags.length
    ? flags.map(([name, spec]) => `  ${spec.value ? `${name} <value>` : name}`).join('\n')
    : '  (none)'
  console.log(`truss ${meta.display}
  ${meta.summary}

Flags:
${lines}

Run 'node .truss/bin/truss.mjs help' for the full command list.
`)
}

// ── doctor ────────────────────────────────────────────────────────────────────
async function runDoctor(flags) {
  const wantJson      = flags.includes('--json')
  const wantFixPrompt = flags.includes('--fix-prompt')
  const wantHtml      = flags.includes('--html')
  const gate          = flags.includes('--gate')

  let ctx
  try {
    ctx = await loadWorkspace(root)
  } catch (err) {
    console.error(`truss doctor: failed to load workspace — ${err.message}`)
    await exitFlushed(2)
  }

  ctx.gate = gate  // PH-04 reads this

  // ── Init guard ──────────────────────────────────────────────────────────
  // If AGENTS.md doesn't exist the workspace is uninitialised.  Instead of
  // running all checks (which would produce ~10 confusing errors) we emit a
  // single, friendly message and exit 0.
  if (ctx.agentsMissing) {
    const msg = 'This folder is not a Truss workspace yet. Start with:\n\n'
      + '  node .truss/bin/truss.mjs init\n\n'
      + '  For an existing project, use:  node .truss/bin/truss.mjs init --overlay'

    if (wantJson) {
      const report = { initialized: false, message: msg, timestamp: new Date().toISOString(), root, version: getVersion() }
      const outDir  = path.join(root, '.truss', 'out')
      const outFile = path.join(outDir, 'doctor.json')
      const json = JSON.stringify(report, null, 2)
      // stdout as well as the file: `doctor --json | jq …` is the obvious use of
      // a flag documented "for tooling", and writing only to a gitignored path
      // made that pipe return nothing. The file stays — the dashboard and
      // anything else reading .truss/out/doctor.json keep working.
      console.log(json)
      await fs.mkdir(outDir, { recursive: true })
      await fs.writeFile(outFile, json, 'utf8')
      console.error('Report written to .truss/out/doctor.json')
      await exitFlushed(0)
    }
    if (wantHtml) {
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>truss doctor</title>
<style>body{font-family:system-ui,sans-serif;max-width:600px;margin:60px auto;color:#333}
.box{border:2px solid #6c8;border-radius:8px;padding:24px 28px;background:#f6fff6}
code{background:#eee;padding:2px 6px;border-radius:4px;font-size:14px}</style></head>
<body><div class="box"><h2>Workspace not initialised</h2>
<p>${msg.replace(/\n/g, '<br>')}</p></div></body></html>`
      const outDir  = path.join(root, '.truss', 'out')
      const outFile = path.join(outDir, 'doctor.html')
      await fs.mkdir(outDir, { recursive: true })
      await fs.writeFile(outFile, html, 'utf8')
      console.error('Report written to .truss/out/doctor.html')
      await exitFlushed(0)
    }
    if (wantFixPrompt) {
      console.log('This folder is not a Truss workspace yet. Run `truss init` to get started.')
      await exitFlushed(0)
    }
    // Human-readable default
    console.log(`\n${msg}\n`)
    await exitFlushed(0)
  }

  // Loading, running, sorting and deduping live in lib/run-checks.mjs so that
  // `truss status` can compute health from exactly the same run — it used to
  // read a cached, undated .truss/out/doctor.json instead, which on a fresh
  // clone reported "unknown" forever and otherwise could contradict a doctor
  // run from a minute earlier without saying so.
  const { registry, findings, occurrenceTotal, suppressed, unapplied, unused, errors, warnings, infos, exitCode } =
    await runAllChecks(ctx)

  // ── JSON output ─────────────────────────────────────────────────────────
  if (wantJson) {
    // What the boot context is made of, per file (D-136): tooling that tracks the
    // budget across workspaces reads it here instead of recounting with its own
    // rules. Same measurement and same warn band as CX-01 and `truss ack context`.
    // An extra, never a reason to lose the report: on any failure it is null.
    let bootContext = null
    try {
      const budget = await import('../lib/context-budget.mjs')
      const measured = await budget.measureBootContext(ctx, async (rel) => {
        try { return await fs.readFile(path.join(root, rel), 'utf8') } catch { return null }
      })
      const band = budget.warnTokensFor(ctx)
      bootContext = {
        files: measured.counted.map(c => ({ file: c.file, words: c.words, tokens: budget.toTokens(c.words), chars: c.chars, ...(c.kind ? { kind: c.kind } : {}) })),
        words: measured.words,
        tokens: measured.tokens,     // from the word total; per-file tokens are rounded each
        chars: measured.counted.reduce((s, c) => s + c.chars, 0),
        warnTokens: band.warn,
        warnSource: band.source,     // 'default' or 'profile' (boot-budget in state/profile.md)
        errorTokens: measured.boot.router ? budget.HARD_BOOT_TOKENS : budget.ERROR_TOKENS,
        ...(measured.boot.router ? { routerTokens: budget.MAX_ROUTER_TOKENS, currentTokens: budget.MAX_CURRENT_TOKENS } : {}),
        list: measured.boot.ok ? 'section-1' : 'fallback',
      }
    } catch { bootContext = null }
    const report = {
      initialized: true,       // reached only past the agentsMissing guard → workspace exists.
                               // Stamped so a fresh doctor run self-heals a stale uninit report.
      timestamp: new Date().toISOString(),
      root,
      version: getVersion(),
      gate,
      summary: { errors: errors.length, warnings: warnings.length, infos: infos.length, total: findings.length, occurrences: occurrenceTotal, suppressed: suppressed.length, unapplied: unapplied.length },
      bootContext,
      // A marker that silenced nothing is exactly what a tooling consumer needs to
      // see: it looks like a decision in the file and has no effect.
      unappliedMarkers: unapplied,
      unusedMarkers: unused,
      scan: ctx.ignore,        // { sources: [...], excluded: n } — what the ignore layer dropped
      checks: registry,        // full catalog of all checks (A2), independent of what fired
      findings,                // deduped: each carries occurrences + locations
    }
    const json = JSON.stringify(report, null, 2)
    // See the note in the uninitialised branch above: stdout is the contract a
    // `--json` flag implies, the file is the extra.
    console.log(json)
    const outDir  = path.join(root, '.truss', 'out')
    const outFile = path.join(outDir, 'doctor.json')
    await fs.mkdir(outDir, { recursive: true })
    await fs.writeFile(outFile, json, 'utf8')
    console.error('Report written to .truss/out/doctor.json')
  }

  // ── HTML output ────────────────────────────────────────────────────────────
  if (wantHtml) {
    const html = renderHtmlReport({
      root, version: getVersion(), timestamp: new Date().toISOString(), gate,
      summary: { errors: errors.length, warnings: warnings.length, infos: infos.length, total: findings.length, suppressed: suppressed.length, unapplied: unapplied.length },
      registry, findings,
    })
    const outDir  = path.join(root, '.truss', 'out')
    const outFile = path.join(outDir, 'doctor.html')
    await fs.mkdir(outDir, { recursive: true })
    await fs.writeFile(outFile, html, 'utf8')
    console.error('Report written to .truss/out/doctor.html')
  }

  // ── Fix-prompt output ────────────────────────────────────────────────────
  if (wantFixPrompt) {
    if (findings.length === 0) {
      console.log('No findings — nothing to fix.')
    } else {
      const lines = [
        'Fix the following truss findings exactly as described below.',
        'Do not change anything else.',
        'After fixing, run:  node .truss/bin/truss.mjs doctor',
        '',
      ]
      for (const f of findings) {
        const loc = f.line ? `${f.file}:${f.line}` : (f.file || '')
        const occ = f.occurrences > 1 ? `  (×${f.occurrences})` : ''
        lines.push(`${f.severity}  ${f.id}  ${loc}${occ}`)
        lines.push(`  Problem: ${f.message}`)
        lines.push(`  Fix:     ${f.fix}`)
        lines.push('')
      }
      console.log(lines.join('\n'))
    }
    await exitFlushed(exitCode)
  }

  // JSON/HTML report modes are non-interactive: exit once the file(s) are written.
  if (wantJson || wantHtml) await exitFlushed(exitCode)

  // ── Human-readable output ────────────────────────────────────────────────
  // Local time, labelled — the same clock `truss status` prints, so a doctor
  // finding can be laid next to a status line or a git log without a silent
  // offset of hours between them (TF-014). The JSON/HTML reports keep ISO UTC.
  const now = formatTimestamp().replace('T', ' ')
  const gateLabel = gate ? ' --gate' : ''
  console.log(`\ntruss doctor${gateLabel} — ${now} (local)\n`)

  if (findings.length === 0) {
    console.log('  ✓  All checks passed.\n')
  } else {
    for (const f of findings) {
      const loc = f.line ? `${f.file}:${f.line}` : (f.file || '')
      const occ = f.occurrences > 1 ? `  (×${f.occurrences})` : ''
      console.log(
        `  ${col(f.severity, f.severity)}  ` +
        `${col(f.severity, f.id.padEnd(8))}  ` +
        `${loc.padEnd(38)}  ` +
        `${f.message}${occ}`
      )
      // Every check already knows the way out; until TF-018 the plain output
      // kept it for `--json`/`--html`/`--fix-prompt` only, so a warning read as
      // a question whose answer existed one flag away. Print it for what must
      // be acted on (W/E); an info line stays one line.
      if (f.fix && f.severity !== 'I') console.log(`     ${col(f.severity, '→')} ${f.fix}`)
    }
    console.log('')
  }

  // Visible scan report: exclusion is never silent (the user must be able to see
  // that .trussignore/.gitignore dropped paths, and how many).
  if (ctx.ignore?.excluded > 0) {
    const via = ctx.ignore.sources.length ? ` via ${ctx.ignore.sources.join(', ')}` : ''
    console.log(`  ${ctx.ignore.excluded} path${ctx.ignore.excluded !== 1 ? 's' : ''} excluded from scan${via}.\n`)
  }

  const parts = []
  if (errors.length)   parts.push(col('E', `${errors.length} error${errors.length !== 1 ? 's' : ''}`))
  if (warnings.length) parts.push(col('W', `${warnings.length} warning${warnings.length !== 1 ? 's' : ''}`))
  if (infos.length)    parts.push(col('I', `${infos.length} info`))
  const occNote = occurrenceTotal > findings.length ? ` across ${occurrenceTotal} occurrences` : ''
  console.log(
    parts.length
      ? `  ${findings.length} finding${findings.length !== 1 ? 's' : ''}${occNote} (${parts.join(', ')})\n`
      : '  0 findings\n'
  )
  // Silenced findings are counted on screen, never dropped in silence: a marker
  // is a decision somebody made once, and the next reader has to be able to see
  // that decisions are in force without going looking for them.
  if (suppressed.length > 0) {
    const byId = [...new Set(suppressed.map(f => f.id))].sort().join(', ')
    console.log(`  ${suppressed.length} info finding${suppressed.length !== 1 ? 's' : ''} silenced by a marker in the file it is about (${byId}).\n`)
  }
  for (const u of unapplied) {
    console.log(
      `  ${col('I', 'note')}     the ${u.id} marker in ${u.file} did not apply: ${u.matches} ${u.id} findings are open on that file, ` +
      `and one reason cannot answer them all. Resolve the others, or remove the marker.\n`
    )
  }
  // A marker with nothing to answer is either premature or left over; either way
  // its reason is not being tested against anything (TF-017).
  for (const u of unused) {
    console.log(
      `  ${col('I', 'note')}     the ${u.id} marker in ${u.file} silences nothing: no ${u.id} finding is open on that file. ` +
      `Remove it — a reason written ahead of the finding will not be true when the finding comes.\n`
    )
  }
  if (errors.length > 0) console.log('  Run with --fix-prompt for a copyable remediation prompt.\n')

  // Parallel sessions (D-101) — the second place this block fires, and the
  // reason it fires twice: AGENTS.md §4 puts `doctor` immediately before the
  // "done" report, which is the point at which a session is most likely to
  // commit and least likely to still be following a rule it read at the start.
  //
  // No git here, on purpose. `status` owns the git-shaped half (foreign
  // uncommitted paths, HEAD movement); this end only compares the core state
  // files by hash and counts live sessions, so nothing in the doctor path
  // learns to run git. Reached only in the human-readable mode — the --json,
  // --html and --fix-prompt branches all exit above, so machine output is never
  // polluted. It reports; it never changes `exitCode`, so `doctor --gate`
  // cannot start failing because a colleague is present.
  try {
    const { observe, presenceLines } = await import('../lib/presence.mjs')
    const obs = await observe(root, { head: null, dirty: [] })
    const lines = presenceLines(obs, { gitAvailable: false })
    if (lines.length > 0) {
      console.log(`  ${col('W', 'parallel')}  ${lines[0]}`)
      for (const l of lines.slice(1)) console.log(`            ${l}`)
      console.log('')
    }
  } catch { /* never let the presence layer take doctor down */ }

  await exitFlushed(exitCode)
}

// ── render ────────────────────────────────────────────────────────────────────
// ── ack ─────────────────────────────────────────────────────────────────────
// `truss ack context [--note "..."] [--clear]` — record that the boot context
// was read through and judged lean at its current size. Rationale for the whole
// mechanism (and why it is not a commit counter or a timer) lives in
// lib/context-ack.mjs. This command only measures and writes; the judgement is
// the human's, which is exactly why it is a deliberate command and not something
// doctor can do to itself.
async function runAck(args) {
  const target = args[0]
  if (target !== 'context') {
    console.error(`truss ack: unknown target '${target ?? ''}'. Usage: truss ack context [--note "…"] [--clear]`)
    await exitFlushed(1)
  }

  const { writeContextAck, clearContextAck, ACK_HEADROOM, ACK_REL_PATH } = await import('../lib/context-ack.mjs')

  if (args.includes('--clear')) {
    const result = await clearContextAck(root)
    if (result === 'removed') {
      console.log('truss ack: context baseline cleared — CX-01 reports at full severity again.')
    } else if (result === 'absent') {
      console.log('truss ack: no context baseline was recorded.')
    } else {
      // Never report a failed delete as "nothing to clear": the baseline would
      // still be silencing the warning while the human believes it is gone.
      console.error(`truss ack: could not remove ${ACK_REL_PATH} — the baseline is STILL in effect. Delete the file manually.`)
      await exitFlushed(2)
    }
    return
  }

  // The SAME function CX-01 measures with — not a second implementation of the
  // same idea. The two were separate until §1 started contributing files, at
  // which point `ack` could answer "already under the threshold" about a warning
  // CX-01 was still printing: a finding that cannot be cleared, which is the one
  // outcome this whole mechanism exists to prevent.
  const { measureBootContext, warnTokensFor, ERROR_TOKENS } = await import('../lib/context-budget.mjs')
  const ctx = await loadWorkspace(root)
  const { warn: WARN_TOKENS } = warnTokensFor(ctx)
  const { tokens, boot } = await measureBootContext(ctx, async (rel) => {
    try { return await fs.readFile(path.join(root, rel), 'utf8') } catch { return null }
  })
  if (boot.router) {
    console.error('truss ack: the router has a hard boot budget. Run truss doctor to see which entries to trim.')
    await exitFlushed(1)
  }

  if (tokens < WARN_TOKENS) {
    console.log(`truss ack: boot context ≈ ${tokens} tokens — already under the ${WARN_TOKENS} warn threshold, nothing to acknowledge.`)
    return
  }
  if (tokens >= ERROR_TOKENS) {
    console.error(`truss ack: boot context ≈ ${tokens} tokens is at or above the ${ERROR_TOKENS} error band — an ack does not silence an error. Trim it first (\`cleanup\` prompt).`)
    await exitFlushed(1)
  }

  const noteIdx = args.indexOf('--note')
  const note = noteIdx >= 0 && args.length > noteIdx + 1 ? args[noteIdx + 1] : undefined

  const entry = await writeContextAck(root, 'CX-01', { tokens, note })
  const ceiling = Math.round(tokens * (1 + ACK_HEADROOM))
  console.log(`truss ack: boot context reviewed at ≈ ${entry.tokens} tokens (${entry.date}).`)
  console.log(`  CX-01 reports as info until it grows past ≈ ${ceiling}; the error band still fires unconditionally.`)
  console.log(`  Recorded in .truss/out/context-ack.json (gitignored — local to this checkout).`)
}

// `render` has two generated targets: the AGENTS.md phase block and the decision
// index. The phase block goes first because it is the command's headline job and
// the one with the fatal paths; the index is written afterwards so a phase
// problem never leaves a half-rendered workspace behind it.
async function runRender() {
  let ctx
  try {
    ctx = await loadWorkspace(root)
  } catch (err) {
    console.error(`truss render: failed to load workspace — ${err.message}`)
    await exitFlushed(2)
  }

  await renderPhaseInto(ctx)
  await renderDecisionsIndex()
}

// state/decisions-index.md — the boot-sized index of the decision log (D-075, D-087).
// No log at all is not an error: nothing to index, nothing to say beyond a note.
async function renderDecisionsIndex() {
  const { writeIndex, INDEX_REL, SOURCE_REL, DECISIONS_DIR } = await import('../lib/decisions-index.mjs')
  let result
  try {
    result = await writeIndex(root)
  } catch (err) {
    console.error(`truss render: failed to write ${INDEX_REL} — ${err.message}`)
    await exitFlushed(2)
  }
  if (result === null) {
    console.log(`truss render: no decision log (${DECISIONS_DIR}/ or ${SOURCE_REL}) — index not written.`)
    return
  }
  const from = result.form === 'dir' ? `${DECISIONS_DIR}/` : SOURCE_REL
  console.log(`truss render: ${INDEX_REL} updated (${result.entries} decision${result.entries === 1 ? '' : 's'} from ${from}).`)
}

async function renderPhaseInto(ctx) {
  const { phases } = ctx

  // Absent is not broken (U4): no state/phases.md means the workspace runs
  // without a phase model. That is a supported configuration, so render writes
  // the canonical notice and exits clean instead of failing.
  //
  // `phases.stat` is attached by lib/workspace.mjs only when the file was
  // actually READ, so it does not by itself separate "deleted" from "there but
  // unreadable". Render WRITES, so the difference matters most here: silently
  // replacing a live phase block with the no-phases notice because of a
  // permissions glitch would strip a workspace of its gates and still exit 0.
  // Stat the path to tell the two apart; a present-but-unreadable file keeps
  // the old fatal path and the block is left untouched. A file that is readable
  // but empty or malformed never reaches here — it falls through below, and
  // PH-05 flags it.
  if (!phases.stat) {
    let phasesPresent = false
    try { await fs.stat(path.join(root, 'state', 'phases.md')); phasesPresent = true } catch {}
    if (phasesPresent) {
      console.error('truss render: state/phases.md exists but could not be read — the phase block was left unchanged.')
      console.error('  Make it a readable UTF-8 file, or remove it to run this workspace without a phase model.')
      await exitFlushed(2)
    }
    try {
      await writeBlock(agentsMdPath, 'phase', renderNoPhasesBlock())
    } catch (err) {
      console.error(`truss render: failed to write block — ${err.message}`)
      await exitFlushed(2)
    }
    // One line, no advice: a workspace without a phase model is a supported
    // configuration, and `status` says nothing about it for that reason —
    // telling the user on every run to add the file described it as a lack
    // (TF-018).
    console.log('truss render: no state/phases.md — phase block kept as the no-phases notice.')
    return
  }

  const { ordered, defs, frontmatter } = phases
  const currentId = frontmatter?.current

  if (!currentId || !defs.has(currentId)) {
    const known = [...defs.keys()].join(', ')
    console.error(`truss render: current phase '${currentId}' not found in phases.md (defined: ${known})`)
    await exitFlushed(2)
  }

  const phaseDef = defs.get(currentId)
  const position = ordered.indexOf(currentId) + 1
  const total    = ordered.length
  let lines      = renderPhaseBlock(phaseDef, currentId, position, total)
  // Unchanged body → keep the old provenance line. A fresh timestamp on every
  // render made AGENTS.md differ between clones that changed nothing, and in a
  // team every such line is a rebase conflict waiting to happen.
  const old = ctx.blocks?.get('phase')?.innerLines
  if (old?.length && /^> Rendered \d{4}-\d{2}-\d{2}T\d{2}:\d{2} /.test(old[0]) &&
      old.slice(1).join('\n') === lines.slice(1).join('\n')) {
    lines = [old[0], ...lines.slice(1)]
  }

  try {
    await writeBlock(agentsMdPath, 'phase', lines)
    console.log(`truss render: phase block updated (${currentId}, ${position}/${total})`)
  } catch (err) {
    console.error(`truss render: failed to write block — ${err.message}`)
    await exitFlushed(2)
  }
}

// ── set / unset ───────────────────────────────────────────────────────────────

// Shared tail of both commands: load the block, apply ONE row change, write it
// back in catalog order. `row === null` removes the key. One writer, so `set`
// and `unset` can never drift in how they rebuild the block (GE-13).
async function writePrefRow(keyArg, row) {
  let result
  try {
    result = await writePrefRows(root, [{ key: keyArg, row }])
  } catch (err) {
    console.error(`truss: failed to write the preferences block — ${err.message}`)
    await exitFlushed(2)
  }

  if (result.dropped.length) {
    console.log(`  removed ${result.dropped.length} directive(s) that are retired or no longer written: ${result.dropped.map(r => `${r.key}=${r.value}`).join(', ')}`)
  }
}

// Key must be known. Retired keys are accepted by `unset` only — removing one
// is exactly the migration BL-03 asks for.
async function requireKnownKey(keyArg, { allowRetired = false } = {}) {
  if (CATALOG_KEYS.has(keyArg)) return
  if (allowRetired && RETIRED_KEYS.has(keyArg)) return
  console.error(`truss: unknown key '${keyArg}'`)
  console.error(`Known keys: ${PREFS_CATALOG.map(e => e.key).join(', ')}`)
  await exitFlushed(1)
}

async function runSet(keyArg, valueArg) {
  if (!keyArg || !valueArg) {
    console.error('Usage: truss set <key> <value>   (remove one: truss unset <key>)')
    console.error(`Known keys: ${PREFS_CATALOG.map(e => e.key).join(', ')}`)
    await exitFlushed(1)
  }

  await requireKnownKey(keyArg)

  // Legacy sentinel: `set <key> off` used to mean "no preference" (D-028). It
  // still works and does the right thing, but it names its successor so the
  // vocabulary converges instead of living on in two forms (D-108).
  if (isUnsetValue(keyArg, valueArg)) {
    console.log(`truss set: '${valueArg}' means "no preference" — use \`truss unset ${keyArg}\` from now on`)
    await runUnset(keyArg)
    return
  }

  // Validate value
  const validValues = CATALOG_KEYS.get(keyArg)
  if (!validValues.has(valueArg)) {
    console.error(`truss set: invalid value '${valueArg}' for key '${keyArg}'`)
    console.error(`Valid values: ${[...validValues].join(', ')} (remove the preference with: truss unset ${keyArg})`)
    await exitFlushed(1)
  }

  const behaviorText = await loadBehaviorText(root, keyArg, valueArg)

  if (!behaviorText) {
    console.error(`truss set: no behavior template found for '${keyArg}/${valueArg}'`)
    console.error(`Expected at: .truss/prefs/${keyArg}/${valueArg}.md`)
    await exitFlushed(2)
  }

  console.log(`truss set: ${keyArg} = ${valueArg}`)
  await writePrefRow(keyArg, { key: keyArg, value: valueArg, behavior: behaviorText })
}

// `unset` is how "no preference" is expressed (D-108). Absence is not a value:
// the row is removed, the host agent's native behavior applies, and the block
// costs nothing. Unsetting a key that carries no directive is a no-op, not an
// error — the end state is what was asked for.
async function runUnset(keyArg) {
  if (!keyArg) {
    console.error('Usage: truss unset <key>')
    console.error(`Known keys: ${PREFS_CATALOG.map(e => e.key).join(', ')}`)
    await exitFlushed(1)
  }

  await requireKnownKey(keyArg, { allowRetired: true })

  console.log(`truss unset: ${keyArg} — no directive; the host agent's own behavior applies`)
  await writePrefRow(keyArg, null)
}

// ── Dispatch ──────────────────────────────────────────────────────────────────
// Handlers keyed by command name. This key set is the dispatch surface; the same
// names live in COMMAND_META (which drives `help`), so the two stay in lockstep —
// preventing documented-but-undispatched drift (the bug class that left `tag`
// half-wired).
const HANDLERS = {
  doctor:    (args) => runDoctor(args),
  render:    ()     => runRender(),
  'split-decisions': async (args) => {
    const { runSplitDecisions } = await import('../lib/commands/split-decisions.mjs')
    return runSplitDecisions(root, args)
  },
  decisions: async (args) => {
    if (args[0] === 'preflight') {
      const { runDecisionPreflight } = await import('../lib/decisions-preflight.mjs')
      return runDecisionPreflight(root, args.slice(1))
    }
    if (args[0] === 'certify') {
      const { runDecisionCertify } = await import('../lib/decisions-preflight.mjs')
      return runDecisionCertify(root, args.slice(1))
    }
    const { runDecisionFind } = await import('../lib/decisions-search.mjs')
    return runDecisionFind(root, args)
  },
  set:       (args) => runSet(args[0], args[1]),
  unset:     (args) => runUnset(args[0]),
  ack:       (args) => runAck(args),
  phase:     (args) => runPhase(root, args),
  status:    (args) => runStatus(root, args),
  map:       (args) => runMap(root, args),
  skills:    (args) => runSkills(root, args),
  sessions:  async (args) => {
    const { runSessions } = await import('../lib/commands/sessions.mjs')
    return runSessions(root, args)
  },
  update:    async (args) => {
    const { runUpdate } = await import('../lib/commands/update.mjs')
    return runUpdate(root, args)
  },
  team:      async (args) => {
    const { runTeam } = await import('../lib/commands/team.mjs')
    return runTeam(root, args)
  },
  ci:        async (args) => {
    const { runCi } = await import('../lib/commands/ci.mjs')
    return runCi(root, args)
  },
  sync:      async (args) => {
    const { runSync } = await import('../lib/commands/sync.mjs')
    return runSync(root, args)
  },
  // init targets the caller's cwd (or --root), never silently the engine's own
  // directory (D-024) — pass where the user actually stands.
  init:      (args) => runInit(root, args, process.cwd()),
  // upgrade runs the NEW engine (this script) against the workspace the caller
  // stands in — the reverse direction of every other command.
  upgrade:   (args) => runUpgrade(root, args, process.cwd()),
}

// init/phase surface user-facing fatals as a throw → exit code 2.
const THROWS_TO_EXIT_2 = new Set(['init', 'upgrade', 'phase', 'skills', 'split-decisions', 'decisions', 'team', 'ci', 'sync', 'sessions', 'update'])

if (!command || ['help', '--help', '-h'].includes(command)) {
  showHelp(); await exitFlushed(0)
}

if (['--version', '-v', 'version'].includes(command)) {
  console.log(`truss ${getVersion()}`); await exitFlushed(0)
}

const handler = HANDLERS[command]
if (!handler) {
  console.error(`truss: unknown command '${command}'. Run 'node .truss/bin/truss.mjs help'.`)
  await exitFlushed(1)
}

// Argument gate (D-060). Every command validates its own flags here, from the
// one declared surface — so `--help` explains a command wherever it appears
// instead of being ignored while the command RUNS, and a typo never falls
// through into a writing command.
const meta = COMMAND_BY_NAME.get(command)
if (meta) {
  const verdict = inspectArgs(meta, args)
  if (verdict.help) { showCommandHelp(meta); await exitFlushed(0) }
  if (verdict.unknown) {
    console.error(`truss ${command}: unknown argument '${verdict.unknown}'.`)
    console.error(`Run 'node .truss/bin/truss.mjs ${command} --help'.`)
    await exitFlushed(1)
  }
}

// Any truss call is activity (D-131): it keeps this session counted as active
// for the others. Not for init/upgrade, whose root is not necessarily the
// workspace the caller stands in. Best effort — it never changes an outcome.
const markActive = async () => {
  if (command === 'init' || command === 'upgrade') return
  try {
    const { touchPresence } = await import('../lib/presence.mjs')
    await touchPresence(root)
  } catch { /* presence must never take a command down */ }
}

// Marked before the command runs: several commands end the process themselves.
await markActive()

if (THROWS_TO_EXIT_2.has(command)) {
  try { await handler(args) }
  catch (err) { console.error(err.message); await exitFlushed(2) }
} else {
  await handler(args)
}
