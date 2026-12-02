import fs from 'node:fs/promises'
import path from 'node:path'

import { DECISION_FILE_RE, SOURCE_REL, parseDecisionEntries, parseDecisionSource, readDecisionSource } from './decisions-index.mjs'
import { DECISION_ARCHIVE, decisionArchivePointer, detachedDecisionBody, missingDetachedFields } from './decisions-archive.mjs'
import { splitLines } from './md.mjs'

const ID = /^D-\d{3}$/i
const TEXT_LIMIT = 200
const REPLACEMENT_LIMIT = 3
const STOP_WORDS = new Set(('a an and are as at be by can do does for from how i in is it of on or should that the '
  + 'this to was what when where which who why will with would als am auf aus bei das dass dem den der des die ein '
  + 'eine einem einen einer es für hat im ist kann mit nach noch oder seit sind soll und vom von vor warum was '
  + 'welcher wenn werden wie wird wo zu zum zur').split(' '))

const normalize = text => text.normalize('NFKC').toLowerCase()
const words = text => new Set(text.match(/[\p{L}\p{N}]+/gu) ?? [])

export async function readEntries(root) {
  const source = await readDecisionSource(root)
  const active = source ? parseDecisionSource(source, { includeBody: true }) : []
  const entries = new Map(active.map(entry => [entry.id, entry]))
  const names = await fs.readdir(path.join(root, DECISION_ARCHIVE)).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const name of names.sort()) {
    const id = DECISION_FILE_RE.exec(name)?.[1]
    if (!id) continue
    const rel = `${DECISION_ARCHIVE}/${name}`
    const existing = entries.get(id)
    if (existing && !decisionArchivePointer(id, existing.rel, existing.body)?.valid) continue
    const content = await fs.readFile(path.join(root, rel), 'utf8')
    const lines = splitLines(content)
    if (existing) {
      const archiveBody = detachedDecisionBody(lines, id)
      if (archiveBody && !missingDetachedFields(archiveBody).length) {
        entries.set(id, { ...existing, archiveBody, archiveRel: rel })
      }
    } else {
      const archived = parseDecisionEntries(lines, { includeBody: true })
      const detached = detachedDecisionBody(lines, id, true)
      if (archived.length === 1 && archived[0].id === id && detached !== null) {
        entries.set(id, { ...archived[0], rel, archived: true, archiveBody: detached })
      }
    }
  }
  return entries
}

function searchTerms(query) {
  const text = normalize(query)
  const tokens = [...words(text)].filter(word => word.length > 1 && !STOP_WORDS.has(word))
  const found = text.match(/[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)+|--[\w-]+|\b[a-z]+-\d{2,}\b/gu) ?? []
  const identifiers = [...new Set(found)].map(id => {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const adjacent = '[\\p{L}\\p{N}_-]'
    return { id, pattern: new RegExp(`(?<!${adjacent})${escaped}(?!${adjacent})`, 'u') }
  })
  return { text, tokens, identifiers }
}

