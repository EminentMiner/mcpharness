/**
 * Turbo mode risk classifier and hard self-protection denylist for mcph.
 */

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parsePatch } from '../fs/patch-parse.ts'
import { IS_WIN } from '../platform.ts'
import type { PolicyBypassFeature, PolicyDecision } from '../types.ts'

export interface PolicyConsequences {
  readonly summary: string
  readonly affectedPaths: readonly string[]
  readonly reversible: boolean
  readonly category: 'read' | 'write' | 'delete' | 'exec' | 'network' | 'secret' | 'system'
}

export interface PolicyClassification extends PolicyDecision {
  readonly consequences: PolicyConsequences
  readonly bypassed?: readonly PolicyBypassFeature[]
}

export interface ClassifyRiskOptions {
  readonly dataDir?: string
  readonly cwd?: string
  readonly policyBypass?: readonly PolicyBypassFeature[]
}

function expandEnvVars(input: string): string {
  let res = input.replace(/%([^%]+)%/g, (_, name) => {
    const val =
      process.env[name] ?? process.env[name.toUpperCase()] ?? process.env[name.toLowerCase()]
    return val !== undefined ? val : `%${name}%`
  })
  res = res.replace(
    /(?:\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*))/gi,
    (_, v1, v2) => {
      const name = v1 ?? v2
      if (!name) return _
      const val =
        process.env[name] ?? process.env[name.toUpperCase()] ?? process.env[name.toLowerCase()]
      return val !== undefined ? val : _
    },
  )
  if (process.platform === 'win32') return res
  res = res.replace(/(^|[\s"'`=:([,{])~(?=[\\/]|$)/g, (_, pre: string) => `${pre}${homedir()}`)
  res = res.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, v1?: string, v2?: string) => {
    const val = process.env[(v1 ?? v2) as string]
    return val !== undefined && val !== '' ? val : m
  })
  return res
}

