/**
 * Skill discovery and catalog formatting for mcph.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { HarnessError } from '../errors.ts'
import { atomicWriteFile } from '../fs/textio.ts'
import { foldPath } from '../platform.ts'

export interface SkillEntry {
  readonly name: string
  readonly description: string
  readonly sourcePath: string
  /** Shipped with the current project (.agents/skills) rather than installed for the user. */
  readonly workspace?: boolean
}

function parseYamlFrontmatter(content: string): {
  readonly name?: string
  readonly description?: string
} {
  const trimmed = content.trim()
  if (!trimmed.startsWith('---')) {
    return {}
  }
  const endIdx = trimmed.indexOf('---', 3)
  if (endIdx === -1) {
    return {}
  }
  const fmBlock = trimmed.slice(3, endIdx)
  const lines = fmBlock.split(/\r?\n/)

  let name: string | undefined
  let description: string | undefined
  let currentKey: string | undefined
  let blockScalarType: '|' | '>' | undefined
  let blockLines: string[] = []

  const flushBlock = () => {
    if (currentKey === 'name' && blockLines.length > 0) {
      name =
        blockScalarType === '|'
          ? blockLines.join('\n')
          : blockLines.join(' ').replace(/\s+/g, ' ').trim()
    } else if (currentKey === 'description' && blockLines.length > 0) {
      description =
        blockScalarType === '|'
          ? blockLines.join('\n')
          : blockLines.join(' ').replace(/\s+/g, ' ').trim()
    }
    blockLines = []
    blockScalarType = undefined
    currentKey = undefined
  }

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (!line.trim()) {
      if (currentKey && (blockScalarType === '|' || blockScalarType === '>')) {
        blockLines.push('')
      }
      continue
    }

    if (currentKey && (blockScalarType === '|' || blockScalarType === '>')) {
      if (rawLine.startsWith('  ') || rawLine.startsWith('\t')) {
        blockLines.push(rawLine.replace(/^[ \t]{1,2}/, ''))
        continue
      } else {
        flushBlock()
      }
    }

    const colonIdx = line.indexOf(':')
    if (colonIdx !== -1 && !line.startsWith(' ')) {
      flushBlock()
      const key = line.slice(0, colonIdx).trim().toLowerCase()
      const valPart = line.slice(colonIdx + 1).trim()
      if (key === 'name' || key === 'description') {
        currentKey = key
        if (valPart === '|' || valPart === '>' || valPart === '|-' || valPart === '>-') {
          blockScalarType = valPart[0] as '|' | '>'
        } else if (valPart) {
          let cleaned = valPart
          if (
            (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
            (cleaned.startsWith("'") && cleaned.endsWith("'"))
          ) {
            cleaned = cleaned.slice(1, -1)
          }
          if (key === 'name') name = cleaned
          if (key === 'description') description = cleaned
          currentKey = undefined
        }
      }
    }
  }
  flushBlock()

  return { name, description }
}

const OTHER_HARNESS_TOOL_RE = /\bmcp__[a-z0-9_-]+__[a-z0-9_]+/i

function walkSkillsDir(
  dir: string,
  currentDepth: number,
  results: SkillEntry[],
  seenNames: Set<string>,
): void {
  if (currentDepth > 4 || !existsSync(dir)) {
    return
  }
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue
        walkSkillsDir(fullPath, currentDepth + 1, results, seenNames)
      } else if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') {
        try {
          const content = readFileSync(fullPath, 'utf8')
          if (OTHER_HARNESS_TOOL_RE.test(content)) continue
          const { name, description } = parseYamlFrontmatter(content)
          if (name && description) {
            if (!seenNames.has(name)) {
              seenNames.add(name)
              results.push({ name, description, sourcePath: fullPath })
            }
          }
        } catch {}
      }
    }
  } catch {}
}

/**
 * Discovers available agent skills from workspace, profile, and Antigravity plugin directories.
 */
