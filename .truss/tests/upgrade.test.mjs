// .truss/tests/upgrade.test.mjs — `truss upgrade` (D-034)
// Run with: node --test .truss/tests/upgrade.test.mjs
//
// Two fixture styles, on purpose:
//   - a hand-built baseline, so every branch of the decision matrix can be hit
//     with all three sides (mine/base/theirs) under exact control;
//   - a REAL one, scaffolded by `init` from the shipped baseline, because the
//     hand-built fixture can only prove what it happens to contain. The first
//     cut of these tests asserted "never touches project state" against a
//     fixture whose baseline had no state/ files at all — the assertion passed
//     and the claim was false. `realFixture` is what guards that claim now.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { runUpgrade, parseUpgradeArgs, planBaseline, alignGeneratedBlocks, isSeedOnly, UpgradeError } from '../lib/commands/upgrade.mjs'
import { runInit } from '../lib/commands/init.mjs'
import { writeManifest } from '../lib/engine-manifest.mjs'
import { makeRoot, ENGINE_DIR } from './helpers.mjs'

process.env.TRUSS_NO_GIT = '1'   // never consult the workspace's own git state

const write = async (root, rel, content) => {
  const abs = path.join(root, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, content)
}
const read = (root, rel) => fs.readFile(path.join(root, rel), 'utf8')
const exists = async (root, rel) => { try { await fs.access(path.join(root, rel)); return true } catch { return false } }
const planOf = (r) => Object.fromEntries(r.plan.map(p => [p.rel, p.action]))

const FIVE = 'one\ntwo\nthree\nfour\nfive\n'

it('moves customized routing rows before activating the short router', async () => {
  const { ws, next } = await fixture()
  const original = await read(ws, '.truss/baseline/AGENTS.md')
  const mine = await read(ws, 'AGENTS.md')
  const router = await read(next, '.truss/baseline/AGENTS.md')
  const header = '| Path | Owner | Purpose |\n|---|---|---|\n'
  const old = '| repo/ (on demand) | H | old default |\n| VISION.md | H | old vision |\n'
  const edited = '| code/ (on demand) | H | workspace code root |\n| VISION.md | H | old vision |\n'
  await write(ws, '.truss/baseline/AGENTS.md', original + '\n## 2 Structure\n\n' + header + old)
  await write(ws, 'AGENTS.md', mine + '\n## 2 Structure\n\n' + header + edited)
  await write(next, '.truss/baseline/docs/routing.md', '# Routing\n\n' + header + old.replace('old vision', 'new vision'))

  const result = await runUpgrade(next, ['--root', ws])
  process.exitCode = 0
  assert.equal(planOf(result)['AGENTS.md'], 'merged')
  assert.equal(await exists(ws, 'AGENTS.md.truss-merge'), false)
  assert.equal(await read(ws, 'AGENTS.md'), alignGeneratedBlocks(mine, router))
  const routing = await read(ws, 'docs/routing.md')
  assert.match(routing, /workspace code root/)
  assert.match(routing, /new vision/)
  assert.doesNotMatch(routing, /repo\//)
})

/** A workspace on 0.0.1 plus a 0.0.2 engine, covering the whole decision matrix. */
async function fixture() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'truss-upgrade-'))
  const ws = path.join(tmp, 'ws')
  const next = path.join(tmp, 'next')

  await write(ws, '.truss/VERSION', '0.0.1\n')
  await write(next, '.truss/VERSION', '0.0.2\n')
  await write(next, '.truss/lib/marker.mjs', 'export const NEW = true\n')  // proof the engine really swapped
  await write(ws, '.truss/prompts/custom/mine.md', 'my own prompt\n')

  const b = (rel, c) => write(ws, path.join('.truss/baseline', rel), c)
  const t = (rel, c) => write(next, path.join('.truss/baseline', rel), c)
  const m = (rel, c) => write(ws, rel, c)

  // untouched upstream → never considered
  await b('docs/stable.md', 'same\n');      await t('docs/stable.md', 'same\n');       await m('docs/stable.md', 'locally rewritten\n')
  // unmodified locally → clean take
  await b('docs/take.md', 'old\n');         await t('docs/take.md', 'new\n');          await m('docs/take.md', 'old\n')
  // both changed, different lines → clean 3-way merge
  await b('docs/merge.md', FIVE);           await t('docs/merge.md', FIVE.replace('five', 'FIVE'));
  await m('docs/merge.md', FIVE.replace('one', 'ONE'))
  // both changed, same line → conflict
  await b('docs/clash.md', FIVE);           await t('docs/clash.md', FIVE.replace('one', 'THEIRS'))
  await m('docs/clash.md', FIVE.replace('one', 'MINE'))
  // new in this version
  await t('docs/fresh.md', 'brand new\n')
  // dropped from the baseline → kept as the project's
  await b('docs/dropped.md', 'was baseline\n'); await m('docs/dropped.md', 'was baseline\n')
  // an installed baseline skill dropped from the baseline: unchanged → removed (D-128), edited → kept
  await b('.claude/skills/old-one/SKILL.md', 'shipped\n'); await m('.claude/skills/old-one/SKILL.md', 'shipped\n')
  await b('.claude/skills/old-two/SKILL.md', 'shipped\n'); await m('.claude/skills/old-two/SKILL.md', 'edited\n')
  await b('.claude/agents/old-agent.md', 'agent\n');       await m('.claude/agents/old-agent.md', 'agent\n')
  // a dropped skill with one edited file and one untouched: kept whole
  await b('.claude/skills/old-three/SKILL.md', 'shipped\n'); await m('.claude/skills/old-three/SKILL.md', 'shipped\n')
  await b('.claude/skills/old-three/ref.md', 'ref\n');       await m('.claude/skills/old-three/ref.md', 'my notes\n')
  // deleted locally → not resurrected
  await b('docs/gone.md', 'old\n');         await t('docs/gone.md', 'new\n')
  // binary changed on both sides → never fed to a line merge
  await b('docs/logo.bin', Buffer.from([0, 1, 2]));  await t('docs/logo.bin', Buffer.from([0, 9, 9]))
  await m('docs/logo.bin', Buffer.from([0, 7, 7]))
  // a merge that would come out conflict-free but structurally invalid
  await b('package.json', '{\n  "a": 1,\n  "b": 2\n}\n')
  await t('package.json', '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n')
  await m('package.json', '{\n  "a": 1,\n  "b": 2\n}  \n')

  // SEED files — project matter, never written even though the baseline moved
  await b('state/current.md', 'focus: [template]\n');  await t('state/current.md', 'focus: [new template]\n')
  await m('state/current.md', 'focus: real project work\n')
  await b('state/decisions.md', '# Decisions\n');       await t('state/decisions.md', '# Decisions\n\n> new header line\n')
  await m('state/decisions.md', '# Decisions\n')        // identical to base: the copyFile trap
  await b('VISION.md', '# [name]\n');                   await t('VISION.md', '# [name]\n\nNew section.\n')
  await m('VISION.md', '# Real Vision\n')
  // an init input, not a workspace file
  await t('overlay/phases.md', 'current: ingest\n')

  const agents = (blockBody, tail) =>
    `# AGENTS.md\n\n<!-- truss:begin preferences -->\n${blockBody}\n<!-- truss:end preferences -->\n\n${tail}\n`
  await b('AGENTS.md', agents('- placeholder', 'Rule: old wording.'))
  await t('AGENTS.md', agents('- placeholder', 'Rule: new wording.'))
  await m('AGENTS.md', agents('- clarify=ask :: real rendered pref', 'Rule: old wording.'))

  return { tmp, ws, next }
}

