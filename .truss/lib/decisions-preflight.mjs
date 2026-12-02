import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { readEntries, findCandidates, replacementLinks } from './decisions-search.mjs'
import { decisionArchivePointer } from './decisions-archive.mjs'
import { wordCount, toTokens } from './context-budget.mjs'
import { splitLines } from './md.mjs'
import { MAP_SKIP_DIRS, MAP_SKIP_PATHS, MAP_SKIP_FILES } from './commands/map.mjs'

const STEP_ID_RE = /^[a-z0-9][a-z0-9-]*$/
const MARKER_RE = /^<!--\s*truss:\s*step\s+([a-z0-9][a-z0-9-]*)\s+binds\s+((?:D-\d{3}\s+)*D-\d{3})(?:\s+paths\s+(.+?))?(?:\s+covered\s+(\d{4}-\d{2}-\d{2})\s+([0-9a-f]{16}))?\s*-->\s*$/
const COVERED_RE = /\s+covered \d{4}-\d{2}-\d{2} [0-9a-f]{16}/
const SOURCE_BUDGET = 5
const TOKEN_BUDGET = 2500
const USAGE_PREFLIGHT = 'Usage: truss decisions preflight --action <step-id> [--path <p>...] [--decision] [--json]'

const bareMarker = line => line.replace(COVERED_RE, '').replace(/\s*-->\s*$/, '').trim()

const sha16 = text => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)

function parseMarker(line) {
  const match = MARKER_RE.exec(line)
  if (!match) return null
  return {
    stepId: match[1],
    bound: match[2].trim().split(/\s+/),
    paths: match[3] ? match[3].trim().split(/\s+/) : [],
    covered: match[4] ? { date: match[4], fingerprint: match[5] } : null,
  }
}

