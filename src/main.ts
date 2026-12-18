/**
 * CLI and server entrypoint for mcph.
 */

import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensureNativeBinary } from '../native/build.ts'
import { BrowserManager } from './browser/browser.ts'
import { makeAgentOwnedPortChecker } from './browser/egress.ts'
import { runDoctor, runInit, runInstallService, runUninstallService } from './cli/ops.ts'
import { CodeModeManager } from './codemode/codemode.ts'
import { detectTailscaleHostnameAsync, loadConfig } from './config.ts'
import { openDatabase } from './db/db.ts'
import { acquireDataDirLock } from './db/lock.ts'
import { recoverOnStartup } from './db/recover.ts'
import { DesktopSidecar } from './desktop/sidecar.ts'
import { AdminHandler } from './http/admin.ts'
import { ArtifactStore } from './http/artifacts.ts'
import { McpHandler } from './http/mcp.ts'
import { OAuthService } from './http/oauth.ts'
import { HttpHarnessServer } from './http/server.ts'
import { showConsentDialog } from './http/toast.ts'
import { JobManager } from './jobs/jobs.ts'
import { Logger } from './log.ts'
import { IS_WIN } from './platform.ts'
import { PolicyGate } from './policy/gate.ts'
import { cleanOldSpills } from './retention/spill.ts'
import { discoverSkills } from './skills/skills.ts'
import { runStdioServer } from './stdio.ts'
import { createArtifactTool } from './tools/artifact.ts'
import { createBrowserTool } from './tools/browser.ts'
import { createCodeModeTool } from './tools/codemode.ts'
import { createDesktopTool } from './tools/desktop.ts'
import { createHostTool } from './tools/host.ts'
import { createLookTool } from './tools/look.ts'
import { ToolRegistry } from './tools/registry.ts'
import { createWorkflowTool } from './tools/workflow.ts'
import type { ToolDefinition } from './types.ts'

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  // `npm start -- --config X` passes flags with no subcommand: that means start.
  const command = argv[0] === undefined || argv[0].startsWith('-') ? 'start' : argv[0]

  if (command === 'init') {
    const rootIdx = argv.indexOf('--root')
    const root = rootIdx >= 0 ? argv[rootIdx + 1] : undefined
    const res = runInit({ root })
    console.log(res.text)
    return
  }

  if (command === 'install-service' || command === 'uninstall-service') {
    const dryRun = argv.includes('--dry-run')
    const cfgIdx = argv.indexOf('--config')
    const configPath = cfgIdx >= 0 ? argv[cfgIdx + 1] : undefined
    const opts = {
      rootDir: resolve(import.meta.dirname, '..'),
      nodePath: process.execPath,
      entryPath: resolve(import.meta.dirname, 'main.ts'),
      ...(configPath ? { configPath: resolve(configPath) } : {}),
      dryRun,
    }
    const out = command === 'install-service' ? runInstallService(opts) : runUninstallService(opts)
    console.log(out)
    return
  }

  const config = loadConfig(argv)

  if (command === 'doctor') {
    const res = await runDoctor(config)
    console.log(res.text)
    if (!res.ok) process.exit(1)
    return
  }

  if (command === 'admin-link') {
    const db = openDatabase(config.dataDir)
    const linkInfo = AdminHandler.createBootstrapLink(db, config.adminPort)
    console.log(linkInfo.url)
    db.close()
    return
  }

  if (command === 'supervise') {
    if (!IS_WIN) {
      console.log(
        'Supervised launcher.exe is Windows-only; use systemd/launchd or `npm start` on POSIX.',
      )
      return
    }
    const launcherCs = resolve(import.meta.dirname, '../native/launcher.cs')
    const launcherExe = ensureNativeBinary('launcher', [launcherCs], {
      dataDir: config.dataDir,
      target: 'winexe',
    })
    const rootDir = resolve(import.meta.dirname, '..')
    const child = spawn(
      launcherExe,
      [`--root=${rootDir}`, `--node=${process.execPath}`, ...argv.slice(1)],
      { detached: true, stdio: 'ignore', windowsHide: true },
    )
    child.unref()
    console.log(
      `mcph launcher started (pid ${child.pid ?? 'unknown'}). Logs: ${join(config.dataDir, 'logs')}`,
    )
    return
  }

  if (command === 'stdio') {
    const lock = acquireDataDirLock(config.dataDir, { mode: 'stdio' })
    process.on('exit', () => lock.release())
    const db = openDatabase(config.dataDir)
    await runStdioServer(config, db, lock)
    return
  }

  if (command === 'start' || command === '') {
    const lock = acquireDataDirLock(config.dataDir, {
      mode: 'http',
      publicPort: config.publicPort,
    })
    process.on('exit', () => lock.release())
    const db = openDatabase(config.dataDir)
    const jobwrapCs = resolve(import.meta.dirname, '../native/jobwrap.cs')
    const jobwrapExe = ensureNativeBinary('jobwrap', [jobwrapCs], { dataDir: config.dataDir })

    await recoverOnStartup(db)
    cleanOldSpills(config.dataDir)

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

    const extraTools: ToolDefinition[] = [
      createHostTool(config, db),
      createWorkflowTool(db, config, jobs),
      createArtifactTool(artifactStore, config),
      createBrowserTool(browserManager),
      createLookTool(desktopSidecar),
      createDesktopTool(desktopSidecar, {
        ownerDecisionPending: () =>
          oauth.hasActiveConsentPrompt() ||
          oauth.listPendingConsents().length > 0 ||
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

    const oauth = new OAuthService({
      db,
      config,
      getPublicBaseUrl: (req) => {
        const host = req.headers.host ?? config.devHost ?? `127.0.0.1:${config.publicPort}`
        const proto =
          req.headers['x-forwarded-proto'] === 'https' || host.endsWith('.ts.net')
            ? 'https'
            : 'http'
        return `${proto}://${host}`
      },
      consentPrompt: showConsentDialog,
      logger,
    })
    const skills = discoverSkills(config.skillDirs, config.defaultCwd)

    let mcpHandler!: McpHandler
    adminHandler = new AdminHandler({
      db,
      adminPort: config.adminPort,
      gate,
      oauth,
      jobs,
      config,
      registry,
      onToolsChanged: () => mcpHandler.notifyToolsListChanged(),
    })

    mcpHandler = new McpHandler({
      db,
      config,
      oauth,
      registry,
      skills,
      logger,
      artifactStore,
    })

    const server = new HttpHarnessServer({
      config,
      oauth,
      mcpHandler,
      adminHandler,
      artifactStore,
      logger,
      refreshTailscaleHostname: detectTailscaleHostnameAsync,
    })

    const ports = await server.start()
    console.log(
      `MCP Harness started on public port ${ports.publicPort} and admin port ${ports.adminPort}`,
    )

    let tsPoll: ReturnType<typeof setInterval> | null = null
    if (!config.tailscaleHostname && !config.allowNoTailscale) {
      tsPoll = setInterval(() => {
        void server.refreshTailscaleHost().then((host) => {
          if (host) {
            console.log(`Detected Tailscale hostname: ${host}`)
            if (tsPoll) {
              clearInterval(tsPoll)
              tsPoll = null
            }
          }
        })
      }, 15_000)
      tsPoll.unref()
    }

    let shuttingDown = false
    const shutdown = async () => {
      if (shuttingDown) return
      shuttingDown = true

      if (tsPoll) {
        clearInterval(tsPoll)
        tsPoll = null
      }
      console.log('Shutting down gracefully...')
      await server.close()
      oauth.close()
      await codeModeManager?.dispose()
      await browserManager.close()
      await desktopSidecar.dispose()
      await jobs.dispose()
      db.close()
      lock.release()
      process.exit(0)
    }

    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    return
  }

  console.error(`Unknown command: ${command}`)
  process.exit(1)
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  main().catch((err) => {
    console.error('Fatal error:', err)
    process.exit(1)
  })
}
