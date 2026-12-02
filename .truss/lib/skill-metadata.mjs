import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parseFrontmatter, splitLines } from './md.mjs'

function scalar(value = '') {
  const trimmed = value.trim().replace(/^[>|][-+]?\s*\n/, '')
  const unquoted = trimmed.replace(/^(["'])([\s\S]*)\1$/, '$2')
  return unquoted.replace(/\s+/g, ' ').trim()
}

export function skillMetadata(text) {
  const { data } = parseFrontmatter(splitLines((text ?? '').replace(/^\uFEFF/, '')))
  return {
    name: scalar(data.name),
    description: scalar(data.description),
    whenToUse: scalar(data.when_to_use),
    manualOnly: /^true(?:\s*#.*)?$/.test(data['disable-model-invocation']?.trim() ?? ''),
    upstreamDescriptionHash: data.metadata?.match(/^truss-upstream-description-sha256: ([0-9a-f]{64})$/m)?.[1] ?? null,
  }
}

export function descriptionHash(description) {
  return createHash('sha256').update(description).digest('hex')
}

export function visibleSkillMetadata(text, directoryName) {
  const skill = skillMetadata(text)
  return skill.manualOnly ? '' : [skill.name || directoryName, skill.description, skill.whenToUse].filter(Boolean).join(' ')
}

export async function visibleTrussSkills(root, baseline = path.join(root, '.truss', 'baseline')) {
  const skills = '.claude/skills'
  const dirs = dir => fs.readdir(path.join(dir, skills), { withFileTypes: true })
    .catch(error => { if (error.code === 'ENOENT') return []; throw error })
  const [shipped, installed] = await Promise.all([dirs(baseline), dirs(root)])
  const names = new Set(shipped.filter(entry => entry.isDirectory()).map(entry => entry.name))
  const visible = []
  for (const entry of installed) {
    if (!entry.isDirectory() || !names.has(entry.name)) continue
    const rel = `${skills}/${entry.name}/SKILL.md`
    const text = await fs.readFile(path.join(root, rel), 'utf8')
      .catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (text === null) continue
    const metadata = visibleSkillMetadata(text, entry.name)
    if (metadata) visible.push({ rel, metadata })
  }
  return visible.sort((a, b) => a.rel.localeCompare(b.rel))
}
