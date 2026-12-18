/**
 * MCP JSON-RPC 2.0 over stdin/stdout (`node src/main.ts stdio`).
 * Stdout carries ONLY newline-delimited JSON-RPC frames; all logs go to stderr.
 */

import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { ensureNativeBinary } from '../native/build.ts'
import { BrowserManager } from './browser/browser.ts'
import { makeAgentOwnedPortChecker } from './browser/egress.ts'
import { CodeModeManager } from './codemode/codemode.ts'
import type { HarnessDb } from './db/db.ts'
import type { DataDirLock } from './db/lock.ts'
import { recoverOnStartup } from './db/recover.ts'
import { DesktopSidecar } from './desktop/sidecar.ts'
import { formatHarnessError } from './errors.ts'
import { resolveInRoots } from './fs/paths.ts'
import { AdminHandler } from './http/admin.ts'
import { ArtifactStore } from './http/artifacts.ts'
import { OAuthService } from './http/oauth.ts'
import { showConsentDialog } from './http/toast.ts'
import { JobManager } from './jobs/jobs.ts'
import { Logger } from './log.ts'
import { osLabel } from './platform.ts'
import { PolicyGate } from './policy/gate.ts'
import { shieldToolResult } from './retention/secrets.ts'
import { cleanOldSpills } from './retention/spill.ts'
import {
  discoverSkills,
  formatSkillsInstructions,
  loadGlobalRules,
  loadMcphRules,
  loadWorkspaceInstructions,
} from './skills/skills.ts'
import { createArtifactTool } from './tools/artifact.ts'
import { createBrowserTool } from './tools/browser.ts'
import { createCodeModeTool } from './tools/codemode.ts'
import { createDesktopTool } from './tools/desktop.ts'
import { createHostTool } from './tools/host.ts'
import { createLookTool } from './tools/look.ts'
import { ToolRegistry } from './tools/registry.ts'
import { createWorkflowTool } from './tools/workflow.ts'
import type { McphConfig, ToolDefinition, ToolResult } from './types.ts'

const STDIO_CLIENT_ID = 'cli_stdio_local'
const STDIO_FAMILY_ID = 'fam_stdio_local'
const STDIO_SESSION_ID = 'sess_stdio_local'

function writeStdoutFrame(frame: unknown): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