export async function findMarkers(root, { skipUnreadable = false } = {}) {
  const markers = []
  const walk = async dirRel => {
    const abs = path.join(root, dirRel)
    let entries
    try { entries = await fs.readdir(abs, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue
        if (MAP_SKIP_DIRS.has(entry.name)) continue
        if (MAP_SKIP_PATHS.has(rel)) continue
        await walk(rel)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      if (MAP_SKIP_FILES.has(entry.name.toLowerCase())) continue
      let content
      try {
        content = await fs.readFile(path.join(root, rel), 'utf8')
      } catch (err) {
        if (skipUnreadable && ['EACCES', 'EPERM'].includes(err?.code)) continue
        throw err
      }
      for (const [index, line] of splitLines(content).entries()) {
        const marker = parseMarker(line)
        if (marker) markers.push({ ...marker, rel, line, lineNumber: index + 1 })
      }
    }
  }
  await walk('')
  return markers
}

function entryHash(entry) {
  return sha16([entry.title, ...entry.body, ...(entry.archiveBody ?? [])].join('\n'))
}

function fingerprintFrom(entries, marker) {
  const parts = [...entries.keys()].sort().map(id => `${id}\t${entryHash(entries.get(id))}`)
  parts.push(`step\t${bareMarker(marker.line)}`)
  return sha16(parts.join('\n'))
}

async function currentFingerprint(root, marker) {
  return fingerprintFrom(await readEntries(root), marker)
}

export async function stepCoverage(root) {
  const markers = await findMarkers(root, { skipUnreadable: true })
  if (markers.length === 0) return []
  const entries = await readEntries(root)
  return markers.map(marker => {
    let status = 'missing'
    if (marker.covered) status = marker.covered.fingerprint === fingerprintFrom(entries, marker) ? 'current' : 'stale'
    return { stepId: marker.stepId, rel: marker.rel, lineNumber: marker.lineNumber, status }
  })
}

function pathCovered(target, prefixes) {
  return prefixes.some(prefix => prefix.endsWith('/') ? target.startsWith(prefix) : target === prefix)
}

function sourceTokens(entry) {
  return toTokens(wordCount([entry.title, ...entry.body, ...(entry.archiveBody ?? [])].join('\n')))
}

function splitReferences(value) {
  let depth = 0
  let start = 0
  const references = []
  for (const { 0: char, index } of value.matchAll(/[()]|[,;](?=\s*D-\d{3}\b)/g)) {
    if (char === '(') depth++
    if (char === ')' && depth > 0) depth--
    if ((char !== ',' && char !== ';') || depth !== 0) continue
    references.push(value.slice(start, index))
    start = index + 1
  }
  return [...references, value.slice(start)].map(part => part.trim())
}

function buildSources(entries, bound, links) {
  const sources = []
  const seen = new Set()
  const add = (id, reason) => {
    if (seen.has(id)) return
    seen.add(id)
    const entry = entries.get(id)
    if (!entry) return
    sources.push({
      id,
      path: entry.rel,
      ...(entry.archiveRel ? { archivePath: entry.archiveRel } : {}),
      reason,
      tokens: sourceTokens(entry),
    })
  }
  for (const id of bound) add(id, 'bound')
  for (const id of bound) {
    const entry = entries.get(id)
    if (!entry?.superseded) continue
    for (const to of links.get(id)?.keys() ?? []) add(to, 'successor')
  }
  for (const id of bound) {
    const entry = entries.get(id)
    if (!entry) continue
    for (const line of entry.body) {
      const field = /^(Supersedes):\s*(.*)$/.exec(line)
      if (!field) continue
      for (const reference of splitReferences(field[2])) {
        const target = /^(D-\d{3})\b\s*(.*)$/.exec(reference)
        if (!target) continue
        if (target[2]) add(target[1], 'partially_superseded')
      }
    }
  }
  return sources
}

async function evaluate(root, stepId, targets, withDecision) {
  const entries = await readEntries(root)
  const markers = (await findMarkers(root)).filter(marker => marker.stepId === stepId)
  const reasons = []
  let mode = 'advisory'
  const elevate = level => {
    const order = { advisory: 0, full_review_required: 1, blocked: 2 }
    if (order[level] > order[mode]) mode = level
  }

  let coverage = { status: 'none', fingerprint: null, recorded: null }
  let sources = []
  let estimatedTokens = 0

  if (markers.length === 0) {
    reasons.push('unknown_step')
    elevate('full_review_required')
  } else if (markers.length > 1) {
    reasons.push('duplicate_step')
    elevate('blocked')
  }

  if (markers.length >= 1) {
    const marker = markers[0]
    const { bound, paths } = marker
    const links = replacementLinks(entries)
    sources = buildSources(entries, bound, links)
    estimatedTokens = sources.reduce((sum, source) => sum + source.tokens, 0)

    for (const id of bound) {
      if (!entries.has(id)) {
        reasons.push(`missing_source:${id}`)
        elevate('blocked')
      }
    }
    for (const id of [...new Set(sources.map(source => source.id))]) {
      const entry = entries.get(id)
      if (!entry) continue
      const pointer = decisionArchivePointer(id, entry.rel, entry.body)
      if (pointer && !entry.archiveBody) {
        reasons.push(`missing_archive_body:${id}`)
        elevate('blocked')
      }
      if (entry.challenged) {
        reasons.push(`challenged:${id}`)
        elevate('full_review_required')
      }
    }
    for (const target of targets) {
      if (paths.length && !pathCovered(target, paths)) {
        reasons.push(`path_outside_step:${target}`)
        elevate('full_review_required')
      }
    }
    const fingerprint = await currentFingerprint(root, marker)
    if (!marker.covered) {
      coverage = { status: 'missing', fingerprint, recorded: null }
      reasons.push('coverage_missing')
      elevate('full_review_required')
    } else if (marker.covered.fingerprint !== fingerprint) {
      coverage = { status: 'stale', fingerprint, recorded: marker.covered.fingerprint }
      reasons.push('coverage_stale')
      elevate('full_review_required')
    } else {
      coverage = { status: 'current', fingerprint, recorded: marker.covered.fingerprint }
    }
    if (sources.length > SOURCE_BUDGET || estimatedTokens > TOKEN_BUDGET) {
      reasons.push('budget_exceeded')
      elevate('full_review_required')
    }
  }

  const sourceIds = new Set(sources.map(source => source.id))
  const candidates = (await findCandidates(root, [stepId, ...targets].join(' '), 3))
    .filter(candidate => !sourceIds.has(candidate.id))

  return {
    mode,
    action: stepId,
    targets,
    sources,
    candidates,
    reasons,
    estimatedTokens,
    coverage,
    ...(withDecision ? { notice: 'Decision proposals still require reading all active decision bodies (AGENTS.md).' } : {}),
  }
}

export async function runDecisionPreflight(root, args) {
  let action = null
  const targets = []
  let withDecision = false
  let withJson = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--action') {
      action = args[++i]
    } else if (arg === '--path') {
      targets.push(args[++i])
    } else if (arg === '--decision') {
      withDecision = true
    } else if (arg === '--json') {
      withJson = true
    } else {
      throw new Error(USAGE_PREFLIGHT)
    }
  }
  if (!action?.trim() || !STEP_ID_RE.test(action)) throw new Error(USAGE_PREFLIGHT)

  const result = await evaluate(root, action, targets, withDecision)
  if (withJson) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  console.log(`mode: ${result.mode}`)
  for (const source of result.sources) {
    const archive = source.archivePath ? ` + ${source.archivePath}` : ''
    console.log(`${source.id} ${source.path}${archive} (${source.reason}, ${source.tokens} tokens)`)
  }
  for (const reason of result.reasons) console.log(`reason: ${reason}`)
  for (const candidate of result.candidates) {
    console.log(`candidate: ${candidate.id} in ${candidate.rel} — ${candidate.title}`)
  }
  if (result.notice) console.log(`notice: ${result.notice}`)
}

export async function runDecisionCertify(root, args) {
  const [stepId, ...extra] = args
  if (!stepId?.trim() || !STEP_ID_RE.test(stepId) || extra.length) {
    throw new Error('Usage: truss decisions certify <step-id>')
  }
  const markers = await findMarkers(root)
  const matching = markers.filter(marker => marker.stepId === stepId)
  if (matching.length === 0) throw new Error(`Unknown step: ${stepId}`)
  if (matching.length > 1) throw new Error(`Duplicate step: ${stepId}`)
  const marker = matching[0]
  const fingerprint = await currentFingerprint(root, marker)
  const date = new Date().toISOString().slice(0, 10)
  const line = `${bareMarker(marker.line)} covered ${date} ${fingerprint} -->`
  const content = await fs.readFile(path.join(root, marker.rel), 'utf8')
  const next = content.replace(marker.line, line)
  await fs.writeFile(path.join(root, marker.rel), next)
  console.log(`certified ${stepId} ${fingerprint}`)
}
