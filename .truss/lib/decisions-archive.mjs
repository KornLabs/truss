import path from 'node:path'

import { ignoredLines } from './md.mjs'

export const DECISION_ARCHIVE = 'archive/decisions'
export const archivedDecisionPath = id => `${DECISION_ARCHIVE}/${id}.md`
export const archivedDecisionId = rel => /^archive\/decisions\/(D-\d{3})\.md$/.exec(rel)?.[1]

const detachedHeading = /^## Body of (D-\d{3})(?=[: \t]|$)/
const legacyArchiveField = /^[ \t]*(?:Rationale|Why|Consequences):[ \t]*(?:archiviert in|archived (?:in|at))\b/i
const legacyPointer = /^[ \t]*(?:Rationale|Why|Consequences):[ \t]*(?:archiviert in|archived (?:in|at))[ \t]+`(archive\/decisions\/D-\d{3}\.md)`(?:[ \t]*[.;].*)?[ \t]*$/i
const archiveFields = [['Rationale', 'Why'], ['Consequences']]

export function decisionArchivePointer(id, rel, body) {
  const expected = archivedDecisionPath(id)
  const fields = body.filter(line => /^[ \t]*Archive:/i.test(line))
  const legacy = body.filter(line => legacyArchiveField.test(line))
  if (!fields.length && !legacy.length) return null

  const href = path.posix.relative(path.posix.dirname(rel), expected)
  const link = /^[ \t]*Archive:[ \t]*\[[^\]]+\]\(([^)]+)\)[ \t]*$/i.exec(fields[0] ?? '')
  const valid = fields.length <= 1 && (!fields.length || link?.[1] === href)
    && legacy.every(line => legacyPointer.exec(line)?.[1] === expected)
  return { expected, href, valid, linkLine: fields[0] }
}

export function detachedDecisionBody(lines, id, whole = false) {
  const ignored = ignoredLines(lines)
  const visible = lines.filter((_, index) => !ignored.has(index))
  const headings = visible.filter(line => detachedHeading.test(line) || /^##[ \t]+D-\d{3}\b/.test(line))
  if (whole) {
    const canonical = /^##[ \t]+(D-\d{3})\b/.exec(headings.shift() ?? '')?.[1]
    if (canonical !== id) return null
    if (!headings.length) return undefined
  }
  if (headings.length !== 1 || detachedHeading.exec(headings[0])?.[1] !== id) return null

  const start = visible.indexOf(headings[0]) + 1
  const end = visible.findIndex((line, index) => index >= start && /^#{1,2}[ \t]/.test(line))
  return visible.slice(start, end < 0 ? undefined : end)
}

export function hasDecisionFieldText(body, names) {
  const field = new RegExp(`^[ \\t]*(?:${names.join('|')}):[ \\t]*(.*)$`, 'i')
  return body.some((line, index) => {
    const match = field.exec(line)
    if (!match || legacyArchiveField.test(line)) return false
    if (match[1].trim()) return true
    const continuation = body.slice(index + 1).find(next => next.trim())
    return /^(?:[ \t]+\S|(?:[-+*]|\d+[.)])[ \t]+\S)/.test(continuation ?? '')
      && !/^[ \t]+[\w-]+:/.test(continuation)
  })
}

export function missingDetachedFields(body) {
  return archiveFields.filter(names => !hasDecisionFieldText(body, names)).map(([name]) => name)
}