export function discoverSkills(extraDirs?: readonly string[], cwd?: string): readonly SkillEntry[] {
  const profile = process.env.USERPROFILE ?? os.homedir()
  const workspaceSkillsDir = cwd ? join(resolve(cwd), '.agents', 'skills') : undefined
  const localSkillsDir = join(process.cwd(), 'skills')
  const defaultDirs: string[] = [
    ...(workspaceSkillsDir ? [workspaceSkillsDir] : []),
    localSkillsDir,
    join(profile, '.agents', 'skills'),
    join(profile, '.gemini', 'config', 'skills'),
    join(profile, '.gemini', 'config', 'plugins'),
    join(profile, '.claude', 'skills'),
    join(profile, '.codex', 'skills'),
  ]

  const allDirs = [...(extraDirs ?? []), ...defaultDirs]
  const results: SkillEntry[] = []
  const seenNames = new Set<string>()

  for (const d of allDirs) {
    if (d) {
      walkSkillsDir(resolve(d), 1, results, seenNames)
    }
  }

  return results.map((s) =>
    workspaceSkillsDir && foldPath(s.sourcePath).startsWith(foldPath(workspaceSkillsDir))
      ? { ...s, workspace: true }
      : s,
  )
}

const FEATURED_SKILL_LIMIT = 15
const FEATURED_DESC_CHARS = 60
const GENERAL_USE_TERMS =
  /(review|debug|test|plan|refactor|security|document|commit|research|lint|deploy|browser|git|fix|code)/gi

function shortSkillDescription(description: string): string {
  const clean = description.replace(/\s+/g, ' ').trim()
  return clean.length > FEATURED_DESC_CHARS
    ? `${clean.slice(0, FEATURED_DESC_CHARS - 3)}...`
    : clean
}

/**
 * Formats a compact skills catalog bounded by maxChars. A header explains how to load a skill on demand.
 * Up to FEATURED_SKILL_LIMIT skills with the most general-use keyword hits get a short description line;
 * the rest are listed by name only. Names that do not fit are counted in the trailing "+N more" note.
 */
export function formatSkillsInstructions(skills: readonly SkillEntry[], maxChars = 1800): string {
  if (skills.length === 0) {
    return ''
  }
  const baseHeader =
    'Skills: load a skill\'s full instructions on demand with workflow(action="load_skill", skill="<name>").'
  const fullHeader = `${baseHeader} Before building, call workflow(action="find_skills", query=<the task>) and load the top matches.`

  const ranked = skills
    .map((skill, index) => ({
      skill,
      index,
      score: (`${skill.name} ${skill.description}`.match(GENERAL_USE_TERMS) ?? []).length,
    }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, FEATURED_SKILL_LIMIT)
  const featuredNames = new Set(ranked.map((r) => r.skill.name))
  const featured = skills.filter((s) => featuredNames.has(s.name))
  const rest = skills.filter((s) => !featuredNames.has(s.name))
  const ordered = [...featured, ...rest]

  const render = (shown: number, header: string): string => {
    const lines = [header]
    for (const s of ordered.slice(0, Math.min(shown, featured.length))) {
      lines.push(`- ${s.name}: ${shortSkillDescription(s.description)}`)
    }
    const names = ordered.slice(featured.length, shown).map((s) => s.name)
    if (names.length > 0) {
      lines.push(`Also: ${names.join(', ')}`)
    }
    const omitted = skills.length - shown
    if (omitted > 0) {
      lines.push(`(+${omitted} more: workflow(action="status") or load_skill)`)
    }
    return lines.join('\n')
  }

  for (const header of [fullHeader, baseHeader]) {
    for (let shown = skills.length; shown >= 0; shown--) {
      const text = render(shown, header)
      if (text.length <= maxChars) {
        return text
      }
    }
  }
  return ''
}

const SEARCH_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'at',
  'by',
  'for',
  'from',
  'with',
  'as',
  'my',
  'your',
  'our',
  'i',
  'we',
  'it',
  'is',
  'be',
  'this',
  'that',
  'please',
  'want',
  'need',
  'make',
  'create',
  'good',
  'new',
  'use',
  'using',
])
const SEARCH_SYNONYMS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\b(ui|ux)\b/, ['ui', 'ux', 'design', 'web', 'frontend', 'css', 'accessibility']],
  [/\bweb app\b/, ['web', 'frontend', 'html', 'css']],
  [/\b(api|backend)\b/, ['api', 'server', 'rest']],
  [/\btest(s|ing)?\b/, ['testing', 'qa']],
  [/\bgame\b/, ['game', 'canvas']],
  [/\bdocs?\b/, ['documentation', 'writing']],
  [/\b(data|dataset|csv|analy[sz]\w*)\b/, ['data', 'analysis', 'visualization', 'chart']],
  [/\b(cli|command[- ]line|terminal)\b/, ['cli', 'terminal', 'command']],
  [/\b(desktop|gui|windows app)\b/, ['desktop', 'gui', 'windows']],
  [/\b(report|document|slides?|presentation)\b/, ['document', 'writing', 'report']],
]