/**
 * A workspace scaffolded by `init` from the SHIPPED baseline, plus a next engine
 * whose baseline differs in one seed file and one framework file.
 */
async function realFixture() {
  const ws = await makeRoot('truss-upgrade-real-')
  await runInit(ws, ['--name', 'Real Project', '--lang', 'English'])
  await fs.writeFile(path.join(ws, '.truss/VERSION'), '0.0.1\n')

  const next = await fs.mkdtemp(path.join(os.tmpdir(), 'truss-upgrade-next-'))
  await fs.cp(path.join(ENGINE_DIR, 'baseline'), path.join(next, '.truss/baseline'), { recursive: true })
  await fs.writeFile(path.join(next, '.truss/VERSION'), '0.0.2\n')

  const bump = async (rel, extra) => {
    const abs = path.join(next, '.truss/baseline', rel)
    await fs.writeFile(abs, `${await fs.readFile(abs, 'utf8')}${extra}`)
  }
  await bump('state/current.md', '\n<!-- new template hint -->\n')
  await bump('state/profile.md', '\nnew-field: [value]\n')
  await bump('docs/git.md', '\nA new framework rule.\n')

  return { ws, next }
}

describe('parseUpgradeArgs', () => {
  it('parses flags in both forms', () => {
    assert.deepEqual(parseUpgradeArgs([]), { root: null, force: false, dryRun: false })
    assert.deepEqual(parseUpgradeArgs(['--root', '/p/ws', '--force']), { root: '/p/ws', force: true, dryRun: false })
    assert.equal(parseUpgradeArgs(['--root=/p/ws']).root, '/p/ws')
    assert.equal(parseUpgradeArgs(['-n']).dryRun, true)
    assert.throws(() => parseUpgradeArgs(['--root']), UpgradeError)
    assert.throws(() => parseUpgradeArgs(['--nope']), UpgradeError)
  })
})

describe('isSeedOnly', () => {
  it('covers project matter and nothing else', () => {
    for (const rel of ['state/current.md', 'state/decisions.md', 'VISION.md', 'README.md']) {
      assert.equal(isSeedOnly(rel), true, rel)
    }
    for (const rel of ['AGENTS.md', 'docs/git.md', 'package.json', '.gitignore', 'CLAUDE.md']) {
      assert.equal(isSeedOnly(rel), false, rel)
    }
  })
})

describe('alignGeneratedBlocks', () => {
  it('lifts the workspace block body into the other side, leaving prose alone', () => {
    const mine   = '# T\n<!-- truss:begin phase -->\nrendered\n<!-- truss:end phase -->\nmine tail\n'
    const theirs = '# T\n<!-- truss:begin phase -->\nplaceholder\n<!-- truss:end phase -->\ntheirs tail\n'
    const out = alignGeneratedBlocks(mine, theirs)
    assert.match(out, /rendered/)
    assert.doesNotMatch(out, /placeholder/)
    assert.match(out, /theirs tail/)
  })
  it('works on CRLF input (the Windows default)', () => {
    const crlf = (s) => s.replace(/\n/g, '\r\n')
    const out = alignGeneratedBlocks(
      crlf('# T\n<!-- truss:begin phase -->\nrendered\n<!-- truss:end phase -->\n'),
      crlf('# T\n<!-- truss:begin phase -->\nplaceholder\n<!-- truss:end phase -->\n'),
    )
    assert.match(out, /rendered/)
    assert.doesNotMatch(out, /placeholder/)
  })
  it('leaves malformed marker regions strictly alone instead of corrupting them', () => {
    const mine = '# T\n<!-- truss:begin phase -->\nRENDERED\n<!-- truss:end phase -->\n'
    // an orphan end before the real pair — a negative splice range if trusted
    const other = 'a\n<!-- truss:end phase -->\nb\n<!-- truss:begin phase -->\nplaceholder\n<!-- truss:end phase -->\nz\n'
    assert.equal(alignGeneratedBlocks(mine, other), other)
  })
  it('is a no-op when there are no blocks', () => {
    assert.equal(alignGeneratedBlocks('plain\n', 'other\n'), 'other\n')
  })
})

