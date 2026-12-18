/**
 * CLI onboarding & diagnostics: `init`, `doctor`, `install-service`, `uninstall-service`.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { IS_LINUX, IS_MAC, IS_WIN } from '../platform.ts'
import type { McphConfig } from '../types.ts'

export interface DiagnosticCheck {
  readonly name: string
  readonly status: 'pass' | 'warn' | 'fail'
  readonly detail: string
}

export interface DoctorProbes {
  readonly platform?: NodeJS.Platform
  readonly envPath?: string
  readonly which?: (cmd: string) => string | undefined
  readonly fileExists?: (p: string) => boolean
  readonly httpGet?: (url: string) => Promise<{ readonly status: number; readonly body: string }>
  readonly runCmd?: (
    file: string,
    args: readonly string[],
  ) => { readonly ok: boolean; readonly output: string }
  readonly hasSqliteAuthorizer?: () => boolean
}

function defaultWhich(cmd: string): string | undefined {
  try {
    const tool = IS_WIN ? 'where.exe' : 'which'
    const out = execFileSync(tool, [cmd], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const first = out.split(/\r?\n/).find((l) => l.trim() !== '')
    return first?.trim()
  } catch {
    return undefined
  }
}

function defaultRunCmd(
  file: string,
  args: readonly string[],
): { readonly ok: boolean; readonly output: string } {
  try {
    const out = execFileSync(file, [...args], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, output: out.trim() }
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) }
  }
}

async function defaultHttpGet(
  url: string,
): Promise<{ readonly status: number; readonly body: string }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(3000) })
  const body = await res.text()
  return { status: res.status, body }
}

function findChrome(
  fileExists: (p: string) => boolean,
  which: (c: string) => string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === 'win32') {
    const candidates = [
      join(
        process.env.ProgramFiles ?? 'C:\\Program Files',
        'Google',
        'Chrome',
        'Application',
        'chrome.exe',
      ),
      join(
        process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
        'Google',
        'Chrome',
        'Application',
        'chrome.exe',
      ),
      join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]
    return candidates.find((p) => p && fileExists(p))
  }
  if (platform === 'darwin') {
    const macApp = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    return fileExists(macApp) ? macApp : which('google-chrome')
  }
  return which('google-chrome') ?? which('chromium') ?? which('chromium-browser')
}

function findCsc(fileExists: (p: string) => boolean): string | undefined {
  const winDir = process.env.WINDIR ?? 'C:\\Windows'
  const candidate = join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  return fileExists(candidate) ? candidate : undefined
}

export interface InitOptions {
  readonly cwd?: string
  readonly root?: string
  readonly examplePath?: string
  readonly probes?: DoctorProbes
}

export interface InitResult {
  readonly created: boolean
  readonly existed: boolean
  readonly configPath: string
  readonly checks: readonly DiagnosticCheck[]
  readonly connectorUrl: string
  readonly text: string
}

export function runInit(opts: InitOptions = {}): InitResult {
  const cwd = resolve(opts.cwd ?? process.cwd())
  const configPath = join(cwd, 'mcph.config.json')
  const examplePath = opts.examplePath ?? join(cwd, 'mcph.config.example.json')
  const probes = opts.probes ?? {}
  const platform = probes.platform ?? process.platform
  const which = probes.which ?? defaultWhich
  const fileExists = probes.fileExists ?? existsSync

  let created = false
  let existed = false
  if (fileExists(configPath)) {
    existed = true
  } else {
    let base: Record<string, unknown> = {
      roots: ['.'],
      publicPort: 7801,
      adminPort: 7802,
      fullComputerAccess: false,
      policyMode: 'strict',
      enableCodeMode: true,
    }
    if (fileExists(examplePath)) {
      try {
        const parsed = JSON.parse(readFileSync(examplePath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          base = parsed as Record<string, unknown>
        }
      } catch {}
    }
    if (opts.root) {
      base.roots = [resolve(opts.root)]
    }
    writeFileSync(configPath, `${JSON.stringify(base, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    })
    created = true
  }

  const checks: DiagnosticCheck[] = [
    { name: 'node', status: 'pass', detail: process.version },
    {
      name: 'rg',
      status: which('rg') ? 'pass' : 'warn',
      detail: which('rg') ?? 'not found on PATH (install ripgrep for fast code_query search)',
    },
    {
      name: 'git',
      status: which('git') ? 'pass' : 'warn',
      detail: which('git') ?? 'not found on PATH',
    },
    ...(platform === 'win32'
      ? [
          {
            name: 'csc.exe',
            status: (findCsc(fileExists) ? 'pass' : 'fail') as 'pass' | 'fail',
            detail: findCsc(fileExists) ?? 'missing .NET Framework 4.x 64-bit csc.exe',
          },
        ]
      : []),
    {
      name: 'chrome',
      status: findChrome(fileExists, which, platform) ? 'pass' : 'warn',
      detail:
        findChrome(fileExists, which, platform) ?? 'not found (browser tool needs Chrome/Chromium)',
    },
    {
      name: 'rtk',
      status: which('rtk') ? 'pass' : 'warn',
      detail: which('rtk') ?? 'optional: not found on PATH',
    },
    {
      name: 'tailscale',
      status: which('tailscale') ? 'pass' : 'warn',
      detail: which('tailscale') ?? 'not found on PATH (needed for Funnel remote HTTPS)',
    },
  ]

  const connectorUrl = 'http://127.0.0.1:7801/mcp'
  const lines = [
    created
      ? `Created ${configPath}`
      : `Kept existing ${configPath} (init never overwrites an existing config)`,
    'Checks:',
    ...checks.map((c) => `- [${c.status.toUpperCase()}] ${c.name}: ${c.detail}`),
    `Local MCP URL: ${connectorUrl}`,
  ]
  return { created, existed, configPath, checks, connectorUrl, text: lines.join('\n') }
}

export interface DoctorResult {
  readonly ok: boolean
  readonly checks: readonly DiagnosticCheck[]
  readonly text: string
}

export async function runDoctor(
  config: McphConfig,
  probes: DoctorProbes = {},
): Promise<DoctorResult> {
  const platform = probes.platform ?? process.platform
  const which = probes.which ?? defaultWhich
  const fileExists = probes.fileExists ?? existsSync
  const httpGet = probes.httpGet ?? defaultHttpGet
  const runCmd = probes.runCmd ?? defaultRunCmd
  const hasAuth =
    probes.hasSqliteAuthorizer ?? (() => typeof DatabaseSync.prototype.setAuthorizer === 'function')

  const checks: DiagnosticCheck[] = []
  checks.push({
    name: 'node',
    status: hasAuth() ? 'pass' : 'warn',
    detail: hasAuth()
      ? `${process.version} (SQLite setAuthorizer available)`
      : `${process.version} (missing DatabaseSync.setAuthorizer; code_query sql requires Node 24.22+ or 26.7+)`,
  })

  const missingRoots = config.roots.filter((r) => !fileExists(r))
  checks.push({
    name: 'roots',
    status: missingRoots.length === 0 ? 'pass' : 'fail',
    detail:
      missingRoots.length === 0
        ? `${config.roots.length} configured root(s) reachable`
        : `Missing root(s): ${missingRoots.join(', ')}`,
  })

  checks.push({
    name: 'rg',
    status: config.rgPath
      ? fileExists(config.rgPath)
        ? 'pass'
        : 'fail'
      : which('rg')
        ? 'pass'
        : 'warn',
    detail: config.rgPath ?? which('rg') ?? 'not found on PATH',
  })
  checks.push({
    name: 'git',
    status: which('git') ? 'pass' : 'warn',
    detail: which('git') ?? 'not found on PATH',
  })
  if (platform === 'win32') {
    const csc = findCsc(fileExists)
    checks.push({
      name: 'csc.exe',
      status: csc ? 'pass' : 'fail',
      detail: csc ?? 'missing .NET Framework 4.x 64-bit csc.exe',
    })
  }
  const chrome = findChrome(fileExists, which, platform)
  checks.push({
    name: 'chrome',
    status: chrome ? 'pass' : 'warn',
    detail: chrome ?? 'not found',
  })

  const healthUrl = `http://127.0.0.1:${config.publicPort}/healthz`
  try {
    const h = await httpGet(healthUrl)
    checks.push({
      name: 'healthz',
      status: h.status === 200 ? 'pass' : 'fail',
      detail: `${healthUrl} -> HTTP ${h.status}`,
    })
  } catch (err) {
    checks.push({
      name: 'healthz',
      status: 'warn',
      detail: `Server not reachable at ${healthUrl} (${err instanceof Error ? err.message : String(err)})`,
    })
  }

  const oauthUrl = `http://127.0.0.1:${config.publicPort}/.well-known/oauth-protected-resource`
  try {
    const o = await httpGet(oauthUrl)
    checks.push({
      name: 'oauth-discovery',
      status: o.status === 200 ? 'pass' : 'warn',
      detail: `${oauthUrl} -> HTTP ${o.status}`,
    })
  } catch {
    checks.push({
      name: 'oauth-discovery',
      status: 'warn',
      detail: `Not reachable at ${oauthUrl}`,
    })
  }

  const ts =
    which('tailscale') ??
    (platform === 'darwin' && fileExists('/Applications/Tailscale.app/Contents/MacOS/Tailscale')
      ? '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
      : undefined)
  if (ts) {
    const res = runCmd(ts, ['funnel', 'status'])
    checks.push({
      name: 'tailscale-funnel',
      status: res.ok ? 'pass' : 'warn',
      detail: res.output || 'checked',
    })
  } else {
    checks.push({ name: 'tailscale-funnel', status: 'warn', detail: 'tailscale CLI not found' })
  }

  if (platform === 'darwin') {
    const envPath = probes.envPath ?? process.env.PATH ?? ''
    const hasBrew = envPath.includes('/opt/homebrew/bin') || envPath.includes('/usr/local/bin')
    checks.push({
      name: 'macos-service-path',
      status: hasBrew ? 'pass' : 'warn',
      detail: hasBrew
        ? 'Homebrew PATH present'
        : 'PATH lacks /opt/homebrew/bin or /usr/local/bin (LaunchAgent plist needs EnvironmentVariables.PATH)',
    })
    checks.push({
      name: 'macos-screen-recording',
      status: 'warn',
      detail:
        'Grant Screen Recording to your terminal/node in System Settings -> Privacy & Security for look',
    })
  } else if (platform === 'linux') {
    const wm = which('wmctrl') ?? which('xdotool') ?? which('grim')
    checks.push({
      name: 'linux-desktop-tools',
      status: wm ? 'pass' : 'warn',
      detail:
        wm ??
        `Session=${process.env.XDG_SESSION_TYPE ?? 'unknown'}; install grim/scrot or wmctrl for look`,
    })
  }

  const ok = checks.every((c) => c.status !== 'fail')
  const text = checks.map((c) => `[${c.status.toUpperCase()}] ${c.name}: ${c.detail}`).join('\n')
  return { ok, checks, text }
}

export interface ServiceTemplateOptions {
  readonly rootDir: string
  readonly nodePath: string
  readonly entryPath: string
  readonly account?: string
  readonly configPath?: string
}

export function buildWindowsScheduledTaskScript(opts: ServiceTemplateOptions): {
  readonly install: string
  readonly uninstall: string
} {
  const esc = (s: string) => s.replaceAll("'", "''")
  const extraCfg = opts.configPath ? ` --config "${opts.configPath}"` : ''
  const argLine = `--headless "${opts.nodePath}" "${opts.entryPath}" start${extraCfg}`
  const install = [
    `$account = ${opts.account ? `'${esc(opts.account)}'` : '[Security.Principal.WindowsIdentity]::GetCurrent().Name'}`,
    `$action = New-ScheduledTaskAction -Execute "$env:WINDIR\\System32\\conhost.exe" -Argument '${esc(argLine)}' -WorkingDirectory '${esc(opts.rootDir)}'`,
    `$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account`,
    `$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited`,
    `$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval ([TimeSpan]::FromMinutes(1))`,
    `Register-ScheduledTask -TaskName 'mcpharness' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force`,
  ].join('\n')
  const uninstall = `Unregister-ScheduledTask -TaskName 'mcpharness' -Confirm:$false -ErrorAction SilentlyContinue`
  return { install, uninstall }
}

export function buildMacLaunchAgentPlist(opts: ServiceTemplateOptions): string {
  const args = [
    opts.nodePath,
    opts.entryPath,
    'start',
    ...(opts.configPath ? ['--config', opts.configPath] : []),
  ]
  const xmlEsc = (s: string) =>
    s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.mcpharness</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xmlEsc(a)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xmlEsc(opts.rootDir)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
`
}

export function buildLinuxSystemdUnit(opts: ServiceTemplateOptions): string {
  const cfg = opts.configPath ? ` --config "${opts.configPath}"` : ''
  return `[Unit]
Description=mcpharness MCP server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${opts.rootDir}
ExecStart="${opts.nodePath}" "${opts.entryPath}" start${cfg}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`
}

export function runInstallService(
  opts: ServiceTemplateOptions & { readonly dryRun?: boolean; readonly platform?: NodeJS.Platform },
): string {
  const platform = opts.platform ?? process.platform
  if (platform === 'win32') {
    const { install } = buildWindowsScheduledTaskScript(opts)
    if (!opts.dryRun) {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', install], {
        stdio: 'inherit',
        windowsHide: true,
      })
    }
    return install
  }
  if (platform === 'darwin') {
    const plist = buildMacLaunchAgentPlist(opts)
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', 'com.mcpharness.plist')
    if (!opts.dryRun) {
      mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true })
      writeFileSync(plistPath, plist, 'utf8')
      execFileSync('launchctl', ['load', plistPath], { stdio: 'inherit' })
    }
    return plist
  }
  if (platform === 'linux') {
    const unit = buildLinuxSystemdUnit(opts)
    const unitDir = join(homedir(), '.config', 'systemd', 'user')
    const unitPath = join(unitDir, 'mcpharness.service')
    if (!opts.dryRun) {
      mkdirSync(unitDir, { recursive: true })
      writeFileSync(unitPath, unit, 'utf8')
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' })
      execFileSync('systemctl', ['--user', 'enable', '--now', 'mcpharness.service'], {
        stdio: 'inherit',
      })
    }
    return unit
  }
  throw new Error(`Unsupported platform for install-service: ${platform}`)
}

export function runUninstallService(
  opts: ServiceTemplateOptions & { readonly dryRun?: boolean; readonly platform?: NodeJS.Platform },
): string {
  const platform = opts.platform ?? process.platform
  if (platform === 'win32') {
    const { uninstall } = buildWindowsScheduledTaskScript(opts)
    if (!opts.dryRun) {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', uninstall], {
        stdio: 'inherit',
        windowsHide: true,
      })
    }
    return uninstall
  }
  if (platform === 'darwin') {
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', 'com.mcpharness.plist')
    if (!opts.dryRun) {
      try {
        execFileSync('launchctl', ['unload', plistPath], { stdio: 'inherit' })
      } catch {}
      if (existsSync(plistPath)) unlinkSync(plistPath)
    }
    return `launchctl unload ${plistPath} && rm -f ${plistPath}`
  }
  if (platform === 'linux') {
    const unitPath = join(homedir(), '.config', 'systemd', 'user', 'mcpharness.service')
    if (!opts.dryRun) {
      try {
        execFileSync('systemctl', ['--user', 'disable', '--now', 'mcpharness.service'], {
          stdio: 'inherit',
        })
      } catch {}
      if (existsSync(unitPath)) unlinkSync(unitPath)
      try {
        execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' })
      } catch {}
    }
    return `systemctl --user disable --now mcpharness.service && rm -f ${unitPath}`
  }
  throw new Error(`Unsupported platform for uninstall-service: ${platform}`)
}