function stemToken(word: string): string {
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3)
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

function searchTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0 && !SEARCH_STOPWORDS.has(w))
    .map(stemToken)
}

/**
 * Ranks skills against a free-text task. Name hits score 3, description hits 1; synonyms
 * expand common UI/web/API/test/docs words. Returns at most `limit` matches, best first, and
 * fewer (or none) when only weak overlap exists.
 */

/**
 * Ranks keyword overlap using term rarity and extra weight for skill names.
 * Requires a match above the score floor and drops weak matches relative to the best result.
 * The project's own skills count for more and are never dropped for being weaker than a general one:
 * someone put them there for this work.
 */
export function searchSkills(
  skills: readonly SkillEntry[],
  query: string,
  limit = 8,
): Array<{
  name: string
  description: string
  score: number
  matched: string[]
  scope?: 'workspace'
}> {
  const lower = query.toLowerCase()
  const queryTerms = new Set(searchTokens(query))
  for (const [pattern, extra] of SEARCH_SYNONYMS) {
    if (pattern.test(lower)) {
      for (const word of extra) queryTerms.add(stemToken(word))
    }
  }
  if (queryTerms.size === 0) return []

  const docs = skills.map((skill) => ({
    skill,
    nameTerms: new Set(searchTokens(skill.name)),
    descTerms: new Set(searchTokens(skill.description)),
  }))
  const df = new Map<string, number>()
  for (const d of docs) {
    for (const t of new Set([...d.nameTerms, ...d.descTerms])) df.set(t, (df.get(t) ?? 0) + 1)
  }
  const idf = (term: string): number => 1 + Math.log((docs.length + 1) / ((df.get(term) ?? 0) + 1))
  const minScore = 2.5

  return docs
    .map(({ skill, nameTerms, descTerms }) => {
      let score = 0
      const matched: string[] = []
      for (const term of queryTerms) {
        if (!nameTerms.has(term) && !descTerms.has(term)) continue
        score += (nameTerms.has(term) ? 3 : 1) * idf(term)
        matched.push(term)
      }
      if (skill.workspace) score *= 1.5
      return {
        name: skill.name,
        description: shortSkillDescription120(skill.description),
        score: Math.round(score * 100) / 100,
        matched,
        ...(skill.workspace ? { scope: 'workspace' as const } : {}),
      }
    })
    .filter((r) => r.score >= minScore)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .filter((r, _i, all) => r.scope === 'workspace' || r.score >= 0.5 * (all[0]?.score ?? 0))
    .slice(0, Math.max(0, limit))
}

function shortSkillDescription120(description: string): string {
  const clean = description.replace(/\s+/g, ' ').trim()
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean
}

/**
 * Loads concise workspace instructions from AGENTS.md or GEMINI.md.
 * When given a directory or list of directories, walks upward from each path to its drive/git root
 * in root-to-leaf order (matching codex-rs hierarchical AGENTS.md discovery).
 */