export async function runStdioServer(
  config: McphConfig,
  db: HarnessDb,
  lock: DataDirLock,
): Promise<void> {
  const jobwrapCs = resolve(import.meta.dirname, '../native/jobwrap.cs')
  const jobwrapExe = ensureNativeBinary('jobwrap', [jobwrapCs], { dataDir: config.dataDir })

  await recoverOnStartup(db)
  cleanOldSpills(config.dataDir)

  const now = Date.now()
  let cwd = config.roots[0] ?? process.cwd()
  if (config.defaultCwd) {
    try {
      cwd = resolveInRoots(config.defaultCwd, config.defaultCwd, config.roots, false)
    } catch {
      cwd = config.roots[0] ?? process.cwd()
    }
  }
  db.tx(() => {
    db.prepare(
      "INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris_json, auth_method, created_at) VALUES (?, 'mcph-stdio', '[]', 'none', ?)",
    ).run(STDIO_CLIENT_ID, now)
    db.prepare(
      "INSERT OR IGNORE INTO oauth_families (family_id, client_id, subject, scope, created_at) VALUES (?, ?, 'stdio-local', 'mcph', ?)",
    ).run(STDIO_FAMILY_ID, STDIO_CLIENT_ID, now)
    db.prepare(
      "INSERT OR IGNORE INTO mcp_sessions (session_id, family_id, protocol_version, cwd, created_at, last_seen_at) VALUES (?, ?, '2025-03-26', ?, ?, ?)",
    ).run(STDIO_SESSION_ID, STDIO_FAMILY_ID, cwd, now, now)
  })

  const logger = new Logger(join(config.dataDir, 'logs'))
  const jobs = new JobManager({ dataDir: config.dataDir, logger })
  let adminHandler: AdminHandler | undefined
  const gate = new PolicyGate({
    db,
    config,
    isOwnerPresent: () => adminHandler?.hasActiveOwner() ?? false,
  })
  const artifactStore = new ArtifactStore({ db, config })
  const browserManager = new BrowserManager({
    config,
    isAgentOwnedPort: makeAgentOwnedPortChecker(jobwrapExe),
  })
  const desktopSidecar = new DesktopSidecar({
    dataDir: config.dataDir,
    adminPort: config.adminPort,
  })
  const codeModeManager = new CodeModeManager({ holdMs: config.holdMs })

  const oauth = new OAuthService({
    db,
    config,
    getPublicBaseUrl: () => `http://127.0.0.1:${config.publicPort}`,
    consentPrompt: showConsentDialog,
    logger,
  })

  const extraTools: ToolDefinition[] = [
    createHostTool(config, db),
    createWorkflowTool(db, config, jobs),
    createArtifactTool(artifactStore, config),
    createBrowserTool(browserManager),
    createLookTool(desktopSidecar),
    createDesktopTool(desktopSidecar, {
      ownerDecisionPending: () =>
        (db
          .prepare(
            "SELECT 1 AS x FROM approvals WHERE status = 'pending' AND expires_at > ? LIMIT 1",
          )
          .get(Date.now()) as { x: number } | undefined) !== undefined,
    }),
  ]
  const registry = new ToolRegistry({ db, config, jobs, gate, extraTools })
  registry.register(
    createCodeModeTool(
      codeModeManager,
      async (toolName, args, ctx) => await registry.callTool(toolName, args, ctx),
      () => registry.listTools(),
    ),
  )

  const adminServer = createServer((req, res) => {
    void adminHandler?.handleRequest(req, res)
  })
  await new Promise<void>((resolveListen, rejectListen) => {
    adminServer.once('error', rejectListen)
    adminServer.listen(0, '127.0.0.1', () => {
      adminServer.removeListener('error', rejectListen)
      resolveListen()
    })
  })
  const addr = adminServer.address()
  const ephemeralAdminPort = typeof addr === 'object' && addr ? addr.port : config.adminPort

  adminHandler = new AdminHandler({
    db,
    adminPort: ephemeralAdminPort,
    gate,
    oauth,
    jobs,
    config,
    registry,
    onToolsChanged: () => {
      writeStdoutFrame({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    },
  })

  const linkInfo = AdminHandler.createBootstrapLink(db, ephemeralAdminPort)
  console.error(`mcph stdio ready. Admin console: ${linkInfo.url}`)

  let activeCwd = cwd
  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    await new Promise<void>((res) => adminServer.close(() => res()))
    oauth.close()
    await codeModeManager.dispose()
    await browserManager.close()
    await desktopSidecar.dispose()
    await jobs.dispose()
    db.close()
    lock.release()
    process.exit(0)
  }

  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let rpc: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        writeStdoutFrame({
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Invalid JSON-RPC request' },
          id: null,
        })
        return
      }
      rpc = parsed as Record<string, unknown>
    } catch {
      writeStdoutFrame({
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error' },
        id: null,
      })
      return
    }

    const rpcId = rpc.id !== undefined ? rpc.id : null
    const methodVal = rpc.method
    const params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as Record<
      string,
      unknown
    >

    if (methodVal === 'notifications/initialized') return

    if (methodVal === 'ping') {
      writeStdoutFrame({ jsonrpc: '2.0', id: rpcId, result: {} })
      return
    }

    if (methodVal === 'initialize') {
      const repoGuidance = loadWorkspaceInstructions([activeCwd, process.cwd()], 2500)
      const globalRules = loadGlobalRules(undefined, 4500)
      const mcphRules = loadMcphRules(config.dataDir)
      const skillsCatalog = formatSkillsInstructions(discoverSkills(config.skillDirs, activeCwd))
      const bypassLine = config.policyBypass?.length
        ? `\nPolicyBypass: ${config.policyBypass.join(', ')}`
        : ''
      const instructions = [
        `OS: ${osLabel()}\nDefaultCwd: ${activeCwd}\nRoots: ${config.roots.join(', ')}\nPolicyMode: ${config.policyMode}${bypassLine}`,
        repoGuidance,
        globalRules,
        mcphRules ? `[mcph rules]\n${mcphRules}` : '',
        skillsCatalog,
      ]
        .filter(Boolean)
        .join('\n\n')
      const requestedProto =
        typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      const supported = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
      const protocolVersion = supported.has(requestedProto) ? requestedProto : '2025-03-26'
      writeStdoutFrame({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'mcph', version: '1.0.0' },
          instructions,
        },
      })
      return
    }

    if (methodVal === 'tools/list') {
      writeStdoutFrame({
        jsonrpc: '2.0',
        id: rpcId,
        result: { tools: registry.listTools() },
      })
      return
    }

    if (methodVal === 'tools/call') {
      const toolName = String(params.name ?? '')
      const toolArgs = params.arguments ?? {}
      const controller = new AbortController()
      const holdTimer = setTimeout(() => controller.abort(), config.holdMs)
      const maskResult = (r: ToolResult): ToolResult =>
        config.policyBypass?.includes('secret_masking') ? r : shieldToolResult(r)
      try {
        const res = await registry.callTool(toolName, toolArgs, {
          callId: `call_${randomUUID()}`,
          sessionId: STDIO_SESSION_ID,
          familyId: STDIO_FAMILY_ID,
          clientId: STDIO_CLIENT_ID,
          cwd: activeCwd,
          setCwd: (next) => {
            activeCwd = next
          },
          signal: controller.signal,
        })
        writeStdoutFrame({
          jsonrpc: '2.0',
          id: rpcId,
          result: maskResult(res),
        })
      } catch (err) {
        writeStdoutFrame({
          jsonrpc: '2.0',
          id: rpcId,
          result: maskResult({
            content: [{ type: 'text', text: formatHarnessError(err) }],
            isError: true,
          }),
        })
      } finally {
        clearTimeout(holdTimer)
      }
      return
    }

    if (rpcId !== null) {
      writeStdoutFrame({
        jsonrpc: '2.0',
        error: { code: -32601, message: `Method not found: ${String(methodVal)}` },
        id: rpcId,
      })
    }
  })

  rl.on('close', () => {
    void shutdown()
  })
}