describe('planBaseline', () => {
  it('classifies every case of the decision matrix', async () => {
    const { tmp, ws, next } = await fixture()
    const plan = await planBaseline(ws, path.join(ws, '.truss/baseline'), path.join(next, '.truss/baseline'))
    const by = Object.fromEntries(plan.map(p => [p.rel, p.action]))

    assert.equal(by['docs/stable.md'], undefined, 'upstream unchanged is not planned at all')
    assert.equal(by['docs/take.md'], 'write')
    assert.equal(by['docs/merge.md'], 'merge')
    assert.equal(by['docs/clash.md'], 'merge')
    assert.equal(by['docs/fresh.md'], 'write')
    assert.equal(by['docs/dropped.md'], 'skip')
    assert.equal(by['docs/gone.md'], 'skip')
    assert.equal(by['.claude/skills/old-one/SKILL.md'], 'remove')
    assert.equal(by['.claude/skills/old-two/SKILL.md'], 'skip', 'an edited copy is the project\'s')
    assert.equal(by['.claude/agents/old-agent.md'], 'remove')
    assert.equal(by['.claude/skills/old-three/SKILL.md'], 'skip', 'one edited file keeps the whole skill')
    assert.equal(by['.claude/skills/old-three/ref.md'], 'skip')
    // The line is the only place the per-file opt-out is visible; it must read
    // as a respected choice, not as an upstream change that failed (forge TF-004).
    assert.match(plan.find(p => p.rel === 'docs/gone.md').note, /deleted here — kept deleted/)
    assert.equal(by['docs/logo.bin'], 'report', 'binaries never reach a line merge')
    assert.equal(by['AGENTS.md'], 'merge')
    assert.equal(by['state/current.md'], 'report', 'seed file is reported, never written')
    assert.equal(by['state/decisions.md'], 'report', 'seed file identical to base is still not overwritten')
    assert.equal(by['VISION.md'], 'report')
    assert.equal(by['overlay/phases.md'], undefined, 'init inputs are not workspace files')
    await fs.rm(tmp, { recursive: true, force: true })
  })
})