export function loadWorkspaceInstructions(
  cwdOrRoots: string | readonly string[],
  maxChars = 2500,
): string {
  const seeds = typeof cwdOrRoots === 'string' ? [cwdOrRoots] : cwdOrRoots
  const dirsToCheck: string[] = []
  const seenDirs = new Set<string>()

  for (const seed of seeds) {
    if (!seed) continue
    const chain: string[] = []
    let curr = resolve(seed)
    while (true) {
      chain.push(curr)
      if (existsSync(join(curr, '.git'))) break
      const parent = dirname(curr)
      if (parent === curr) break
      curr = parent
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const d = chain[i]
      if (d && !seenDirs.has(foldPath(d))) {
        seenDirs.add(foldPath(d))
        dirsToCheck.push(d)
      }
    }
  }

  const seenFiles = new Set<string>()
  const sections: string[] = []
  for (const dir of dirsToCheck) {
    for (const filename of ['AGENTS.md', 'GEMINI.md']) {
      const candidate = join(dir, filename)
      const key = foldPath(candidate)
      if (seenFiles.has(key) || !existsSync(candidate)) continue
      seenFiles.add(key)
      try {
        const text = readFileSync(candidate, 'utf8').trim()
        if (text) {
          sections.push(`[${filename} (${dir})]\n${text}`)
        }
      } catch {}
    }
    const rulesDir = join(dir, '.agents', 'rules')
    if (existsSync(rulesDir)) {
      try {
        const ruleFiles = readdirSync(rulesDir, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
          .map((e) => e.name)
          .sort()
        for (const rf of ruleFiles) {
          const rulePath = join(rulesDir, rf)
          const rKey = foldPath(rulePath)
          if (seenFiles.has(rKey)) continue
          seenFiles.add(rKey)
          const text = readFileSync(rulePath, 'utf8').trim()
          if (text) {
            sections.push(`[.agents/rules/${rf} (${dir})]\n${text}`)
          }
        }
      } catch {}
    }
  }
  const combined = sections.join('\n\n')
  if (combined.length <= maxChars) return combined
  return `${combined.slice(0, maxChars - 16)}\n... [truncated]`
}

const GLOBAL_RULE_FILE_CAP = 2500
const TRUNCATED_MARK = '…(truncated)'
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/

/**
 * Loads global Antigravity rules from `<profile>/.gemini/GEMINI.md` and
 * `<profile>/.gemini/config/plugins/<plugin>/rules/*.md`. Reads disk on every call.
 * Frontmatter is stripped, each file is capped, and the total is bounded by maxChars.
 * Skips plugin rules that depend on MCP servers this host does not load.
 */
export function loadGlobalRules(profileDir: string = os.homedir(), maxChars = 6000): string {
  const geminiDir = join(profileDir, '.gemini')
  const candidates: { readonly label: string; readonly path: string }[] = []

  const globalPath = join(geminiDir, 'GEMINI.md')
  if (existsSync(globalPath)) {
    candidates.push({ label: 'global GEMINI.md', path: globalPath })
  }

  const pluginsDir = join(geminiDir, 'config', 'plugins')
  let pluginNames: string[] = []
  try {
    pluginNames = readdirSync(pluginsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
  } catch {}
  for (const plugin of pluginNames) {
    if (existsSync(join(pluginsDir, plugin, 'mcp_config.json'))) continue
    const rulesDir = join(pluginsDir, plugin, 'rules')
    try {
      const ruleFiles = readdirSync(rulesDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
        .map((e) => e.name)
        .sort()
      for (const rf of ruleFiles) {
        candidates.push({ label: `plugin ${plugin} rules/${rf}`, path: join(rulesDir, rf) })
      }
    } catch {}
  }

  const sections: string[] = []
  let used = 0
  for (const candidate of candidates) {
    let body: string
    try {
      body = readFileSync(candidate.path, 'utf8')
        .replace(/^﻿/, '')
        .trimStart()
        .replace(FRONTMATTER_RE, '')
        .trim()
    } catch {
      continue
    }
    if (!body) continue
    if (body.length > GLOBAL_RULE_FILE_CAP) {
      body = `${body.slice(0, GLOBAL_RULE_FILE_CAP)}${TRUNCATED_MARK}`
    }
    const section = `[${candidate.label}]\n${body}`
    const sep = sections.length > 0 ? 2 : 0
    const remaining = maxChars - used - sep
    if (remaining <= 0) break
    if (section.length <= remaining) {
      sections.push(section)
      used += sep + section.length
      continue
    }
    if (remaining > TRUNCATED_MARK.length + 200) {
      sections.push(`${section.slice(0, remaining - TRUNCATED_MARK.length)}${TRUNCATED_MARK}`)
    }
    break
  }
  return sections.join('\n\n')
}

export const MCPH_RULES_MAX_BYTES = 256 * 1024

export function mcphRulesPath(dataDir: string): string {
  return join(dataDir, 'rules.md')
}

export function loadMcphRules(dataDir: string, maxChars = 4000): string {
  const path = mcphRulesPath(dataDir)
  if (!existsSync(path)) return ''
  try {
    const text = readFileSync(path, 'utf8').trim()
    if (!text) return ''
    return text.length > maxChars
      ? `${text.slice(0, maxChars - TRUNCATED_MARK.length)}${TRUNCATED_MARK}`
      : text
  } catch {
    return ''
  }
}

export async function saveMcphRules(dataDir: string, content: string): Promise<void> {
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.byteLength > MCPH_RULES_MAX_BYTES) {
    throw new HarnessError(
      `Rules file exceeds ${MCPH_RULES_MAX_BYTES} byte limit (${bytes.byteLength} bytes)`,
      'FS_TOO_LARGE',
    )
  }
  await atomicWriteFile(mcphRulesPath(dataDir), bytes)
}
