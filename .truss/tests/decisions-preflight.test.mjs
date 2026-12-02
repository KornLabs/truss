import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

import { makeRoot } from './helpers.mjs'

async function workspace(t, files) {
  const root = await makeRoot('truss-decision-preflight-')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(root, rel)
    await fs.mkdir(path.dirname(absolute), { recursive: true })
    await fs.writeFile(absolute, content)
  }
  return {
    root,
    run: (sub, ...args) => execFileSync(process.execPath, [path.join(root, '.truss/bin/truss.mjs'),
      'decisions', sub, ...args], { cwd: root, encoding: 'utf8' }),
  }
}

const parse = output => JSON.parse(output)

describe('decisions preflight', () => {
  it('find misses the binding source while preflight after certify returns it as advisory', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause.
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step buy-hardware binds D-002 paths hardware/ -->
`,
    })
    const found = ws.run('find', 'buy-hardware')
    assert.doesNotMatch(found, /D-002/)
    assert.match(found, /Showing 0 of 0 decisions\./)
    const certified = ws.run('certify', 'buy-hardware')
    assert.match(certified, /^certified buy-hardware /m)
    const pre = parse(ws.run('preflight', '--action', 'buy-hardware', '--json'))
    assert.equal(pre.mode, 'advisory')
    assert.equal(pre.sources[0].id, 'D-002')
    assert.equal(pre.sources[0].reason, 'bound')
  })

  it('unknown action gives full_review_required with unknown_step', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause.
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step buy-hardware binds D-002 paths hardware/ -->
`,
    })
    const pre = parse(ws.run('preflight', '--action', 'no-such-step', '--json'))
    assert.equal(pre.mode, 'full_review_required')
    assert.ok(pre.reasons.includes('unknown_step'))
    assert.equal(pre.coverage.status, 'none')
  })

  it('lists bound sources then successors then partially superseded sources in order', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-001.md': `## D-001 — Old budget policy

Decision: Use the legacy budget.
`,
      'state/decisions/D-002.md': `## D-002 — New budget policy

Decision: Use the new budget.
Supersedes: D-001 (only the budget clause)
`,
      'state/decisions/D-003.md': `## D-003 — Old router policy

Decision: Use the short router.
Superseded-by: D-004
`,
      'state/decisions/D-004.md': `## D-004 — New router policy

Decision: Use the long router.
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step review binds D-002 D-003 -->
`,
    })
    ws.run('certify', 'review')
    const pre = parse(ws.run('preflight', '--action', 'review', '--json'))
    assert.equal(pre.mode, 'advisory')
    assert.deepEqual(pre.sources.map(s => s.id), ['D-002', 'D-003', 'D-004', 'D-001'])
    assert.deepEqual(pre.sources.map(s => s.reason), ['bound', 'bound', 'successor', 'partially_superseded'])
  })

  it('blocked with missing_archive_body when the bound entry archives to a missing file', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': `## D-002 — Driver policy

Date: 2026-09-19
Decision: Keep the supported distribution.
Archive: [Full text](../../archive/decisions/D-002.md)
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step check binds D-002 -->
`,
    })
    ws.run('certify', 'check')
    const pre = parse(ws.run('preflight', '--action', 'check', '--json'))
    assert.equal(pre.mode, 'blocked')
    assert.ok(pre.reasons.includes('missing_archive_body:D-002'))
  })

  it('blocked with missing_source for a bound id that does not exist', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause.
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step check binds D-999 -->
`,
    })
    const pre = parse(ws.run('preflight', '--action', 'check', '--json'))
    assert.equal(pre.mode, 'blocked')
    assert.ok(pre.reasons.includes('missing_source:D-999'))
  })

  it('blocked with duplicate_step for two markers of the same step id', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause.
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step dup binds D-002 -->
Again:

<!-- truss: step dup binds D-002 -->
`,
    })
    const pre = parse(ws.run('preflight', '--action', 'dup', '--json'))
    assert.equal(pre.mode, 'blocked')
    assert.ok(pre.reasons.includes('duplicate_step'))
  })

  it('six bound decisions give full_review_required with budget_exceeded and sources before candidates', async t => {
    const files = {
      'docs/runbook.md': `# Runbook

<!-- truss: step audit binds D-001 D-002 D-003 D-004 D-005 D-006 -->
`,
    }
    const titles = ['Alpha policy', 'Beta policy', 'Gamma policy', 'Delta policy', 'Epsilon policy', 'Zeta policy']
    titles.forEach((title, i) => {
      const id = `D-00${i + 1}`
      files[`state/decisions/${id}.md`] = `## ${id} — ${title}

Decision: Keep the ${title.toLowerCase()}.
`
    })
    files['state/decisions/D-007.md'] = `## D-007 — Audit rotation

Decision: Rotate the audit schedule.
`
    const ws = await workspace(t, files)
    ws.run('certify', 'audit')
    const pre = parse(ws.run('preflight', '--action', 'audit', '--json'))
    assert.equal(pre.mode, 'full_review_required')
    assert.ok(pre.reasons.includes('budget_exceeded'))
    assert.deepEqual(pre.sources.map(s => s.id), ['D-001', 'D-002', 'D-003', 'D-004', 'D-005', 'D-006'])
    assert.deepEqual(pre.sources.map(s => s.reason), ['bound', 'bound', 'bound', 'bound', 'bound', 'bound'])
    assert.deepEqual(pre.candidates.map(s => s.id), ['D-007'])
  })

  it('adding a decision after certify makes coverage stale until re-certified', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause.
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step buy-hardware binds D-002 paths hardware/ -->
`,
    })
    ws.run('certify', 'buy-hardware')
    const first = parse(ws.run('preflight', '--action', 'buy-hardware', '--json'))
    assert.equal(first.coverage.status, 'current')
    assert.equal(first.mode, 'advisory')
    await fs.writeFile(path.join(ws.root, 'state/decisions/D-003.md'),
      `## D-003 — New policy

Decision: Adopt the new practice.
`)
    const second = parse(ws.run('preflight', '--action', 'buy-hardware', '--json'))
    assert.equal(second.coverage.status, 'stale')
    assert.equal(second.mode, 'full_review_required')
    assert.ok(second.reasons.includes('coverage_stale'))
    ws.run('certify', 'buy-hardware')
    const third = parse(ws.run('preflight', '--action', 'buy-hardware', '--json'))
    assert.equal(third.coverage.status, 'current')
    assert.equal(third.mode, 'advisory')
  })

  it('--decision adds the notice', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause.
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step buy-hardware binds D-002 paths hardware/ -->
`,
    })
    ws.run('certify', 'buy-hardware')
    const plain = parse(ws.run('preflight', '--action', 'buy-hardware', '--json'))
    assert.equal(plain.notice, undefined)
    const withNotice = parse(ws.run('preflight', '--action', 'buy-hardware', '--decision', '--json'))
    assert.equal(withNotice.notice, 'Decision proposals still require reading all active decision bodies (AGENTS.md).')
    assert.equal(withNotice.mode, 'advisory')
  })

  it('without certify coverage is missing and a path outside the step is reported', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause.
`,
      'docs/runbook.md': `# Runbook

<!-- truss: step buy-hardware binds D-002 paths hardware/ -->
`,
    })
    const inside = parse(ws.run('preflight', '--action', 'buy-hardware', '--path', 'hardware/order.md', '--json'))
    assert.equal(inside.mode, 'full_review_required')
    assert.equal(inside.coverage.status, 'missing')
    assert.deepEqual(inside.reasons, ['coverage_missing'])
    ws.run('certify', 'buy-hardware')
    const outside = parse(ws.run('preflight', '--action', 'buy-hardware', '--path', 'src/app.mjs', '--json'))
    assert.equal(outside.mode, 'full_review_required')
    assert.deepEqual(outside.reasons, ['path_outside_step:src/app.mjs'])
    assert.deepEqual(outside.targets, ['src/app.mjs'])
  })
})
