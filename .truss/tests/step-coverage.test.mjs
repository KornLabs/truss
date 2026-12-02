import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { makeRoot, runChecks } from './helpers.mjs'
import { stepCoverage } from '../lib/decisions-preflight.mjs'

async function workspace(t, files) {
  const root = await makeRoot('truss-step-coverage-')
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

const doctorExit = (root) => {
  try {
    execFileSync(process.execPath, [path.join(root, '.truss/bin/truss.mjs'), 'doctor'],
      { cwd: root, encoding: 'utf8' })
    return 0
  } catch (error) {
    return error.status
  }
}

const DECISION = `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause.
`
const MARKER = `# Runbook

<!-- truss: step buy-hardware binds D-002 paths hardware/ -->
`
const MISSING_MESSAGE = 'step buy-hardware has no decision coverage'
const STALE_MESSAGE = 'step buy-hardware coverage is stale: decisions changed since certification'
const FIX = 'Review the bound decisions and their successors in full, then run truss decisions certify buy-hardware.'

describe('step coverage', () => {
  it('stepCoverage returns missing for a marker without covered part', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': MARKER,
    })
    assert.deepEqual(await stepCoverage(ws.root), [
      { stepId: 'buy-hardware', rel: 'docs/runbook.md', lineNumber: 3, status: 'missing' },
    ])
  })

  it('stepCoverage returns [] for a root that does not exist', async () => {
    assert.deepEqual(await stepCoverage(path.join(os.tmpdir(), `truss-no-such-root-${process.pid}`)), [])
  })

  it('a marker without covered gives exactly one SY-14 finding', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': MARKER,
    })
    const findings = (await runChecks(ws.root)).filter(f => f.id === 'SY-14')
    assert.equal(findings.length, 1)
    const [f] = findings
    assert.equal(f.severity, 'I')
    assert.equal(f.file, 'docs/runbook.md')
    assert.equal(f.line, 3)
    assert.equal(f.message, MISSING_MESSAGE)
    assert.equal(f.fix, FIX)
  })

  it('after certify the workspace gives no SY-14 finding', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': MARKER,
    })
    ws.run('certify', 'buy-hardware')
    const findings = (await runChecks(ws.root)).filter(f => f.id === 'SY-14')
    assert.equal(findings.length, 0)
  })

  it('adding a decision after certify gives the stale finding until re-certified', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': MARKER,
    })
    ws.run('certify', 'buy-hardware')
    await fs.writeFile(path.join(ws.root, 'state/decisions/D-003.md'), `## D-003 — New policy

Decision: Adopt the new practice.
`)
    const first = (await runChecks(ws.root)).filter(f => f.id === 'SY-14')
    assert.equal(first.length, 1)
    assert.equal(first[0].message, STALE_MESSAGE)
    ws.run('certify', 'buy-hardware')
    const second = (await runChecks(ws.root)).filter(f => f.id === 'SY-14')
    assert.equal(second.length, 0)
  })

  it('editing the bound decision after certify gives the stale finding', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': MARKER,
    })
    ws.run('certify', 'buy-hardware')
    await fs.writeFile(path.join(ws.root, 'state/decisions/D-002.md'), `## D-002 — Pause prototype ordering

Date: 2026-10-26
Decision: No prototype is ordered during the pause, except one.
`)
    const findings = (await runChecks(ws.root)).filter(f => f.id === 'SY-14')
    assert.equal(findings.length, 1)
    assert.equal(findings[0].message, STALE_MESSAGE)
  })

  it('a workspace without any marker gives no SY-14 finding', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': '# Runbook\n',
    })
    const findings = (await runChecks(ws.root)).filter(f => f.id === 'SY-14')
    assert.equal(findings.length, 0)
  })

  it('doctor exit code is unchanged by an uncertified marker alone', async t => {
    const withMarker = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': MARKER,
    })
    const withoutMarker = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': '# Runbook\n',
    })
    assert.equal(doctorExit(withMarker.root), doctorExit(withoutMarker.root))
  })

  it('stepCoverage status agrees with preflight coverage.status for missing, current and stale', async t => {
    const ws = await workspace(t, {
      'state/decisions/D-002.md': DECISION,
      'docs/runbook.md': MARKER,
    })
    const preOf = () => JSON.parse(ws.run('preflight', '--action', 'buy-hardware', '--json'))
    const covOf = async () => (await stepCoverage(ws.root))[0].status

    assert.equal(await covOf(), 'missing')
    assert.equal(preOf().coverage.status, 'missing')

    ws.run('certify', 'buy-hardware')
    assert.equal(await covOf(), 'current')
    assert.equal(preOf().coverage.status, 'current')

    await fs.writeFile(path.join(ws.root, 'state/decisions/D-003.md'), `## D-003 — New policy

Decision: Adopt the new practice.
`)
    assert.equal(await covOf(), 'stale')
    assert.equal(preOf().coverage.status, 'stale')
  })
})