describe('runUpgrade', () => {
  it('removes only unchanged instruction adapters that Truss used to ship', async () => {
    const { tmp, ws, next } = await fixture()
    const original = 'Read AGENTS.md\n'
    const edited = 'Read AGENTS.md and follow our release instructions.\n'
    for (const rel of ['CLAUDE.md', 'GEMINI.md', '.cursorrules', '.github/copilot-instructions.md']) {
      await write(ws, '.truss/baseline/' + rel, original)
      await write(ws, rel, rel === 'GEMINI.md' ? edited : original)
    }
    await write(ws, '.github/workflows/own.yml', 'name: own\n')
    const dryRun = await runUpgrade(next, ['--root', ws, '--dry-run'])
    assert.equal(planOf(dryRun)['CLAUDE.md'], 'remove')
    assert.equal(await read(ws, 'CLAUDE.md'), original)
    const upgrade = await runUpgrade(next, ['--root', ws])
    process.exitCode = 0
    assert.equal(planOf(upgrade)['GEMINI.md'], 'skip')
    assert.equal(await read(ws, 'GEMINI.md'), edited)
    assert.equal(await read(ws, '.github/workflows/own.yml'), 'name: own\n')
    for (const rel of ['CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md']) {
      assert.equal(planOf(upgrade)[rel], 'removed')
      assert.equal(await exists(ws, rel), false)
    }
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('does not add newly introduced assets from opted-out skill groups', async () => {
    const ws = await makeRoot('truss-upgrade-skills-')
    await runInit(ws, ['--name', 'Opt out', '--lang', 'English', '--skills', 'none'])
    await fs.writeFile(path.join(ws, '.truss/VERSION'), '0.0.1\n')

    const next = await fs.mkdtemp(path.join(os.tmpdir(), 'truss-upgrade-skills-next-'))
    await fs.cp(path.join(ENGINE_DIR, 'baseline'), path.join(next, '.truss/baseline'), { recursive: true })
    await fs.writeFile(path.join(next, '.truss/VERSION'), '0.0.2\n')
    await write(
      next,
      '.truss/baseline/.claude/skills/marketing-new/SKILL.md',
      '# Newly introduced marketing skill\n',
    )

    const result = await runUpgrade(next, ['--root', ws])
    assert.equal(await exists(ws, '.claude/skills/marketing-new/SKILL.md'), false)
    assert.equal(
      result.plan.some(entry => entry.rel === '.claude/skills/marketing-new/SKILL.md'),
      false,
    )
  })

  it('leaves out a skill skipped for a global copy, and names a selected plugin group that is off', async () => {
    const ws = await makeRoot('truss-upgrade-skills-skipped-')
    await runInit(ws, ['--name', 'Skipped', '--lang', 'English', '--skills', 'code'])
    await fs.rm(path.join(ws, '.claude/skills/code-api-design'), { recursive: true })
    await fs.writeFile(path.join(ws, '.claude/.truss-skills.json'),
      `${JSON.stringify({ groups: ['code', 'marketing', 'superpowers'], skippedGlobal: { 'code-api-design': 'api-design' } })}\n`)
    await fs.writeFile(path.join(ws, '.truss/VERSION'), '0.0.1\n')

    const next = await fs.mkdtemp(path.join(os.tmpdir(), 'truss-upgrade-skills-skipped-next-'))
    await fs.cp(path.join(ENGINE_DIR, 'baseline'), path.join(next, '.truss/baseline'), { recursive: true })
    await fs.writeFile(path.join(next, '.truss/VERSION'), '0.0.2\n')
    await write(next, '.truss/baseline/.claude/skills/code-api-design/extra.md', 'new in this version\n')

    const logs = []
    const log = console.log
    console.log = (...args) => logs.push(args.join(' '))
    try { await runUpgrade(next, ['--root', ws]) } finally { console.log = log }
    assert.equal(await exists(ws, '.claude/skills/code-api-design'), false, 'not even a new file of a skipped skill lands')
    assert.match(logs.join('\n'), /pending\s+superpowers/)
    assert.match(logs.join('\n'), /split\s+marketing\s+now strategy, seo, content, paid, conversion, growth, sales/)
  })

  // D-069's safety rests on a coupling, not on the line above: `init` MUST write
  // `.claude/.truss-skills.json`, because readSelectedGroups() reads a MISSING
  // file as "every group" and an upgrade then installs all 83 skills into a
  // workspace that asked for none. The opt-out test alone cannot see that — it
  // would still pass if the ENOENT branch started returning an empty set, at
  // which point the invariant it rests on would quietly stop mattering. This is
  // the other side of the coupling, and it is the side that bites (`L-011`).
  it('treats a MISSING skill selection as every group — the invariant `init` must uphold', async () => {
    const ws = await makeRoot('truss-upgrade-skills-missing-')
    await runInit(ws, ['--name', 'No selection', '--lang', 'English', '--skills', 'none'])
    await fs.writeFile(path.join(ws, '.truss/VERSION'), '0.0.1\n')

    // Exactly the state a default `init` would leave behind if it ever stopped
    // writing the selection file.
    await fs.rm(path.join(ws, '.claude/.truss-skills.json'))

    const next = await fs.mkdtemp(path.join(os.tmpdir(), 'truss-upgrade-skills-missing-next-'))
    await fs.cp(path.join(ENGINE_DIR, 'baseline'), path.join(next, '.truss/baseline'), { recursive: true })
    await fs.writeFile(path.join(next, '.truss/VERSION'), '0.0.2\n')
    await write(
      next,
      '.truss/baseline/.claude/skills/marketing-new/SKILL.md',
      '# Newly introduced marketing skill\n',
    )

    await runUpgrade(next, ['--root', ws])
    assert.equal(
      await exists(ws, '.claude/skills/marketing-new/SKILL.md'),
      true,
      'without a selection file the upgrade installs the group — which is why init must always write one',
    )
  })

  it('swaps the engine, reconciles the baseline, and never writes project state', async () => {
    const { tmp, ws, next } = await fixture()
    const before = {
      current: await read(ws, 'state/current.md'),
      decisions: await read(ws, 'state/decisions.md'),
      vision: await read(ws, 'VISION.md'),
      stable: await read(ws, 'docs/stable.md'),
    }

    const r = await runUpgrade(next, ['--root', ws])
    process.exitCode = 0     // the run flags "needs attention"; don't fail the test process
    assert.equal(r.from, '0.0.1')
    assert.equal(r.to, '0.0.2')

    // engine
    assert.equal((await read(ws, '.truss/VERSION')).trim(), '0.0.2')
    assert.ok(await exists(ws, '.truss/lib/marker.mjs'), 'new engine files are in place')
    assert.equal(await exists(ws, '.truss/prompts'), false, 'the engine holds no project file any more (D-132)')
    assert.equal(await read(ws, 'prompts/mine.md'), 'my own prompt\n', 'the prompt moved to the workspace')
    assert.equal(await read(ws, '.truss.bak-0.0.1/prompts/custom/mine.md'), 'my own prompt\n', 'and the backup still has it')
    assert.ok(await exists(ws, '.truss.bak-0.0.1/baseline/AGENTS.md'), 'old baseline survives as the merge base')
    assert.equal(await exists(ws, '.truss.incoming'), false, 'staging directory is gone')

    // project matter — byte-identical, whatever the baseline did
    assert.equal(await read(ws, 'state/current.md'), before.current)
    assert.equal(await read(ws, 'state/decisions.md'), before.decisions)
    assert.equal(await read(ws, 'VISION.md'), before.vision)
    assert.equal(await read(ws, 'docs/stable.md'), before.stable)
    assert.equal(await read(ws, 'docs/dropped.md'), 'was baseline\n')
    assert.equal(await exists(ws, 'docs/gone.md'), false)
    assert.equal(await exists(ws, 'state/current.md.truss-merge'), false, 'seed files get no side file either')

    // dropped baseline skills (D-128): the unchanged copy goes with its emptied
    // directories, the edited one stays, and so does .claude/skills itself
    assert.equal(await exists(ws, '.claude/skills/old-one'), false)
    assert.equal(await read(ws, '.claude/skills/old-two/SKILL.md'), 'edited\n')
    assert.equal(await exists(ws, '.claude/agents'), false, 'an emptied agents directory goes too')
    assert.equal(planOf(r)['.claude/skills/old-one/SKILL.md'], 'removed')

    // applied
    assert.equal(await read(ws, 'docs/take.md'), 'new\n')
    assert.equal(await read(ws, 'docs/fresh.md'), 'brand new\n')
    const merged = await read(ws, 'docs/merge.md')
    assert.match(merged, /ONE/, 'local change survives')
    assert.match(merged, /FIVE/, 'upstream change lands')
    assert.doesNotMatch(merged, /<<<</)

    // conflict + invalid-JSON merge: side file written, original left bootable
    assert.equal(await read(ws, 'docs/clash.md'), FIVE.replace('one', 'MINE'))
    assert.match(await read(ws, 'docs/clash.md.truss-merge'), /<<<</)
    assert.equal(planOf(r)['package.json'], 'conflict', 'a clean-but-invalid merge is not written')
    JSON.parse(await read(ws, 'package.json'))

    // binary untouched
    assert.deepEqual([...await fs.readFile(path.join(ws, 'docs/logo.bin'))], [0, 7, 7])

    // AGENTS.md: prose updated, rendered block body preserved, no conflict
    const agents = await read(ws, 'AGENTS.md')
    assert.match(agents, /Rule: new wording\./)
    assert.match(agents, /clarify=ask :: real rendered pref/)
    assert.doesNotMatch(agents, /placeholder/)
    assert.doesNotMatch(agents, /<<<</)
    assert.equal(await exists(ws, 'AGENTS.md.truss-merge'), false)

    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('leaves the real shipped state files alone while applying real framework changes', async () => {
    const { ws, next } = await realFixture()
    // A legacy single-file log (D-087 no longer ships one as a seed). Written
    // here on purpose: this is the adopter who upgrades the engine WITHOUT
    // migrating, and their decision log must come through untouched.
    await fs.writeFile(path.join(ws, 'state/decisions.md'),
      '# Decisions\n\n## D-001 — Recorded before the upgrade\nDate: 2026-01-01\n'
      + 'Decision: This must survive byte-identically.\nRationale: r.\nConsequences: c.\n')
    const before = {
      current: await read(ws, 'state/current.md'),
      profile: await read(ws, 'state/profile.md'),
      vision: await read(ws, 'VISION.md'),
      decisions: await read(ws, 'state/decisions.md'),
      phases: await read(ws, 'state/phases.md'),
    }

    const r = await runUpgrade(next, ['--root', ws])
    process.exitCode = 0
    const by = planOf(r)

    for (const [rel, was] of Object.entries(before)) {
      const relPath = rel === 'vision' ? 'VISION.md' : `state/${rel === 'current' ? 'current' : rel}.md`
      assert.equal(await read(ws, relPath), was, `${relPath} must be byte-identical`)
    }
    assert.equal(by['state/current.md'], 'report')
    assert.equal(by['state/profile.md'], 'report')
    assert.equal(by['docs/git.md'], 'written', 'framework files still upgrade')
    assert.match(await read(ws, 'docs/git.md'), /A new framework rule\./)

    await fs.rm(ws, { recursive: true, force: true })
    await fs.rm(next, { recursive: true, force: true })
  })

  it('does not follow a symlink out of the workspace', async () => {
    const { tmp, ws, next } = await fixture()
    const outside = path.join(tmp, 'outside.md')
    await fs.writeFile(outside, 'old\n')
    await fs.rm(path.join(ws, 'docs/take.md'))
    await fs.symlink(outside, path.join(ws, 'docs/take.md'))

    await runUpgrade(next, ['--root', ws])
    process.exitCode = 0
    assert.equal(await fs.readFile(outside, 'utf8'), 'old\n', 'the file outside the workspace is untouched')
    assert.equal(await read(ws, 'docs/take.md'), 'new\n')
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('does not follow a symlinked directory out of the workspace', async () => {
    const { tmp, ws, next } = await fixture()
    const outside = path.join(tmp, 'outside-docs')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'take.md'), 'old\n')
    await fs.rm(path.join(ws, 'docs'), { recursive: true })
    await fs.symlink(outside, path.join(ws, 'docs'))

    const r = await runUpgrade(next, ['--root', ws])
    process.exitCode = 0
    assert.equal(await fs.readFile(path.join(outside, 'take.md'), 'utf8'), 'old\n',
      'a file outside the workspace must never be written')
    assert.equal(planOf(r)['docs/take.md'], 'failed')
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('clears a staging directory an interrupted run left behind', async () => {
    const { tmp, ws, next } = await fixture()
    await write(ws, '.truss.incoming/VERSION', '0.0.2\n')
    await write(ws, '.truss.incoming/half-copied.mjs', 'junk\n')

    const r = await runUpgrade(next, ['--root', ws])
    process.exitCode = 0
    assert.equal(r.to, '0.0.2', 'the retry runs through instead of tripping over its own scratch')
    assert.equal(await exists(ws, '.truss.incoming'), false)
    assert.equal(await exists(ws, '.truss/half-copied.mjs'), false, 'stale staging never becomes the new engine')
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('--dry-run reports without writing', async () => {
    const { tmp, ws, next } = await fixture()
    const r = await runUpgrade(next, ['--root', ws, '--dry-run'])
    assert.equal(r.dryRun, true)
    assert.ok(r.plan.length > 0)
    assert.equal((await read(ws, '.truss/VERSION')).trim(), '0.0.1')
    assert.equal(await read(ws, 'docs/take.md'), 'old\n')
    assert.equal(await exists(ws, '.truss.bak-0.0.1'), false)
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('refuses to destroy a backup an earlier run left behind', async () => {
    const { tmp, ws, next } = await fixture()
    await write(ws, '.truss.bak-0.0.1/KEEP.txt', 'unfinished upgrade\n')
    await assert.rejects(() => runUpgrade(next, ['--root', ws]), UpgradeError)
    assert.equal(await read(ws, '.truss.bak-0.0.1/KEEP.txt'), 'unfinished upgrade\n')
    assert.equal((await read(ws, '.truss/VERSION')).trim(), '0.0.1', 'nothing was changed')
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('signals unfinished work through the exit code', async () => {
    const { tmp, ws, next } = await fixture()
    process.exitCode = 0
    await runUpgrade(next, ['--root', ws])
    assert.equal(process.exitCode, 3, 'conflicts must not look like a clean run to a script')
    process.exitCode = 0
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('is a no-op at the same version, and refuses obvious misuse', async () => {
    const { tmp, ws, next } = await fixture()
    await fs.writeFile(path.join(ws, '.truss/VERSION'), '0.0.2\n')
    const r = await runUpgrade(next, ['--root', ws])
    assert.equal(r.upToDate, true)
    assert.equal(await exists(ws, '.truss.bak-0.0.2'), false)

    await assert.rejects(() => runUpgrade(next, ['--root', next]), UpgradeError)   // engine onto itself
    await assert.rejects(() => runUpgrade(next, ['--root', tmp]), UpgradeError)    // not a workspace
    await fs.rm(tmp, { recursive: true, force: true })
  })
})

// ── Migration path for D-035: open-decisions.md returns to the baseline ──────
// An instance that upgrades from a version without the file must NOT have it
// written for it: everything under state/ is the project's own (SEED_ONLY,
// D-034), and that guarantee outranks the convenience of one file. upgrade
// reports it; ST-01 then names it with a one-step fix.
describe('a baseline state file the workspace lacks', () => {
  it('is reported, never written — the SEED_ONLY guarantee holds', async () => {
    const { ws, next } = await realFixture()

    // Simulate the pre-D-035 instance: the file the new baseline ships is absent.
    await fs.rm(path.join(ws, 'state/open-decisions.md'))
    await fs.rm(path.join(ws, '.truss/baseline/state/open-decisions.md'))

    const res = await runUpgrade(next, ['--root', ws, '--dry-run'])
    process.exitCode = 0
    const entry = res.plan.find(p => p.rel === 'state/open-decisions.md')

    assert.ok(entry, 'the missing baseline file must appear in the plan')
    assert.equal(entry.action, 'report')
    assert.match(entry.note, /seed file/)
    assert.equal(await exists(ws, 'state/open-decisions.md'), false)
  })

  it('stays hands-off on a real run too, not just in a dry run', async () => {
    const { ws, next } = await realFixture()
    await fs.rm(path.join(ws, 'state/open-decisions.md'))
    await fs.rm(path.join(ws, '.truss/baseline/state/open-decisions.md'))

    await runUpgrade(next, ['--root', ws])
    process.exitCode = 0
    assert.equal(await exists(ws, 'state/open-decisions.md'), false)
  })

  it('leaves an existing one untouched, however far it has drifted', async () => {
    const { ws, next } = await realFixture()
    const mine = '# Open Decisions\n\n## OD-001 — mine\n\nOpened: 2026-01-01\n'
    await fs.writeFile(path.join(ws, 'state/open-decisions.md'), mine)

    await runUpgrade(next, ['--root', ws])
    process.exitCode = 0
    assert.equal(await read(ws, 'state/open-decisions.md'), mine)
  })
})

// ── D-070: engine divergence is read before the swap and carried into the report ──
// Measured problem this decision fixes: `upgrade --force` reverted lib/+checks/
// without a trace and told the adopter "the engine swap was the whole upgrade".
// These tests prove the OLD engine's local edits are captured before renaming
// it aside — reading AFTER the swap would see the NEW engine's own files instead.
describe('D-070: engine manifest divergence in the upgrade report', () => {
  it('--dry-run names a locally modified engine file without touching anything', async () => {
    const { ws, next } = await realFixture()
    await writeManifest(path.join(ws, '.truss'))   // the manifest this workspace's engine shipped with
    const patched = path.join(ws, '.truss/lib/workspace.mjs')
    await fs.writeFile(patched, `${await fs.readFile(patched, 'utf8')}\n// locally patched for this test\n`)

    const res = await runUpgrade(next, ['--root', ws, '--dry-run'])
    process.exitCode = 0

    assert.ok(res.engineDivergence, 'a manifest was present — divergence must be reported, not null')
    assert.deepEqual(res.engineDivergence.modified, ['lib/workspace.mjs'])
    assert.equal(res.engineDivergence.missing.length, 0)
    assert.equal(res.engineDivergence.extra.length, 0)
    // --dry-run never renames .truss/ aside — the file the test patched is still there, untouched.
    assert.match(await fs.readFile(patched, 'utf8'), /locally patched for this test/)
  })

  it('a real run still reports the OLD engine\'s divergence, even though .truss/ now holds the NEW engine', async () => {
    const { ws, next } = await realFixture()
    await writeManifest(path.join(ws, '.truss'))
    const patched = path.join(ws, '.truss/lib/workspace.mjs')
    await fs.writeFile(patched, `${await fs.readFile(patched, 'utf8')}\n// locally patched for this test\n`)

    const r = await runUpgrade(next, ['--root', ws])
    process.exitCode = 0

    assert.deepEqual(r.engineDivergence.modified, ['lib/workspace.mjs'])
    // Proof the read really happened before the swap: the engine really did
    // swap (VERSION moved on) and the backup — the renamed-aside OLD engine —
    // still carries the patch the report above already knew about.
    assert.equal((await fs.readFile(path.join(ws, '.truss/VERSION'), 'utf8')).trim(), '0.0.2')
    assert.match(await fs.readFile(path.join(r.backup, 'lib/workspace.mjs'), 'utf8'), /locally patched for this test/)
  })

  it('reports "no manifest" rather than silence when the old engine shipped without one', async () => {
    const { ws, next } = await realFixture()   // realFixture never writes a manifest
    const res = await runUpgrade(next, ['--root', ws, '--dry-run'])
    process.exitCode = 0
    assert.equal(res.engineDivergence, null)
  })

  it('reports clean divergence when the engine matches its manifest untouched', async () => {
    const { ws, next } = await realFixture()
    await writeManifest(path.join(ws, '.truss'))
    const res = await runUpgrade(next, ['--root', ws, '--dry-run'])
    process.exitCode = 0
    assert.deepEqual(res.engineDivergence, { modified: [], missing: [], extra: [], unreadable: [] })
  })

  // An unreadable engine file used to escape verifyEngine as a raw EACCES and
  // abort the whole command — with none of the "nothing was changed" wording
  // every other failure path in upgrade.mjs guarantees. D-070 is reporting
  // only; it must never be able to stop an upgrade. chmod 000 does not bind
  // root, so this is meaningless in a root container — and on Windows,
  // fs.chmod never blocks reads at all, so it's meaningless there too.
  it('an unreadable engine file is reported, and never aborts the run',
    { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async () => {
      const { ws, next } = await realFixture()
      await writeManifest(path.join(ws, '.truss'))
      const victim = path.join(ws, '.truss/lib/workspace.mjs')
      await fs.chmod(victim, 0o000)
      let res
      try {
        res = await runUpgrade(next, ['--root', ws, '--dry-run'])
      } finally {
        await fs.chmod(victim, 0o644)
      }
      process.exitCode = 0
      assert.deepEqual(res.engineDivergence.unreadable, ['lib/workspace.mjs'])
      assert.deepEqual(res.engineDivergence.modified, [],
        'a file that could not be read is not known to have changed')
      assert.deepEqual(res.engineDivergence.missing, [])
    })
})

describe('prompts leave the engine (D-132)', () => {
  it('never overwrites a different prompt of the same name, and says where the engine copy stays', async () => {
    const { tmp, ws, next } = await fixture()
    await write(ws, '.truss/prompts/custom/clash.md', 'engine copy\n')
    await write(ws, '.truss/prompts/custom/prefs/subagents/full.md', '---\n---\nmy wording\n')
    await write(ws, 'prompts/clash.md', 'the project already has this\n')
    const logs = []
    const log = console.log
    console.log = (...args) => logs.push(args.join(' '))
    try { await runUpgrade(next, ['--root', ws]) } finally { console.log = log }
    process.exitCode = 0
    assert.equal(await read(ws, 'prompts/clash.md'), 'the project already has this\n')
    assert.equal(await read(ws, '.truss.bak-0.0.1/prompts/custom/clash.md'), 'engine copy\n')
    assert.equal(await exists(ws, 'prompts/prefs'), false, 'nothing reads pref overrides any more — they stay in the backup')
    assert.equal(await read(ws, '.truss.bak-0.0.1/prompts/custom/prefs/subagents/full.md'), '---\n---\nmy wording\n')
    const out = logs.join('\n')
    assert.match(out, /kept\s+prompts\/clash\.md already exists and differs/)
    assert.match(out, /not moved\s+1 preference override\(s\) under prefs\/ — `truss set` no longer reads them/)
    await fs.rm(tmp, { recursive: true, force: true })
  })
})

describe('upgrade report after review (D-132, D-128)', () => {
  const capture = async (fn) => {
    const logs = []
    const log = console.log
    console.log = (...args) => logs.push(args.join(' '))
    try { await fn() } finally { console.log = log }
    process.exitCode = 0
    return logs.join('\n')
  }

  it('the dry run names the prompts it would move and does not call them replaced engine files', async () => {
    const { tmp, ws, next } = await fixture()
    await writeManifest(path.join(ws, '.truss'))
    await write(ws, '.truss/prompts/custom/later.md', 'written after the manifest\n')
    const out = await capture(() => runUpgrade(next, ['--root', ws, '--dry-run']))
    assert.match(out, /Would move your prompts out of the engine/)
    assert.match(out, /would move\s+prompts\/later\.md/)
    assert.doesNotMatch(out, /prompts\/custom\/later\.md/, 'a prompt about to be moved is not an engine change to compare by hand')
    assert.equal(await exists(ws, 'prompts/later.md'), false, 'the dry run writes nothing')
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('a prompt that cannot be moved is reported, not a crash after the swap', async () => {
    const { tmp, ws, next } = await fixture()
    await write(ws, 'prompts', 'a FILE where the directory should go\n')
    await write(ws, '.truss/prompts/custom/a.md', 'mine\n')
    let exitCode = null
    const out = await capture(async () => {
      await runUpgrade(next, ['--root', ws])
      exitCode = process.exitCode
    })
    assert.match(out, /FAILED\s+prompts\/a\.md — .*the engine's copy stays in \.truss\.bak-0\.0\.1\/prompts\/custom\//)
    assert.match(out, /Next steps|need judgment/, 'the report is complete')
    assert.equal(exitCode, 3, 'needs attention (EXIT_NEEDS_ATTENTION)')
    assert.equal(await read(ws, '.truss.bak-0.0.1/prompts/custom/a.md'), 'mine\n')
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('a workspace with no selection file still hears about plugin groups and split groups', async () => {
    const { tmp, ws, next } = await fixture()
    for (const skill of ['superpowers-brainstorming', 'marketing-ads']) {
      await write(ws, `.truss/baseline/.claude/skills/${skill}/SKILL.md`, 'shipped\n')
      await write(ws, `.claude/skills/${skill}/SKILL.md`, 'shipped\n')
    }
    const out = await capture(() => runUpgrade(next, ['--root', ws]))
    assert.equal(await exists(ws, '.claude/skills/superpowers-brainstorming'), false)
    assert.match(out, /pending\s+superpowers\s+now a Claude Code plugin/)
    assert.match(out, /(split|gone)\s+marketing/)
    await fs.rm(tmp, { recursive: true, force: true })
  })
})

// ── D-134: Truss skills follow the release; the project's own skills are never touched ──
describe('upgrade and the project\'s own skills (D-134)', () => {
  /** A slop-only workspace on 0.0.1 and a next engine whose baseline is this one, edited by `edit`. */
  async function skillFixture(edit) {
    const ws = await makeRoot('truss-upgrade-own-')
    await runInit(ws, ['--name', 'Own', '--lang', 'English', '--skills', 'slop'])
    await fs.writeFile(path.join(ws, '.truss/VERSION'), '0.0.1\n')
    const next = await fs.mkdtemp(path.join(os.tmpdir(), 'truss-upgrade-own-next-'))
    await fs.cp(path.join(ENGINE_DIR, 'baseline'), path.join(next, '.truss/baseline'), { recursive: true })
    await fs.writeFile(path.join(next, '.truss/VERSION'), '0.0.2\n')
    await edit(path.join(next, '.truss/baseline/.claude/skills'))
    return { ws, next }
  }
  const run = async (next, ws, extra = []) => {
    const logs = []
    const log = console.log
    console.log = (...args) => logs.push(args.join(' '))
    // A run that needs attention sets exit code 3; that is its report, not a test failure.
    try { return { result: await runUpgrade(next, ['--root', ws, ...extra]), text: logs.join('\n') } } finally { console.log = log; process.exitCode = 0 }
  }

  it('adds, updates and removes Truss skills, and summarises them by skill', async () => {
    const { ws, next } = await skillFixture(async (skills) => {
      await fs.mkdir(path.join(skills, 'slop-new'), { recursive: true })
      await fs.writeFile(path.join(skills, 'slop-new/SKILL.md'), '---\nname: slop-new\ndescription: new\n---\nnew\n')
      await fs.appendFile(path.join(skills, 'slop-prose/SKILL.md'), '\nA new upstream line.\n')
      await fs.rm(path.join(skills, 'slop-humanizer'), { recursive: true })
    })
    const { text } = await run(next, ws)
    assert.equal(await exists(ws, '.claude/skills/slop-new/SKILL.md'), true)
    assert.match(await read(ws, '.claude/skills/slop-prose/SKILL.md'), /A new upstream line\./)
    assert.equal(await exists(ws, '.claude/skills/slop-humanizer'), false)
    assert.match(text, /skills you added yourself are never touched/)
    assert.match(text, /added\s+1 skill: slop-new/)
    assert.match(text, /updated\s+1 skill: slop-prose/)
    assert.match(text, /removed\s+1 skill: slop-humanizer/)
  })

  it('never reads or writes a skill the project added, even one the release then ships under the same name', async () => {
    const { ws, next } = await skillFixture(async (skills) => {
      await fs.mkdir(path.join(skills, 'slop-mine/references'), { recursive: true })
      await fs.writeFile(path.join(skills, 'slop-mine/SKILL.md'), 'the release\'s version\n')
      await fs.writeFile(path.join(skills, 'slop-mine/references/extra.md'), 'a file the project does not have\n')
    })
    await write(ws, '.claude/skills/my-own/SKILL.md', 'mine\n')
    await write(ws, '.claude/skills/slop-mine/SKILL.md', 'mine too\n')
    const { result } = await run(next, ws, ['--force'])
    assert.equal(await read(ws, '.claude/skills/my-own/SKILL.md'), 'mine\n')
    assert.equal(await read(ws, '.claude/skills/slop-mine/SKILL.md'), 'mine too\n', 'a name collision is reported, not overwritten')
    assert.equal(await exists(ws, '.claude/skills/slop-mine/references/extra.md'), false, 'no Truss file is mixed into the folder')
    assert.equal(result.plan.some(p => p.rel.startsWith('.claude/skills/my-own')), false)
  })

  it('keeps a dropped Truss skill whole when its folder holds a file of the project\'s own', async () => {
    const { ws, next } = await skillFixture(async (skills) => {
      await fs.rm(path.join(skills, 'slop-humanizer'), { recursive: true })
    })
    await write(ws, '.claude/skills/slop-humanizer/my-notes.md', 'notes\n')
    const { result } = await run(next, ws, ['--force'])
    assert.equal(await exists(ws, '.claude/skills/slop-humanizer/SKILL.md'), true)
    assert.equal(await read(ws, '.claude/skills/slop-humanizer/my-notes.md'), 'notes\n')
    assert.match(result.plan.find(p => p.rel === '.claude/skills/slop-humanizer/SKILL.md').note, /file of your own \(my-notes\.md\)/)
  })

  it('lets OS junk not keep a dropped skill alive', async () => {
    const { ws, next } = await skillFixture(async (skills) => { await fs.rm(path.join(skills, 'slop-humanizer'), { recursive: true }) })
    await write(ws, '.claude/skills/slop-humanizer/.DS_Store', 'junk')
    await run(next, ws, ['--force'])
    assert.equal(await exists(ws, '.claude/skills/slop-humanizer/SKILL.md'), false)
  })

  it('adds no file to a skill whose SKILL.md the project deleted, and calls an existing skill that gains a file updated', async () => {
    const { ws, next } = await skillFixture(async (skills) => {
      await fs.writeFile(path.join(skills, 'slop-humanizer/NEW.md'), 'new file\n')
      await fs.mkdir(path.join(skills, 'slop-prose/references'), { recursive: true })
      await fs.writeFile(path.join(skills, 'slop-prose/references/NEW.md'), 'new file\n')
    })
    await fs.rm(path.join(ws, '.claude/skills/slop-humanizer/SKILL.md'))
    const { text } = await run(next, ws, ['--force'])
    assert.equal(await exists(ws, '.claude/skills/slop-humanizer/NEW.md'), false)
    assert.equal(await exists(ws, '.claude/skills/slop-prose/references/NEW.md'), true)
    assert.match(text, /updated\s+1 skill: slop-prose/)
    assert.doesNotMatch(text, /added\s+\d+ skills?:/)
  })

  it('names the groups that arrived after the old engine, and installs none of them', async () => {
    const { ws, next } = await skillFixture(async () => {})
    const { text } = await run(next, ws)
    assert.match(text, /New skill groups in this version/)
    for (const group of ['diagrams', 'taste', 'uiux']) assert.match(text, new RegExp(`new\\s+${group}\\s`))
    assert.equal(await exists(ws, '.claude/skills/diagrams-archify'), false)
    assert.equal(await exists(ws, '.claude/settings.json'), false)

    const { ws: current, next: next2 } = await skillFixture(async () => {})
    await fs.writeFile(path.join(current, '.truss/VERSION'), '1.6.0\n')
    assert.doesNotMatch((await run(next2, current, ['--force'])).text, /New skill groups/, 'nothing is new to a 1.6.0 workspace')
  })
})