function rank(entry, { text, tokens, identifiers }) {
  const lines = [`${entry.id} ${entry.title}`, ...entry.body, ...(entry.archiveBody ?? [])]
  const coverage = new Set()
  const identifierHits = new Set()
  let best = 0
  let snippet
  for (const [index, line] of lines.entries()) {
    const normalized = normalize(line)
    const lineWords = words(normalized)
    const matchedWords = tokens.filter(token => lineWords.has(token))
    const matchedIds = identifiers.filter(({ pattern }) => pattern.test(normalized))
    for (const word of matchedWords) coverage.add(word)
    for (const { id } of matchedIds) identifierHits.add(id)

    const literal = normalized.indexOf(text)
    const weight = index === 0 ? 4 : line.startsWith('Decision:') ? 3 : 1
    const score = weight * matchedWords.length + 8 * matchedIds.length + Number(literal >= 0)
    if (score <= best) continue
    best = score
    const start = matchedIds[0] ? normalized.search(matchedIds[0].pattern)
      : matchedWords[0] ? normalized.indexOf(matchedWords[0]) : literal
    snippet = index === 0 ? undefined : excerpt(line, start)
  }
  const ownId = identifiers.some(({ id }) => id === normalize(entry.id))
  return { entry, score: best + 3 * coverage.size + 8 * identifierHits.size + 32 * Number(ownId), snippet }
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

export function replacementLinks(entries) {
  const links = new Map()
  for (const entry of entries.values()) {
    for (const line of entry.body) {
      const field = /^(Supersedes|Superseded-by):\s*(.*)$/.exec(line)
      if (!field) continue
      for (const reference of splitReferences(field[2])) {
        const target = /^(D-\d{3})\b\s*(.*)$/.exec(reference)
        if (!target) continue
        const [from, to] = field[1] === 'Supersedes' ? [target[1], entry.id] : [entry.id, target[1]]
        if (!links.has(from)) links.set(from, new Map())
        const successors = links.get(from)
        if (!successors.has(to)) successors.set(to, new Map())
        if (target[2]) successors.get(to).set(entry.id, target[2])
      }
    }
  }
  return links
}

export async function findCandidates(root, query, limit) {
  const entries = await readEntries(root)
  const terms = searchTerms(query)
  return [...entries.values()]
    .map(entry => rank(entry, terms))
    .filter(match => match.score > 0)
    .sort((a, b) => b.score - a.score || Number(Boolean(a.entry.archived)) - Number(Boolean(b.entry.archived))
      || a.entry.id.localeCompare(b.entry.id))
    .slice(0, limit)
    .map(match => ({ id: match.entry.id, rel: match.entry.rel, title: match.entry.title }))
}

function replacements(id, links) {
  const seen = new Set([id])
  const pending = [id]
  const result = []
  for (const from of pending) {
    for (const [to, scopes] of links.get(from) ?? []) {
      if (seen.has(to)) continue
      if (result.length === REPLACEMENT_LIMIT) return { result, truncated: true }
      seen.add(to)
      pending.push(to)
      result.push({ from, to, scopes })
    }
  }
  return { result, truncated: false }
}

function excerpt(value, position = 0) {
  const text = value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ')
  if (text.length <= TEXT_LIMIT) return text
  const start = Math.max(0, position - 35)
  const end = start + TEXT_LIMIT
  return `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

const location = entry => entry.rel === SOURCE_REL ? `${entry.id} in ${entry.rel}` : entry.rel

export async function runDecisionFind(root, args) {
  const [sub, query, flag, count, ...extra] = args
  const limit = flag && /^\d+$/.test(count ?? '') ? Number(count) : flag ? NaN : 10
  if (sub !== 'find' || !query?.trim() || (flag && flag !== '--limit') || extra.length
      || !Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw new Error('Usage: truss decisions find <query> [--limit 1–25]')
  }

  const entries = await readEntries(root)
  const exact = ID.test(query.trim())
  const terms = searchTerms(query.trim())
  const matches = exact
    ? [...entries.values()].filter(entry => entry.id === terms.text.toUpperCase()).map(entry => ({ entry }))
    : [...entries.values()].map(entry => rank(entry, terms)).filter(match => match.score > 0)
      .sort((a, b) => b.score - a.score || Number(Boolean(a.entry.archived)) - Number(Boolean(b.entry.archived))
        || a.entry.id.localeCompare(b.entry.id))

  const links = replacementLinks(entries)
  for (const { entry, snippet } of matches.slice(0, limit)) {
    const status = [entry.archived && 'archived', entry.superseded && `superseded by ${entry.superseded}`,
      entry.challenged && `challenged by ${entry.challenged}`].filter(Boolean)
    console.log(`${location(entry)} — ${excerpt(entry.title)}${status.length ? ` (${excerpt(status.join(' · '))})` : ''}`)
    if (entry.archiveRel) console.log(`  Archived body: ${entry.archiveRel}`)
    if (snippet) console.log(`  ${snippet}`)
    const { result, truncated } = replacements(entry.id, links)
    for (const { from, to, scopes } of result) {
      const replacement = entries.get(to)
      const target = replacement ? `${location(replacement)} — ${excerpt(replacement.title)}` : `${to} (source unavailable)`
      const scope = scopes.get(from) ?? scopes.get(to)
      console.log(`  ${from} superseded by ${target}${scope ? ` ${excerpt(scope)}` : ''}`)
      const otherScope = scopes.get(to)
      if (otherScope && otherScope !== scope) console.log(`    Scope in ${to}: ${excerpt(otherScope)}`)
    }
    if (truncated) console.log(`  More replacements exist. Look up a listed ID to continue.`)
  }
  console.log(`Showing ${Math.min(matches.length, limit)} of ${matches.length} decisions.`)
}
