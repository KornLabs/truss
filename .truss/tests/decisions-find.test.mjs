import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

import { makeRoot } from './helpers.mjs'

async function workspace(t, files) {
  const root = await makeRoot('truss-decision-search-')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(root, rel)
    await fs.mkdir(path.dirname(absolute), { recursive: true })
    await fs.writeFile(absolute, content)
  }
  return (...args) => execFileSync(process.execPath, [path.join(root, '.truss/bin/truss.mjs'),
    'decisions', 'find', ...args], { cwd: root, encoding: 'utf8' })
}

describe('decisions find', () => {
  it('ranks paths and CLI names above prose and finds evidence in legacy multiline fields', async t => {
    const find = await workspace(t, { 'state/decisions.md': `## D-001 — First unrelated policy
Decision: Describe current workflow.
Consequences: The old budget was reviewed in a context meeting with doctor.

## D-002 — Second policy
Decision: Keep shipping the short router.
Rationale: Measurements stayed stable.
  The workspace had a hidden Startkontext cost.
Consequences: Wire \`doctor --json\` to \`lib/context-budget.mjs\`.
` })
    assert.match(find('Startkontext hidden'), /^D-002 in state\/decisions\.md.*\n.*hidden Startkontext cost/m)
    assert.match(find('doctor --json lib/context-budget.mjs', '--limit', '1'),
      /^D-002 in state\/decisions\.md.*\n.*doctor --json.*lib\/context-budget\.mjs/m)
    assert.match(find('quantum pineapple'), /Showing 0 of 0 decisions/)
  })

  it('shows the replacement and its exact scope even with one allowed match', async t => {
    const find = await workspace(t, {
      'state/decisions/D-136.md': `## D-136 — Startkontext konfigurieren
Decision: Use the legacy warning band.
Superseded-by: D-143 (only the short router; see D-999 for background)
`,
      'state/decisions/D-143.md': `## D-143 — The short router has a hard budget
Decision: Use the new band for short routers.
Supersedes: D-136 (legacy workspaces keep their previous bands)
`,
    })
    const output = find('Startkontext', '--limit', '1')
    assert.match(output, /^state\/decisions\/D-136\.md/m)
    assert.match(output, /state\/decisions\/D-143\.md.*only the short router/m)
    assert.match(output, /D-143.*legacy workspaces keep their previous bands/m)
    assert.doesNotMatch(output, /D-999\.md/)
    assert.match(output, /Showing 1 of 1 decisions/)
    assert.match(find('D-143 unspecified word', '--limit', '1'), /^state\/decisions\/D-143\.md/m)
  })

  it('finds whole archived decisions and follows a reverse declaration from the archive', async t => {
    const find = await workspace(t, {
      'archive/decisions/D-050.md': `## D-050 — Retired handoff protocol
Decision: Use the telegram protocol.
`,
      'state/decisions/D-051.md': `## D-051 — File handoff
Decision: Use the checked-in snapshot.
Supersedes: D-050 (only the transport)
`,
    })
    const output = find('telegram')
    assert.match(output, /^archive\/decisions\/D-050\.md.*archived/m)
    assert.match(output, /state\/decisions\/D-051\.md.*only the transport/m)
    assert.match(find('d-050'), /^archive\/decisions\/D-050\.md/m)
    assert.match(find('D-051'), /Showing 1 of 1 decisions/)
  })

  it('searches the detached rationale as part of its active decision', async t => {
    const find = await workspace(t, {
      'state/decisions/D-017.md': `## D-017 — Driver policy
Date: 2026-09-19
Decision: Keep the supported distribution.
Superseded-by: D-018 — only the driver source, not the distribution; D-019 — support timeline
Archive: [Full text](../../archive/decisions/D-017.md)
`,
      'archive/decisions/D-017.md': `## Body of D-017 — Driver policy
Rationale: The Treiberalter influenced the decision.
Consequences: Support the current distribution.
`,
      'state/decisions/D-018.md': `## D-018 — Update the driver source
Decision: Use the new package source.
`,
      'state/decisions/D-019.md': `## D-019 — Support timeline
Decision: Update the support timeline.
`,
    })
    const output = find('Treiberalter')
    assert.match(output, /^state\/decisions\/D-017\.md/m)
    assert.match(output, /archive\/decisions\/D-017\.md/)
    assert.match(output, /only the driver source, not the distribution/)
    assert.match(output, /D-019\.md.*support timeline/)
    assert.match(output, /Showing 1 of 1 decisions/)
    assert.match(find('D-017'), /archive\/decisions\/D-017\.md/)
  })
})