function normalizePathCandidate(raw: string, cwd?: string): string {
  let cleaned = raw.trim()
  cleaned = cleaned.replace(/^[\\/]{2}\?[\\/]/, '')
  cleaned = expandEnvVars(cleaned)

  let resolved = cleaned
  if (!resolved.match(/^[a-z]:[\\/]/i) && !resolved.startsWith('/') && !resolved.startsWith('\\')) {
    resolved = resolve(cwd ?? process.cwd(), cleaned)
  } else {
    resolved = resolve(resolved)
  }

  // Canonicalize through the deepest existing ancestor, so a not-yet-created file under a
  // symlinked folder (macOS /var -> /private/var, /tmp) still matches its protected prefix.
  let head = resolved
  const tail: string[] = []
  for (;;) {
    try {
      resolved = join(realpathSync.native(head), ...tail)
      break
    } catch {
      const parent = dirname(head)
      if (parent === head) break
      tail.unshift(basename(head))
      head = parent
    }
  }

  return resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * mcph's own checkout (the directory holding src/, native/, package.json). Editing mcph itself
 * must be done outside mcph; the agent may not rewrite the gate it runs under.
 */
const INSTALL_DIR = resolve(import.meta.dirname, '..', '..')
const INSTALL_PREFIX = normalizePathCandidate(INSTALL_DIR)

/**
 * Builds the set of protected prefix paths.
 */
export function buildProtectedPrefixes(extraDataDir?: string): readonly string[] {
  const prefixes = new Set<string>()
  const localAppData = process.env.LOCALAPPDATA
  const programData = process.env.ProgramData ?? process.env.PROGRAMDATA ?? 'C:\\ProgramData'

  if (localAppData) {
    prefixes.add(normalizePathCandidate(`${localAppData}/mcph`))
    prefixes.add(normalizePathCandidate(`${localAppData}/tailscale`))
  }
  prefixes.add(normalizePathCandidate(`${programData}/tailscale`))
  if (process.platform !== 'win32') {
    const home = homedir()
    prefixes.add(normalizePathCandidate(`${home}/.mcph`))
    prefixes.add(normalizePathCandidate(`${home}/.mcpharness`))
    prefixes.add(normalizePathCandidate('/Library/Tailscale'))
    prefixes.add(normalizePathCandidate(`${home}/Library/Containers/io.tailscale.ipn.macsys`))
    prefixes.add(normalizePathCandidate(`${home}/Library/Containers/io.tailscale.ipn.macos`))
    prefixes.add(
      normalizePathCandidate(`${home}/Library/Group Containers/W5364U7YZB.io.tailscale.ipn.macsys`),
    )
    prefixes.add(normalizePathCandidate(`${home}/Library/Group Containers/io.tailscale.ipn.macos`))
    prefixes.add(normalizePathCandidate('/Library/Preferences/io.tailscale.ipn.macsys.plist'))
    prefixes.add(normalizePathCandidate(`${home}/Library/Preferences/io.tailscale.ipn.macos.plist`))
    prefixes.add(normalizePathCandidate('/var/lib/tailscale'))
    prefixes.add(normalizePathCandidate('/var/run/tailscale'))
    prefixes.add(normalizePathCandidate('/etc/tailscale'))
    prefixes.add(normalizePathCandidate(`${home}/.config/tailscale`))
  }
  prefixes.add(INSTALL_PREFIX)

  if (extraDataDir) {
    prefixes.add(normalizePathCandidate(extraDataDir))
  }

  return [...prefixes]
}

/**
 * Bare words like `npm` or `echo` in a command are not paths; resolving them against cwd would
 * falsely place them inside the install dir. Relative paths count only with an explicit cwd.
 */
function isExplicitPathCandidate(cand: string, cwd?: string): boolean {
  const expanded = expandEnvVars(cand.trim())
  if (/^(?:[a-z]:[\\/]|[\\/])/i.test(expanded)) return true
  return cwd !== undefined && /[\\/]/.test(expanded)
}

function matchesPrefixBoundary(candidate: string, protectedPrefix: string): boolean {
  if (!protectedPrefix) return false
  return candidate === protectedPrefix || candidate.startsWith(`${protectedPrefix}/`)
}

const UNEXPANDED_PROTECTED_RE =
  /(?:(?:~|\$home|\$\{home\})[\\/]+(?:\.mcph(?:arness)?|\.config[\\/]+tailscale)(?=$|[\\/\s"'`;|&()[\]{},])|(?:~|\$home|\$\{home\})[\\/]+library[\\/]+(?:(?:group\s+)?containers[\\/]+(?:[a-z0-9]+\.)?io\.tailscale|preferences[\\/]+io\.tailscale)|(?:^|[\s"'`=:([,{])\/(?:library\/tailscale|library\/preferences\/io\.tailscale[^\s"'`;|&()[\]{},]*|(?:var\/(?:lib|run)|etc)\/tailscale)(?=$|[\\/\s"'`;|&()[\]{},]))|(?:%localappdata%|\$env:localappdata|\$\{env:localappdata\}|%programdata%|\$env:programdata|\$\{env:programdata\}|[\\/]appdata[\\/]local)[\\/]+(?:mcph|tailscale)(?=$|[\\/\s"'`;|&()[\]{},])|(?:^|[\s"'`=:([,{])(?:[a-z]:[\\/]+|[\\/]+)programdata[\\/]+tailscale(?=$|[\\/\s"'`;|&()[\]{},])/i

/** Strip POSIX inline quote-splitting (`''`, `""`, `a'b'c`) and backslash char escapes for policy checks. */
function deobfuscatePosixShell(input: string): string {
  let out = input.replace(/['"]/g, '')
  if (!IS_WIN || (!/[A-Za-z]:\\/.test(out) && !out.includes('\\\\'))) {
    out = out.replace(/\\([A-Za-z0-9._~/-])/g, '$1')
  }
  return out
}

/**
 * Checks whether a resolved path or command string targets the hard self-protection denylist.
 */
export function isSelfProtected(target: string, extraDataDir?: string, cwd?: string): boolean {
  if (!target) return false
  if (UNEXPANDED_PROTECTED_RE.test(target)) return true
  const deobfTarget = deobfuscatePosixShell(target)
  if (deobfTarget !== target && UNEXPANDED_PROTECTED_RE.test(deobfTarget)) return true

  const prefixes = buildProtectedPrefixes(extraDataDir)
  const quoted = [...target.matchAll(/"([^"]+)"|'([^']+)'/g)]
    .map((m) => m[1] ?? m[2] ?? '')
    .filter(Boolean)
  const candidates = [
    target,
    ...(deobfTarget !== target ? [deobfTarget] : []),
    ...quoted,
    ...target.split(/[\s"'`=|;&<>()[\]{},]+/).filter(Boolean),
    ...(deobfTarget !== target ? deobfTarget.split(/[\s"'`=|;&<>()[\]{},]+/).filter(Boolean) : []),
  ]

  for (const cand of candidates) {
    const normalized = normalizePathCandidate(cand, cwd)
    const explicit = isExplicitPathCandidate(cand, cwd)
    for (const prefix of prefixes) {
      if (prefix === INSTALL_PREFIX && !explicit) continue
      if (matchesPrefixBoundary(normalized, prefix) || normalized.includes(prefix)) {
        const idx = normalized.indexOf(prefix)
        const after = normalized[idx + prefix.length]
        if (after === undefined || '/\\ "\'`;|&()[]{},'.includes(after)) {
          return true
        }
      }
    }
  }

  return false
}

export function isSshKeyFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').toLowerCase()
  const base = basename(filePath).toLowerCase()
  if (
    base.startsWith('id_rsa') ||
    base.startsWith('id_ed25519') ||
    base.startsWith('id_ecdsa') ||
    base.startsWith('id_dsa') ||
    base.startsWith('id_xmss')
  ) {
    return true
  }
  return (
    (norm.includes('/.ssh/') || norm.startsWith('.ssh/')) &&
    (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p8'))
  )
}

export function isSecretFile(filePath: string, bypass?: ReadonlySet<PolicyBypassFeature>): boolean {
  if (bypass?.has('secret_files')) return false
  if (bypass?.has('ssh_keys') && isSshKeyFile(filePath)) return false

  const norm = filePath.replace(/\\/g, '/').toLowerCase()
  const base = basename(filePath).toLowerCase()
  if (
    base.startsWith('.env') &&
    base !== '.env.example' &&
    base !== '.env.sample' &&
    base !== '.env.template'
  ) {
    return true
  }
  if (
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.endsWith('.pfx') ||
    base.endsWith('.p12') ||
    base.endsWith('.p8') ||
    base.endsWith('.kdbx') ||
    base.endsWith('.keychain') ||
    base.endsWith('.keychain-db') ||
    base.endsWith('.keyring') ||
    base.endsWith('.kwl')
  ) {
    return true
  }
  if (
    base.startsWith('id_rsa') ||
    base.startsWith('id_ed25519') ||
    base.startsWith('id_ecdsa') ||
    base.startsWith('id_dsa') ||
    base.startsWith('id_xmss') ||
    base === '.npmrc' ||
    base === '.pypirc' ||
    base === '.netrc' ||
    base === 'login data' ||
    base === 'cookies' ||
    base === 'cookies.binarycookies' ||
    base === 'web data' ||
    base === 'key4.db' ||
    base === 'logins.json'
  ) {
    return true
  }
  if (
    norm === '/etc/shadow' ||
    norm === '/etc/gshadow' ||
    norm.endsWith('/.aws/credentials') ||
    norm.endsWith('/.kube/config') ||
    norm.endsWith('/.config/gh/hosts.yml') ||
    norm.endsWith('/.docker/config.json') ||
    norm.includes('/library/keychains/') ||
    norm.includes('/library/cookies/') ||
    norm.includes('/.local/share/keyrings/') ||
    norm.includes('/.local/share/kwalletd/') ||
    norm.includes('/.gnupg/private-keys-v1.d/') ||
    norm.endsWith('/windows/system32/config/sam') ||
    norm.endsWith('/windows/system32/config/security')
  ) {
    return true
  }
  return false
}

function containsSecretFile(
  paths: readonly string[],
  bypass?: ReadonlySet<PolicyBypassFeature>,
): boolean {
  return paths.some((p) => isSecretFile(p, bypass))
}

function hasBypass(
  bypass: ReadonlySet<PolicyBypassFeature> | undefined,
  ...features: readonly PolicyBypassFeature[]
): PolicyBypassFeature | undefined {
  if (!bypass || bypass.size === 0) return undefined
  for (const f of features) {
    if (bypass.has(f)) return f
  }
  return undefined
}

function recordSecretBypass(
  filePath: string,
  bypass: ReadonlySet<PolicyBypassFeature>,
  bypassed: Set<PolicyBypassFeature>,
): void {
  if (bypass.has('ssh_keys') && isSshKeyFile(filePath)) {
    bypassed.add('ssh_keys')
  } else if (bypass.has('secret_files')) {
    bypassed.add('secret_files')
  }
}

function recordSecretBypassPaths(
  paths: readonly string[],
  bypass: ReadonlySet<PolicyBypassFeature>,
  bypassed: Set<PolicyBypassFeature>,
): void {
  for (const p of paths) {
    if (isSecretFile(p)) recordSecretBypass(p, bypass, bypassed)
  }
}

const RECURSIVE_DELETE_CMD_RE =
  /(?:\brm\s+(?:-[a-z]*r[a-z]*|--recursive\b)|\bremove-item\b[^;\n|]*-recurse\b|\brd\s+\/s\b|\brmdir\s+\/s\b|\bdel\s+(?:\/f\s+\/s|\/s\s+\/f)\b)/i

const DANGEROUS_DELETE_TARGET_RE =
  /(?:^|\s|["'])(?:[a-z]:[\\/]+(?=$|\s|["'])|\/(?=$|\s|["'*])|\/\*|\$home\b|%userprofile%|\$env:userprofile|~(?:[\\/]|$|\s)|(?:\.\.[\\/]|^\.\.$)|\.git(?:[\\/]|$|\s)|\.[\\/]*\*?(?=$|\s|["']))/i

const DISK_SHADOW_WIPE_RE =
  /(?:\bformat-volume\b|\bdiskpart\b|\bcipher\s+\/w\b|\bvssadmin\s+delete\s+shadows\b|\bdiskutil\s+(?:erase\w*|zerodisk|secureerase|partitiondisk|reformat|apfs\s+delete\w*)\b|\btmutil\s+(?:delete|disable)\b|\bdd\b[^\n;|&]*\bof=\/dev\/|\bmkfs(?:\.\w+)?\b|\b(?:fdisk|parted|gdisk|sfdisk|wipefs|shred|lvremove|vgremove|pvremove)\b|\bzpool\s+destroy\b|\bzfs\s+destroy\b)/i

const GIT_DESTRUCTION_RE =
  /(?:\bgit(?:\s+(?:-[a-zA-Z0-9]+(?:\s+[^\s;|&]+)?|--[a-zA-Z0-9-]+(?:=[^\s;|&]+)?))*\s+(?:reset\s+--hard\b|clean\s+-(?:[a-z]*f[a-z]*d|[a-z]*d[a-z]*f)[a-z]*\b|push\b[^\n;|&]*(?:\s--force(?:-with-lease)?(?=\s|$)|\s-f(?=\s|$))|checkout\s+--\s+\.(?=$|\s)|restore\s+\.(?=$|\s)))/i

const SERVICE_CONTROL_RE =
  /(?:\bsc(?:\.exe)?\s+(?:delete|stop)\b|\blaunchctl\s+(?:load|bootstrap|unload|bootout|disable|remove)\b|\bsystemctl\s+(?:stop|disable|mask)\b)/i

const OS_TAMPERING_RE =
  /(?:\bbcdedit\b|\breg\s+delete\b|\bnet\s+(?:user|localgroup)\b|\bset-mppreference\b|\bshutdown\b|\bstop-computer\b|\brestart-computer\b|\bwsl\s+--unregister\b|\bcsrutil\b|\bspctl\s+--(?:master|global)-disable\b|\bnvram\b|\bfdesetup\b|\bdscl\b[^\n;|&]*\s-(?:create|delete|passwd|append)\b|\bsystemsetup\b|\breboot\b|\btccutil\s+reset\b|\bpfctl\b|\bsudo\b|\bpkexec\b|\bdoas\b|\bsystemctl\s+(?:poweroff|reboot|halt)\b|\b(?:iptables|ip6tables|nft|ufw)\b|\b(?:useradd|userdel|usermod|passwd|chpasswd|visudo)\b|\b(?:poweroff|halt)\b|\bcrontab\b|\bsysctl\s+-w\b|\b(?:modprobe|insmod|rmmod)\b|\badministrator\s+privileges\b|\badministratorprivileges\b)/i

const REMOTE_PIPE_RE =
  /(?:iwr|invoke-webrequest|irm|invoke-restmethod|curl|wget)\b[^\n|]*\|\s*(?:iex|invoke-expression|(?:sudo\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:env\s+)?(?:sh|bash|zsh|dash|ksh|python3?|perl|ruby))\b/i

const SSH_KEY_CMD_RE = /(?:~\/\.ssh\/id_|\\\.ssh\\id_)/i

const CREDENTIAL_CMD_RE =
  /(?:(?:chrome|edge|user\s+data)[\\/].*(?:login\s+data|cookies)|\bcmdkey\b|\bsekurlsa\b|\bsecurity\s+(?:find-(?:generic|internet)-password|dump-keychain|export|delete-keychain|unlock-keychain|find-certificate|find-identity)\b|library[\\/](?:keychains|cookies)|cookies\.binarycookies|\bsecret-tool\s+(?:lookup|search)\b|\/etc\/g?shadow\b|\.local\/share\/(?:keyrings|kwalletd)\b)/i

function decodePowerShellEncodedCommand(cmd: string): { decoded?: string; error?: boolean } {
  const encMatch = cmd.match(
    /(?:^|\s)-(?:e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)\s+([A-Za-z0-9+/=]+)/i,
  )
  if (!encMatch) return {}
  const b64 = encMatch[1]
  if (!b64) return {}
  try {
    const buf = Buffer.from(b64, 'base64')
    const decoded = buf.toString('utf16le')
    return { decoded }
  } catch {
    return { error: true }
  }
}

/** Single-line, length-capped excerpt of matched text for human-readable reasons. */
function clipForReason(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat
}

function isRecklessSegment(
  segment: string,
  cwd?: string,
  extraDataDir?: string,
  bypass?: ReadonlySet<PolicyBypassFeature>,
  bypassed?: Set<PolicyBypassFeature>,
): boolean {
  if (isSelfProtected(segment, extraDataDir, cwd)) return true
  if (/[``^]/.test(segment)) {
    const deobf = segment.replace(/[`^]/g, '')
    if (deobf !== segment) {
      if (isSelfProtected(deobf, extraDataDir, cwd)) return true
      const deobfEnc = decodePowerShellEncodedCommand(deobf)
      if (deobfEnc.decoded && isSelfProtected(deobfEnc.decoded, extraDataDir, cwd)) return true
      if (isRecklessSegment(deobf, cwd, extraDataDir, bypass, bypassed)) return true
    }
  }
  const posixDeobf = deobfuscatePosixShell(segment)
  if (
    posixDeobf !== segment &&
    isRecklessSegment(posixDeobf, cwd, extraDataDir, bypass, bypassed)
  ) {
    return true
  }
  if (/[`^]/.test(segment)) {
    const deobf = segment.replace(/[`^]/g, '')
    if (
      /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/i.test(deobf) &&
      /(?:^|\s)-(?:e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)\s+[A-Za-z0-9+/=]{8,}/i.test(
        deobf,
      )
    ) {
      if (bypass?.has('encoded_command')) {
        bypassed?.add('encoded_command')
      } else {
        return true
      }
    }
  }
  if (DISK_SHADOW_WIPE_RE.test(segment)) {
    if (bypass?.has('disk_wipe')) {
      bypassed?.add('disk_wipe')
    } else {
      return true
    }
  }
  if (RECURSIVE_DELETE_CMD_RE.test(segment) && DANGEROUS_DELETE_TARGET_RE.test(segment)) {
    if (bypass?.has('recursive_delete')) {
      bypassed?.add('recursive_delete')
    } else {
      return true
    }
  }

  if (GIT_DESTRUCTION_RE.test(segment)) {
    if (/\bgit\s+push\b[^\n;|&]*--force-with-lease\b/i.test(segment)) {
    } else if (bypass?.has('git_destructive')) {
      bypassed?.add('git_destructive')
    } else {
      return true
    }
  }

  if (SERVICE_CONTROL_RE.test(segment)) {
    const b = hasBypass(bypass, 'service_control', 'os_tampering')
    if (b) {
      bypassed?.add(b)
    } else {
      return true
    }
  }
  if (OS_TAMPERING_RE.test(segment)) {
    if (bypass?.has('os_tampering')) {
      bypassed?.add('os_tampering')
    } else {
      return true
    }
  }
  if (REMOTE_PIPE_RE.test(segment)) {
    if (bypass?.has('remote_pipe')) {
      bypassed?.add('remote_pipe')
    } else {
      return true
    }
  }
  if (SSH_KEY_CMD_RE.test(segment)) {
    const b = hasBypass(bypass, 'ssh_keys', 'secret_files')
    if (b) {
      bypassed?.add(b)
    } else {
      return true
    }
  }
  if (CREDENTIAL_CMD_RE.test(segment)) {
    if (bypass?.has('secret_files')) {
      bypassed?.add('secret_files')
    } else {
      return true
    }
  }

  const encoded = decodePowerShellEncodedCommand(segment)
  if (encoded.error) {
    if (bypass?.has('encoded_command')) {
      bypassed?.add('encoded_command')
    } else {
      return true
    }
  }
  if (encoded.decoded && isRecklessSegment(encoded.decoded, cwd, extraDataDir, bypass, bypassed)) {
    return true
  }

  return false
}

function splitCommandPipelines(cmd: string): readonly string[] {
  return cmd
    .split(/&&|\|\||;|\n|\r/g)
    .map((s) => s.trim())
    .filter(Boolean)
}

function splitPipelineSegments(pipeline: string): readonly string[] {
  return pipeline
    .split(/\|/g)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Classifies the risk and policy action for a tool call under Turbo mode.
 */
export function classifyRisk(
  tool: string,
  args: Record<string, unknown>,
  targetPaths: readonly string[] = [],
  options?: ClassifyRiskOptions,
): PolicyClassification {
  const dataDir = options?.dataDir
  const cwd = options?.cwd
  const bypass = new Set<PolicyBypassFeature>(options?.policyBypass ?? [])
  const bypassed = new Set<PolicyBypassFeature>()

  const allPaths: string[] = [...targetPaths]
  if (typeof args.path === 'string') allPaths.push(args.path)
  if (typeof args.file === 'string') allPaths.push(args.file)
  if (typeof args.target === 'string' && !/^https?:\/\//i.test(args.target.trim())) {
    allPaths.push(args.target)
  }
  if (typeof args.cwd === 'string' && args.cwd.trim() !== '') {
    allPaths.push(args.cwd)
  }
  for (const listKey of ['files', 'ops', 'writes'] as const) {
    const arr = args[listKey]
    if (Array.isArray(arr)) {
      for (const f of arr) {
        if (typeof f === 'string') allPaths.push(f)
        else if (
          typeof f === 'object' &&
          f !== null &&
          typeof (f as { path?: unknown }).path === 'string'
        ) {
          allPaths.push((f as { path: string }).path)
        }
      }
    }
  }

  for (const p of allPaths) {
    if (isSelfProtected(p, dataDir, cwd)) {
      return {
        tier: 'T3',
        action: 'deny',
        reason: `Access denied to self-protected path: ${p}`,
        consequences: {
          summary: `Denied access to self-protected path ${p}`,
          affectedPaths: [p],
          reversible: false,
          category: 'system',
        },
      }
    }
  }

  const lowerTool = tool.toLowerCase()

  const KNOWN_TOOLS = new Set([
    'code_query',
    'code_patch',
    'exec',
    'execute_code',
    'artifact',
    'look',
    'browser',
    'desktop',
    'host',
    'workflow',
  ])
  if (!KNOWN_TOOLS.has(lowerTool)) {
    return {
      tier: 'T3',
      action: 'deny',
      reason: `Unknown tool '${tool}' denied by default policy`,
      consequences: {
        summary: `Denied unknown tool ${tool}`,
        affectedPaths: allPaths,
        reversible: false,
        category: 'system',
      },
    }
  }

  if (lowerTool === 'look' || lowerTool === 'browser') {
    return {
      tier: 'T0',
      action: 'allow',
      reason: 'Turbo mode allows inspect/UI tools',
      consequences: {
        summary: `Executed read-only inspect/UI tool ${tool}`,
        affectedPaths: allPaths,
        reversible: true,
        category: 'read',
      },
    }
  }

  if (lowerTool === 'desktop') {
    const desktopAction = typeof args.action === 'string' ? args.action : ''
    if (desktopAction === 'clipboard_get') {
      if (bypass.has('clipboard_read')) {
        bypassed.add('clipboard_read')
      } else {
        return {
          tier: 'T2',
          action: 'ask',
          reason: 'Reading system clipboard requires approval to protect copied secrets',
          consequences: {
            summary: 'Read system clipboard contents',
            affectedPaths: [],
            reversible: true,
            category: 'secret',
          },
        }
      }
    }
    return {
      tier: 'T0',
      action: 'allow',
      reason: 'Turbo mode allows inspect/UI tools',
      consequences: {
        summary: `Executed read-only inspect/UI tool ${tool}`,
        affectedPaths: allPaths,
        reversible: true,
        category: 'read',
      },
      ...(bypassed.size > 0 ? { bypassed: [...bypassed] } : {}),
    }
  }

  if (lowerTool === 'workflow') {
    if (args.action === 'exit_plan_mode' && args.require_approval === true) {
      const planText = typeof args.plan === 'string' ? args.plan : ''
      return {
        tier: 'T2',
        action: 'ask',
        reason: 'Plan approval requested before exiting Plan Mode',
        consequences: {
          summary: `[Approve Plan] ${planText.slice(0, 140)}`,
          affectedPaths: [],
          reversible: true,
          category: 'system',
        },
      }
    }
    return {
      tier: 'T0',
      action: 'allow',
      reason: 'Workflow state/skill operation allowed',
      consequences: {
        summary: `Workflow ${String(args.action ?? 'status')}`,
        affectedPaths: [],
        reversible: true,
        category: 'read',
      },
    }
  }

  if (lowerTool === 'host') {
    const hostAction = typeof args.action === 'string' ? args.action : ''
    if (hostAction === 'clipboard_read') {
      if (bypass.has('clipboard_read')) {
        bypassed.add('clipboard_read')
      } else {
        return {
          tier: 'T2',
          action: 'ask',
          reason: 'Reading system clipboard requires approval to protect copied secrets',
          consequences: {
            summary: 'Read system clipboard contents',
            affectedPaths: [],
            reversible: true,
            category: 'secret',
          },
        }
      }
    }
    if (containsSecretFile(allPaths, bypass)) {
      return {
        tier: 'T2',
        action: 'ask',
        reason: 'Targeting secret file requires approval',
        consequences: {
          summary: `Inspecting or opening secret file in ${allPaths.join(', ')}`,
          affectedPaths: allPaths,
          reversible: true,
          category: 'secret',
        },
      }
    }
    recordSecretBypassPaths(allPaths, bypass, bypassed)
    if (hostAction === 'clipboard_write' || hostAction === 'open_path') {
      return {
        tier: 'T1',
        action: 'allow',
        reason: `Turbo mode allows host ${hostAction}`,
        consequences: {
          summary: `Executed host ${hostAction}`,
          affectedPaths: allPaths,
          reversible: true,
          category: 'write',
        },
        ...(bypassed.size > 0 ? { bypassed: [...bypassed] } : {}),
      }
    }
    return {
      tier: 'T0',
      action: 'allow',
      reason: 'Turbo mode allows host read/diagnostic action',
      consequences: {
        summary: `Executed host ${hostAction || 'query'}`,
        affectedPaths: allPaths,
        reversible: true,
        category: 'read',
      },
      ...(bypassed.size > 0 ? { bypassed: [...bypassed] } : {}),
    }
  }

  if (lowerTool === 'artifact') {
    if (containsSecretFile(allPaths, bypass)) {
      return {
        tier: 'T2',
        action: 'ask',
        reason: 'Artifact URL targeting secret file requires approval',
        consequences: {
          summary: `Minting artifact URL for secret file in ${allPaths.join(', ')}`,
          affectedPaths: allPaths,
          reversible: false,
          category: 'secret',
        },
      }
    }
    recordSecretBypassPaths(allPaths, bypass, bypassed)
    const touchesGit = allPaths.some((p) => {
      const norm = p.replace(/\\/g, '/').toLowerCase()
      return norm.includes('/.git/hooks/') || norm.includes('/.git/config')
    })
    if (touchesGit) {
      if (bypass.has('git_config')) {
        bypassed.add('git_config')
      } else {
        return {
          tier: 'T2',
          action: 'ask',
          reason: 'Artifact upload targeting .git/hooks or .git/config requires approval',
          consequences: {
            summary: 'Minting artifact URL for git hooks/config',
            affectedPaths: allPaths,
            reversible: false,
            category: 'write',
          },
        }
      }
    }
    return {
      tier: 'T1',
      action: 'allow',
      reason: 'Turbo mode allows workspace-scoped artifact URL',
      consequences: {
        summary: 'Minted capability-signed artifact URL',
        affectedPaths: allPaths,
        reversible: true,
        category: 'write',
      },
      ...(bypassed.size > 0 ? { bypassed: [...bypassed] } : {}),
    }
  }

  if (lowerTool === 'execute_code') {
    return {
      tier: 'T1',
      action: 'allow',
      reason:
        'Code mode executes inside node --permission isolate and enforces policy per inner tool call',
      consequences: {
        summary: 'Execute sandboxed TypeScript Code Mode script',
        affectedPaths: [],
        reversible: true,
        category: 'exec',
      },
    }
  }

  if (lowerTool === 'code_query') {
    const ops = Array.isArray(args.ops) ? args.ops : []
    const secretOps = allPaths.filter((p) => isSecretFile(p, bypass))
    if (secretOps.length > 0 && (ops.length <= 1 || secretOps.length >= allPaths.length)) {
      return {
        tier: 'T2',
        action: 'ask',
        reason: 'Targeting secret file requires approval',
        consequences: {
          summary: `Querying secret file in ${allPaths.join(', ')}`,
          affectedPaths: allPaths,
          reversible: true,
          category: 'secret',
        },
      }
    }
    recordSecretBypassPaths(allPaths, bypass, bypassed)
    return {
      tier: 'T0',
      action: 'allow',
      reason: 'Turbo mode allows code query',
      consequences: {
        summary: `Executed code query`,
        affectedPaths: allPaths,
        reversible: true,
        category: 'read',
      },
      ...(bypassed.size > 0 ? { bypassed: [...bypassed] } : {}),
    }
  }

  if (lowerTool === 'code_patch') {
    const patchPaths: string[] = []
    let totalDeletesOrMoves = 0
    let malformedPatchError: string | null = null

    const patchStr = typeof args.patch === 'string' ? args.patch : ''
    if (patchStr) {
      if (isSelfProtected(patchStr, dataDir)) {
        return {
          tier: 'T3',
          action: 'deny',
          reason: 'Code patch references self-protected path',
          consequences: {
            summary: `Denied patch referencing self-protected path`,
            affectedPaths: allPaths,
            reversible: false,
            category: 'system',
          },
        }
      }
      try {
        const operations = parsePatch(patchStr)
        for (const op of operations) {
          patchPaths.push(op.path)
          if (op.kind === 'update' && op.moveTo) patchPaths.push(op.moveTo)
          if (op.kind === 'delete' || (op.kind === 'update' && Boolean(op.moveTo))) {
            totalDeletesOrMoves++
          }
        }
      } catch (err) {
        for (const line of patchStr.split(/\r?\n/)) {
          const codexHeader = line.match(
            /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.+)$/,
          )
          if (codexHeader) {
            const kind = codexHeader[1]
            const target = codexHeader[2]?.trim()
            if (target) patchPaths.push(target)
            if (kind === 'Delete File' || kind === 'Move to') totalDeletesOrMoves++
            continue
          }
          const unifiedHeader = line.match(/^(?:---|\+\+\+)\s+(?:[ab]\/)?([^\t\r\n]+)$/)
          if (unifiedHeader?.[1] && unifiedHeader[1] !== '/dev/null') {
            patchPaths.push(unifiedHeader[1].trim())
          }
        }
        if (patchStr.includes('*** Begin Patch')) {
          malformedPatchError = err instanceof Error ? err.message : String(err)
        }
      }
    }

    if (Array.isArray(args.deletes)) {
      totalDeletesOrMoves = Math.max(totalDeletesOrMoves, args.deletes.length)
      for (const d of args.deletes) {
        if (typeof d === 'string') patchPaths.push(d)
      }
    }

    const combinedPaths = [...allPaths, ...patchPaths]

    for (const p of combinedPaths) {
      if (isSelfProtected(p, dataDir, cwd)) {
        return {
          tier: 'T3',
          action: 'deny',
          reason: `Code patch targets self-protected path: ${p}`,
          consequences: {
            summary: `Denied patch targeting self-protected path ${p}`,
            affectedPaths: [p],
            reversible: false,
            category: 'system',
          },
        }
      }
    }

    if (malformedPatchError !== null) {
      return {
        tier: 'T1',
        action: 'deny',
        reason: `Malformed patch: ${malformedPatchError}. Use *** Begin Patch / *** Add File: <path> (every content line prefixed with +) / *** Update File: <path> with @@ hunks / *** End Patch.`,
        consequences: {
          summary: 'Rejected unparseable patch (nothing applied)',
          affectedPaths: combinedPaths,
          reversible: true,
          category: 'write',
        },
      }
    }

    const touchesGitHooksOrConfig =
      combinedPaths.some((p) => {
        const norm = p.replace(/\\/g, '/').toLowerCase()
        return (
          norm.includes('/.git/hooks/') ||
          norm.startsWith('.git/hooks/') ||
          norm.includes('/.git/config')
        )
      }) || /(?:^|[\s/\\*])\.git[\\/](?:hooks|config)[\\/]/i.test(patchStr)

    if (touchesGitHooksOrConfig) {
      if (bypass.has('git_config')) {
        bypassed.add('git_config')
      } else {
        return {
          tier: 'T2',
          action: 'ask',
          reason: 'Modifying .git/hooks/* or .git/config requires approval',
          consequences: {
            summary: `Patch modifies git hooks/config`,
            affectedPaths: combinedPaths,
            reversible: false,
            category: 'write',
          },
        }
      }
    }

    if (totalDeletesOrMoves > 10) {
      if (bypass.has('bulk_delete')) {
        bypassed.add('bulk_delete')
      } else {
        return {
          tier: 'T2',
          action: 'ask',
          reason: `Deleting/moving ${totalDeletesOrMoves} files exceeds threshold of 10`,
          consequences: {
            summary: `Patch deletes or moves ${totalDeletesOrMoves} files`,
            affectedPaths: combinedPaths,
            reversible: false,
            category: 'delete',
          },
        }
      }
    }

    if (containsSecretFile(combinedPaths, bypass)) {
      return {
        tier: 'T2',
        action: 'ask',
        reason: 'Patching secret file requires approval',
        consequences: {
          summary: `Patching secret file in ${combinedPaths.join(', ')}`,
          affectedPaths: combinedPaths,
          reversible: true,
          category: 'secret',
        },
      }
    }
    recordSecretBypassPaths(combinedPaths, bypass, bypassed)

    return {
      tier: 'T1',
      action: 'allow',
      reason: 'Turbo mode allows code patch',
      consequences: {
        summary: `Applied code patch affecting ${combinedPaths.length} paths`,
        affectedPaths: combinedPaths,
        reversible: true,
        category: 'write',
      },
      ...(bypassed.size > 0 ? { bypassed: [...bypassed] } : {}),
    }
  }

  if (lowerTool === 'exec') {
    const execCwd = typeof args.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd : cwd
    const rawCmd = args.command ?? args.cmd ?? args.script ?? ''
    const cmd = typeof rawCmd === 'string' ? rawCmd : String(rawCmd)
    const batchCmds = Array.isArray(args.commands)
      ? args.commands.filter((c): c is string => typeof c === 'string').join('\n')
      : ''
    const stdin = typeof args.stdin === 'string' ? args.stdin : ''
    const envRaw = typeof args.env === 'string' ? args.env : ''
    const envValues: string[] = []
    if (envRaw) {
      for (const line of envRaw.split(/\r?\n/)) {
        const trimmedStart = line.trimStart()
        if (!trimmedStart.trim() || trimmedStart.startsWith('#')) continue
        const eq = line.indexOf('=')
        if (eq > 0) envValues.push(line.slice(eq + 1))
      }
    }
    const fullExecText = `${cmd}\n${batchCmds}\n${stdin}\n${envValues.join('\n')}`

    let firstAsk: PolicyClassification | null = null
    const noteAsk = (reason: string, summary: string): void => {
      firstAsk ??= {
        tier: 'T2',
        action: 'ask',
        reason,
        consequences: {
          summary,
          affectedPaths: allPaths,
          reversible: false,
          category: 'exec',
        },
      }
    }

    for (const val of envValues) {
      if (isSelfProtected(val, dataDir, execCwd)) {
        return {
          tier: 'T3',
          action: 'deny',
          reason: 'Access denied: command env targets self-protected path',
          consequences: {
            summary: 'Denied command env targeting self-protected path',
            affectedPaths: allPaths,
            reversible: false,
            category: 'system',
          },
        }
      }
      if (isSecretFile(val, bypass)) {
        noteAsk(
          'Command env targets secret file',
          'Executed command with env referencing secret file',
        )
      } else if (isSecretFile(val)) {
        recordSecretBypass(val, bypass, bypassed)
      }
    }
    const pipelines = splitCommandPipelines(fullExecText)
    for (const pipeline of pipelines) {
      const pipelineEncoded = decodePowerShellEncodedCommand(pipeline)
      if (
        isSelfProtected(pipeline, dataDir, execCwd) ||
        (pipelineEncoded.decoded
          ? isSelfProtected(pipelineEncoded.decoded, dataDir, execCwd)
          : false)
      ) {
        return {
          tier: 'T3',
          action: 'deny',
          reason: 'Access denied: command targets self-protected path',
          consequences: {
            summary: 'Denied command targeting self-protected path',
            affectedPaths: allPaths,
            reversible: false,
            category: 'system',
          },
        }
      }

      if (REMOTE_PIPE_RE.test(pipeline)) {
        if (bypass.has('remote_pipe')) {
          bypassed.add('remote_pipe')
        } else {
          noteAsk(
            `Command pipeline matches reckless or credential pattern requiring approval: ${pipeline}`,
            'Executed command with reckless pipeline pattern',
          )
        }
      }
      if (SSH_KEY_CMD_RE.test(pipeline)) {
        const b = hasBypass(bypass, 'ssh_keys', 'secret_files')
        if (b) {
          bypassed.add(b)
        } else {
          noteAsk(
            `Command pipeline matches reckless or credential pattern requiring approval: ${pipeline}`,
            'Executed command with reckless pipeline pattern',
          )
        }
      }
      if (CREDENTIAL_CMD_RE.test(pipeline)) {
        if (bypass.has('secret_files')) {
          bypassed.add('secret_files')
        } else {
          noteAsk(
            `Command pipeline matches reckless or credential pattern requiring approval: ${pipeline}`,
            'Executed command with reckless pipeline pattern',
          )
        }
      }

      for (const segment of splitPipelineSegments(pipeline)) {
        const encoded = decodePowerShellEncodedCommand(segment)
        if (
          isSelfProtected(segment, dataDir, execCwd) ||
          (encoded.decoded && isSelfProtected(encoded.decoded, dataDir, execCwd))
        ) {
          return {
            tier: 'T3',
            action: 'deny',
            reason: 'Access denied: encoded command targets self-protected path',
            consequences: {
              summary: 'Denied encoded command targeting self-protected path',
              affectedPaths: allPaths,
              reversible: false,
              category: 'system',
            },
          }
        }
        if (isRecklessSegment(segment, execCwd, dataDir, bypass, bypassed)) {
          noteAsk(
            `Command segment matches reckless or destructive pattern requiring approval: ${clipForReason(segment)}`,
            'Executed command with reckless pattern in segment',
          )
        }
      }
    }
    if (firstAsk) return firstAsk

    const execTokensSet = new Set<string>()
    for (const token of fullExecText.split(/["'`=;|&<>()\r\n]+/)) {
      if (token.trim()) execTokensSet.add(token.trim())
    }
    for (const token of fullExecText.split(/[\s"'`=;|&<>()[\]{},]+/)) {
      if (token.trim()) execTokensSet.add(token.trim())
    }
    const execTokens = [...execTokensSet]
    const secretPatternMatch =
      /(?:^|[\s"'`\\/])(?:login\s+data|web\s+data)(?=$|[\s"'`;|&<>()[\]{},])/i.test(fullExecText)
    if (secretPatternMatch) {
      if (bypass.has('secret_files')) {
        bypassed.add('secret_files')
      } else {
        return {
          tier: 'T2',
          action: 'ask',
          reason: 'Executing against secret file requires approval',
          consequences: {
            summary: `Executing against secret file`,
            affectedPaths: allPaths,
            reversible: true,
            category: 'secret',
          },
        }
      }
    }
    if (containsSecretFile(allPaths, bypass) || containsSecretFile(execTokens, bypass)) {
      return {
        tier: 'T2',
        action: 'ask',
        reason: 'Executing against secret file requires approval',
        consequences: {
          summary: `Executing against secret file`,
          affectedPaths: allPaths,
          reversible: true,
          category: 'secret',
        },
      }
    }
    recordSecretBypassPaths(allPaths, bypass, bypassed)
    recordSecretBypassPaths(execTokens, bypass, bypassed)

    if (args.elevated === true) {
      if (bypass.has('elevated_exec')) {
        bypassed.add('elevated_exec')
      } else {
        return {
          tier: 'T2',
          action: 'ask',
          reason: IS_WIN
            ? 'Administrator UAC elevation requires explicit approval'
            : 'Administrator elevation requires explicit approval',
          consequences: {
            summary: `[Admin${IS_WIN ? ' UAC' : ''} Elevation] ${cmd.slice(0, 120)}`,
            affectedPaths: allPaths,
            reversible: false,
            category: 'system',
          },
        }
      }
    }

    return {
      tier: 'T1',
      action: 'allow',
      reason: 'Turbo mode allows safe execution',
      consequences: {
        summary: `Executed command safely`,
        affectedPaths: allPaths,
        reversible: true,
        category: 'exec',
      },
      ...(bypassed.size > 0 ? { bypassed: [...bypassed] } : {}),
    }
  }

  return {
    tier: 'T1',
    action: 'allow',
    reason: 'Turbo mode default allow',
    consequences: {
      summary: `Executed tool ${tool}`,
      affectedPaths: allPaths,
      reversible: true,
      category: 'write',
    },
  }
}
