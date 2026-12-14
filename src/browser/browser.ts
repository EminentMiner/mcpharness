/**
 * Browser manager coordinating CDP client sessions, navigation, actions, evaluation, and request interception.
 */

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { HarnessError } from '../errors.ts'
import type { McphConfig } from '../types.ts'
import { CdpClient } from './cdp.ts'
import {
  buildElementRectScript,
  buildResolveTargetScript,
  buildSelectOptionScript,
  buildSnapshotScript,
  type DomSnapshotResult,
} from './dom.ts'
import {
  type AgentOwnedPortCheck,
  allowedLocalPorts,
  assertUrlAllowed,
  type EgressOptions,
  isUrlAllowed,
} from './egress.ts'

export interface BrowserManagerOptions {
  readonly config: McphConfig
  readonly executablePath?: string
  readonly headless?: boolean
  readonly profileDir?: string
  readonly navTimeoutMs?: number
  /** Allows loopback ports served by processes the agent started (see makeAgentOwnedPortChecker). */
  readonly isAgentOwnedPort?: AgentOwnedPortCheck
}

interface TabInfo {
  readonly tabId: string
  url: string
  title: string
  active: boolean
  sessionId?: string
}

interface ViewportState {
  readonly width: number
  readonly height: number
  readonly deviceScaleFactor: number
  readonly mobile: boolean
}

interface TrackedRequest {
  readonly url: string
  readonly type: string
  readonly method: string
}

export type LogLevel = 'error' | 'warn' | 'log'

interface LogEntry {
  seq: number
  readonly level: LogLevel
  readonly kind: 'console' | 'exception' | 'network'
  readonly text: string
  count: number
}

interface TabLog {
  entries: LogEntry[]
  nextSeq: number
  /** Highest seq already reported by takeNewIssues / getLogs. */
  cursor: number
}

const LOG_RING_SIZE = 200
const MAX_SHOT_WIDTH = 1280
const MAX_SHOT_HEIGHT = 8192
const JPEG_QUALITY = 70
const DEFAULT_VIEWPORT: ViewportState = {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n))

type KeyDef = { readonly code: string; readonly vk: number; readonly text?: string }
const NAMED_KEYS: Record<string, KeyDef> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', vk: 9 },
  Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', vk: 46 },
  ' ': { code: 'Space', vk: 32, text: ' ' },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
  Shift: { code: 'ShiftLeft', vk: 16 },
  Control: { code: 'ControlLeft', vk: 17 },
  Alt: { code: 'AltLeft', vk: 18 },
}

/** Map a key name ("a", "Enter", "ArrowLeft", "Space", "F5") to CDP key event fields. */
function resolveKey(input: string): { readonly key: string } & KeyDef {
  const key = input === 'Space' ? ' ' : input
  const named = NAMED_KEYS[key]
  if (named) return { key, ...named }
  if (/^F([1-9]|1[0-2])$/.test(key)) return { key, code: key, vk: 111 + Number(key.slice(1)) }
  if (key.length === 1) {
    const upper = key.toUpperCase()
    if (/[a-z]/i.test(key)) return { key, code: `Key${upper}`, vk: upper.charCodeAt(0), text: key }
    if (/[0-9]/.test(key)) return { key, code: `Digit${key}`, vk: key.charCodeAt(0), text: key }
    return { key, code: '', vk: 0, text: key }
  }
  return { key, code: key, vk: 0 }
}

function parseImageDimensions(
  buf: Buffer,
  format: 'png' | 'jpeg',
): { readonly width: number; readonly height: number } | undefined {
  if (format === 'png') {
    if (
      buf.length >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    return undefined
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2
    while (offset + 4 < buf.length) {
      while (offset < buf.length && buf[offset] === 0xff) offset++
      if (offset >= buf.length) break
      const marker = buf[offset] ?? 0
      offset++
      if (marker === 0xd9 || marker === 0xda) break
      if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x00 || marker === 0x01) continue
      if (offset + 2 > buf.length) break
      const segLen = buf.readUInt16BE(offset)
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= buf.length) {
          return { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) }
        }
        break
      }
      if (segLen < 2) break
      offset += segLen
    }
  }
  return undefined
}
export class BrowserManager {
  readonly config: McphConfig
  private executablePath?: string
  private headless: boolean
  private profileDir: string
  private navTimeoutMs: number
  private client?: CdpClient
  private launching?: Promise<CdpClient>
  private tabsMap = new Map<string, TabInfo>()
  private targetToTab = new Map<string, string>()
  private tabReady = new Map<string, Promise<void>>()
  private logsByTab = new Map<string, TabLog>()
  private requestsByTab = new Map<string, Map<string, TrackedRequest>>()
  private viewportsByTab = new Map<string, ViewportState>()
  private heldButtons = new Map<string, number>()
  private touchTabs = new Set<string>()
  private readonly egressOptions: EgressOptions

  constructor(options: BrowserManagerOptions) {
    this.config = options.config
    this.executablePath = options.executablePath
    this.headless = options.headless ?? true
    this.profileDir = options.profileDir ?? join(this.config.dataDir, 'browser', 'profile')
    this.navTimeoutMs = options.navTimeoutMs ?? 30000
    this.egressOptions = { isAgentOwnedPort: options.isAgentOwnedPort }
  }

  private tabLog(sessionId: string): TabLog {
    let log = this.logsByTab.get(sessionId)
    if (!log) {
      log = { entries: [], nextSeq: 0, cursor: 0 }
      this.logsByTab.set(sessionId, log)
    }
    return log
  }

  private addLog(sessionId: string, level: LogLevel, kind: LogEntry['kind'], text: string): void {
    const log = this.tabLog(sessionId)
    const last = log.entries[log.entries.length - 1]
    if (last && last.kind === kind && last.level === level && last.text === text) {
      last.count++
      last.seq = ++log.nextSeq
      return
    }
    log.entries.push({ seq: ++log.nextSeq, level, kind, text, count: 1 })
    if (log.entries.length > LOG_RING_SIZE) log.entries.shift()
  }

  private resetLog(sessionId: string): void {
    const log = this.tabLog(sessionId)
    log.entries = []
    log.cursor = log.nextSeq
  }

  private static fmt(e: LogEntry): string {
    return e.count > 1 ? `${e.text} (x${e.count})` : e.text
  }

  /** Recent log lines for the `console` action; marks everything as seen. */
  getLogs(args: {
    readonly level?: 'error' | 'warn' | 'all'
    readonly limit?: number
    readonly tabId?: string
  }): {
    readonly lines: readonly string[]
    readonly total: number
  } {
    const log = this.tabLog(this.resolveTabSession(args.tabId))
    const min = args.level === 'error' ? 2 : args.level === 'warn' ? 1 : 0
    const rank = (l: LogLevel): number => (l === 'error' ? 2 : l === 'warn' ? 1 : 0)
    const matched = log.entries.filter((e) => rank(e.level) >= min)
    const limit = clamp(Math.round(args.limit ?? 50), 1, LOG_RING_SIZE)
    log.cursor = log.nextSeq
    return { lines: matched.slice(-limit).map(BrowserManager.fmt), total: matched.length }
  }

  /**
   * Compact summary of error-level entries (exceptions, console.error, HTTP 4xx/5xx, failed loads)
   * not yet reported since the previous call. Returns undefined when nothing is new.
   */
  takeNewIssues(tabId?: string): string | undefined {
    let sessionId: string
    try {
      sessionId = this.resolveTabSession(tabId)
    } catch {
      return undefined
    }
    const log = this.logsByTab.get(sessionId)
    if (!log || log.cursor >= log.nextSeq) return undefined
    const fresh = log.entries.filter((e) => e.seq > log.cursor)
    log.cursor = log.nextSeq
    const errors = fresh.filter((e) => e.level === 'error')
    const warns = fresh.filter((e) => e.level === 'warn').length
    if (errors.length === 0 && warns === 0) return undefined
    const shown = errors.slice(-8).map((e) => BrowserManager.fmt(e).slice(0, 300))
    const more = errors.length - shown.length
    const head = `[new since last call: ${errors.length} error${errors.length === 1 ? '' : 's'}${warns ? `, ${warns} warning${warns === 1 ? '' : 's'}` : ''}]`
    return [
      head,
      ...shown,
      ...(more > 0 ? [`(+${more} more; see browser action=console)`] : []),
    ].join('\n')
  }

  /**
   * Shares one launch across concurrent first calls so only one Chrome opens the profile.
   */
  private async ensureClient(): Promise<CdpClient> {
    if (this.client && !this.client.closed) {
      return this.client
    }
    if (this.client) {
      // Chrome died: its tabs and sessions are gone, so stale entries would shadow the relaunch.
      this.client = undefined
      this.clearTabState()
    }
    if (!this.launching) {
      this.launching = this.launchClient().finally(() => {
        this.launching = undefined
      })
    }
    return this.launching
  }

  /**
   * Installs CDP event handlers before discovery so existing targets are seen.
   * Each target stays paused until Fetch interception is active. Setup failure closes the target or leaves it paused.
   * Publishes the client only after attached tabs are ready.
   */
  private async launchClient(): Promise<CdpClient> {
    if (!existsSync(this.profileDir)) {
      mkdirSync(this.profileDir, { recursive: true })
    }

    const args = [
      '--remote-debugging-pipe',
      ...(this.headless !== false ? ['--headless=new'] : []),
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      'about:blank',
    ]

    const client = await CdpClient.launch({
      executablePath: this.executablePath,
      args,
    })
    try {
      client.on('Target.attachedToTarget', (params) => {
        const targetInfo = params.targetInfo as Record<string, unknown> | undefined
        const sessionId = params.sessionId as string | undefined
        if (!targetInfo || !sessionId) return
        const isPage = targetInfo.type === 'page'
        const waiting = Boolean(params.waitingForDebugger)

        const setup = async (): Promise<void> => {
          try {
            await client.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId)
          } catch {
            if (isPage) {
              await client
                .send('Target.closeTarget', { targetId: targetInfo.targetId as string })
                .catch(() => {})
            }
            return
          }
          if (isPage) {
            const targetId = targetInfo.targetId as string
            this.targetToTab.set(targetId, sessionId)
            this.tabsMap.set(sessionId, {
              tabId: sessionId,
              url: (targetInfo.url as string) || 'about:blank',
              title: (targetInfo.title as string) || '',
              active: true,
              sessionId,
            })
            await client.send('Page.enable', {}, sessionId).catch(() => {})
            await client.send('DOM.enable', {}, sessionId).catch(() => {})
            await client.send('Runtime.enable', {}, sessionId).catch(() => {})
            await client.send('Network.enable', {}, sessionId).catch(() => {})
            await client
              .send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId)
              .catch(() => {})
            await client.send('ServiceWorker.disable', {}, sessionId).catch(() => {})
            if (this.headless) {
              this.viewportsByTab.set(sessionId, DEFAULT_VIEWPORT)
              await client
                .send(
                  'Emulation.setDeviceMetricsOverride',
                  { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
                  sessionId,
                )
                .catch(() => {})
            }
          }
          if (waiting)
            await client.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {})
        }

        const ready = setup().catch(() => {})
        if (isPage) this.tabReady.set(sessionId, ready)
      })

      client.on('Target.detachedFromTarget', (params) => {
        const sessionId = params.sessionId as string | undefined
        if (sessionId) this.forgetTab(sessionId)
      })

      client.on('Runtime.consoleAPICalled', (params, sessionId) => {
        if (!sessionId) return
        const type = String(params.type ?? '')
        const level: LogLevel =
          type === 'error' || type === 'assert' ? 'error' : type === 'warning' ? 'warn' : 'log'
        const argsList = Array.isArray(params.args) ? params.args : []
        const text = argsList
          .map((a) => {
            const item = a as {
              value?: unknown
              description?: string
              preview?: { properties?: Array<{ name?: string; value?: string }> }
            }
            if (item.value !== undefined) return String(item.value)
            if (item.description && item.description !== 'Object') return item.description
            if (item.preview?.properties?.length) {
              return `{${item.preview.properties.map((p) => `${p.name}: ${p.value}`).join(', ')}}`
            }
            return item.description ?? ''
          })
          .join(' ')
          .slice(0, 400)
        this.addLog(
          sessionId,
          level,
          'console',
          `[console.${level === 'warn' ? 'warn' : type}] ${text}`,
        )
      })

      client.on('Runtime.exceptionThrown', (params, sessionId) => {
        if (!sessionId) return
        const details = params.exceptionDetails as
          | {
              text?: string
              url?: string
              lineNumber?: number
              exception?: { description?: string }
            }
          | undefined
        const desc = details?.exception?.description
        const loc =
          !desc && details?.url && typeof details.lineNumber === 'number'
            ? ` (${details.url}:${details.lineNumber + 1})`
            : ''
        const msg = ((desc ?? details?.text ?? 'Uncaught exception') + loc)
          .replace(/\s*\n\s*/g, ' | ')
          .slice(0, 500)
        this.addLog(sessionId, 'error', 'exception', `[exception] ${msg}`)
      })

      client.on('Page.javascriptDialogOpening', (params, sessionId) => {
        if (!sessionId) return
        this.addLog(
          sessionId,
          'warn',
          'console',
          `[dialog] ${String(params.type)}: ${String(params.message ?? '').slice(0, 200)} (auto-accepted)`,
        )
        client.send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {})
      })

      client.on('Network.requestWillBeSent', (params, sessionId) => {
        if (!sessionId) return
        const requestId = params.requestId as string | undefined
        const req = params.request as { url?: string; method?: string } | undefined
        if (!requestId || !req?.url) return
        let reqMap = this.requestsByTab.get(sessionId)
        if (!reqMap) {
          reqMap = new Map()
          this.requestsByTab.set(sessionId, reqMap)
        }
        if (reqMap.size >= 200) {
          const oldest = reqMap.keys().next().value
          if (oldest) reqMap.delete(oldest)
        }
        reqMap.set(requestId, {
          url: req.url,
          type: String(params.type ?? 'Other'),
          method: String(req.method ?? 'GET'),
        })
      })

      client.on('Network.loadingFailed', (params, sessionId) => {
        if (!sessionId || params.canceled === true) return
        const errText = String(params.errorText ?? 'loading failed')
        const requestId = params.requestId as string | undefined
        const reqInfo = requestId ? this.requestsByTab.get(sessionId)?.get(requestId) : undefined
        const suffix = reqInfo ? ` (${reqInfo.type}: ${reqInfo.url.slice(0, 300)})` : ''
        const policy = errText.includes('ERR_BLOCKED_BY_CLIENT')
          ? ` [egress policy; allowed local ports: ${allowedLocalPorts(this.config).join(', ') || 'none'}]`
          : ''
        this.addLog(sessionId, 'error', 'network', `[network] ${errText}${suffix}${policy}`)
      })

      client.on('Network.responseReceived', (params, sessionId) => {
        if (!sessionId) return
        const resp = params.response as { status?: number; url?: string } | undefined
        if (
          resp &&
          typeof resp.status === 'number' &&
          resp.status >= 400 &&
          !/\/favicon\.ico(\?|$)/.test(resp.url ?? '')
        ) {
          const requestId = params.requestId as string | undefined
          const reqInfo = requestId ? this.requestsByTab.get(sessionId)?.get(requestId) : undefined
          const methodPrefix = reqInfo ? `${reqInfo.method} ` : ''
          this.addLog(
            sessionId,
            'error',
            'network',
            `[HTTP ${resp.status}] ${methodPrefix}${(resp.url ?? '').slice(0, 300)}`,
          )
        }
      })

      client.on('Target.targetInfoChanged', (params) => {
        const targetInfo = params.targetInfo as Record<string, unknown> | undefined
        if (!targetInfo) return
        const targetId = targetInfo.targetId as string
        const url = targetInfo.url as string
        const title = targetInfo.title as string
        const sessionId = this.targetToTab.get(targetId)
        const tab = sessionId ? this.tabsMap.get(sessionId) : undefined
        if (tab) {
          if (url) tab.url = url
          if (title !== undefined) tab.title = title
        }
      })

      client.on('Fetch.requestPaused', async (params, sessionId) => {
        if (client.closed) return
        const requestId = params.requestId as string
        const request = params.request as { url?: string } | undefined
        const url = request?.url || ''

        try {
          const allowed = await isUrlAllowed(url, this.config, this.egressOptions)
          if (!allowed.allowed) {
            await client.send(
              'Fetch.failRequest',
              {
                requestId,
                errorReason: 'BlockedByClient',
              },
              sessionId,
            )
          } else {
            await client.send('Fetch.continueRequest', { requestId }, sessionId)
          }
        } catch {
          try {
            await client.send(
              'Fetch.failRequest',
              { requestId, errorReason: 'BlockedByClient' },
              sessionId,
            )
          } catch {}
        }
      })

      await client.send('Target.setDiscoverTargets', { discover: true })
      await client.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      })

      for (let i = 0; i < 30; i++) {
        if (this.tabsMap.size > 0) break
        await sleep(100)
      }

      if (this.tabsMap.size === 0) {
        try {
          await client.send('Target.createTarget', { url: 'about:blank' })
          for (let i = 0; i < 30; i++) {
            if (this.tabsMap.size > 0) break
            await sleep(100)
          }
        } catch {}
      }

      await Promise.all([...this.tabReady.values()])
      this.client = client
      return client
    } catch (err) {
      this.client = client
      await this.close().catch(() => {})
      throw err
    }
  }

  private forgetTab(sessionId: string): void {
    for (const [targetId, sid] of this.targetToTab) {
      if (sid === sessionId) this.targetToTab.delete(targetId)
    }
    this.tabsMap.delete(sessionId)
    this.tabReady.delete(sessionId)
    this.logsByTab.delete(sessionId)
    this.requestsByTab.delete(sessionId)
    this.viewportsByTab.delete(sessionId)
    this.heldButtons.delete(sessionId)
    this.touchTabs.delete(sessionId)
  }

  private resolveTabSession(tabId?: string): string {
    if (tabId) {
      const tab = this.tabsMap.get(tabId)
      if (tab) return tab.sessionId ?? tabId
      throw new HarnessError(`Unknown tab_id: ${tabId}`, 'INVALID_ARGS', {
        hint: 'Call browser(action="tabs") to list valid tab_id values, or omit tab_id for the default tab.',
      })
    }
    for (const [id, tab] of this.tabsMap.entries()) {
      return tab.sessionId ?? id
    }
    throw new HarnessError('No active browser tab found', 'BROWSER_NOT_RUNNING', {
      hint: 'Call browser(action="new_tab") or browser(action="goto", url=...) to open a tab.',
    })
  }

  /** Ensure the browser is running and resolve a tab (default: first) that is fully set up. */
  private async session(tabId?: string): Promise<{ client: CdpClient; sessionId: string }> {
    const client = await this.ensureClient()
    const sessionId = this.resolveTabSession(tabId)
    await this.tabReady.get(sessionId)
    if (!this.tabsMap.has(sessionId)) {
      throw new HarnessError('Browser tab is no longer available', 'BROWSER_NOT_RUNNING', {
        hint: 'The tab closed or could not be set up. Call browser(action="new_tab") or browser(action="goto", url=...).',
      })
    }
    return { client, sessionId }
  }

  private async evalInIsolatedWorld<T>(
    client: CdpClient,
    sessionId: string,
    worldName: string,
    expression: string,
  ): Promise<T | undefined> {
    const frameTreeRes = await client.send<{ frameTree: { frame: { id: string } } }>(
      'Page.getFrameTree',
      {},
      sessionId,
    )
    const frameId = frameTreeRes.frameTree.frame.id
    const isolatedRes = await client.send<{
      result?: { executionContextId: number }
      executionContextId?: number
    }>('Page.createIsolatedWorld', { frameId, worldName }, sessionId)
    const contextId = isolatedRes.result?.executionContextId ?? isolatedRes.executionContextId
    if (!contextId) {
      throw new HarnessError(`Failed to create isolated world (${worldName})`, 'EVAL_ERROR', {
        hint: 'Ensure the page is still open and retry the action.',
      })
    }
    const evalRes = await client.send<{ result: { value?: T } }>(
      'Runtime.evaluate',
      { expression, contextId, returnByValue: true, awaitPromise: true },
      sessionId,
    )
    return evalRes.result?.value
  }

  async goto(
    url: string,
    tabId?: string,
  ): Promise<{ readonly tabId: string; readonly url: string; readonly title: string }> {
    await assertUrlAllowed(url, this.config, this.egressOptions)
    const { client, sessionId } = await this.session(tabId)
    const isReload = this.tabsMap.get(sessionId)?.url === url

    this.resetLog(sessionId)

    let handler: ((_params: Record<string, unknown>, evSessionId?: string) => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const loadPromise = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        if (handler) client.off('Page.loadEventFired', handler)
        reject(
          new HarnessError(
            `Navigation to ${url} timed out after ${this.navTimeoutMs}ms`,
            'NAV_TIMEOUT',
            {
              hint: 'Verify the server is reachable and responds within the navigation timeout.',
            },
          ),
        )
      }, this.navTimeoutMs)

      handler = (_params: Record<string, unknown>, evSessionId?: string) => {
        if (!evSessionId || evSessionId === sessionId) {
          if (timer) clearTimeout(timer)
          if (handler) client.off('Page.loadEventFired', handler)
          resolve()
        }
      }
      client.on('Page.loadEventFired', handler)
    })
    loadPromise.catch(() => {})

    try {
      const navRes = isReload
        ? await client
            .send('Page.reload', { ignoreCache: true }, sessionId)
            .then(() => ({}) as { frameId?: string; loaderId?: string; errorText?: string })
        : await client.send<{ frameId?: string; loaderId?: string; errorText?: string }>(
            'Page.navigate',
            { url },
            sessionId,
          )
      if (navRes?.errorText) {
        const isBlocked = navRes.errorText.includes('ERR_BLOCKED_BY_CLIENT')
        throw new HarnessError(
          `Navigation to ${url} failed: ${navRes.errorText}`,
          isBlocked ? 'BROWSER_BLOCKED_URL' : 'NAV_TIMEOUT',
          {
            hint: isBlocked
              ? `Blocked by browser egress policy. Allowed local ports: ${allowedLocalPorts(this.config).join(', ') || 'none configured'}.`
              : 'Ensure the target host/port is running and reachable.',
          },
        )
      }

      if (!navRes?.loaderId && navRes?.frameId) {
      } else {
        await loadPromise
      }
    } finally {
      if (timer) clearTimeout(timer)
      if (handler) client.off('Page.loadEventFired', handler)
    }

    await sleep(150)

    let tab = this.tabsMap.get(sessionId)
    if (!tab) {
      tab = { tabId: sessionId, url, title: '', active: true, sessionId }
      this.tabsMap.set(sessionId, tab)
    }
    tab.url = url

    let title = tab.title || ''
    try {
      const evalTitle = await this.evalInIsolatedWorld<string>(
        client,
        sessionId,
        'mcph-title',
        'document.title',
      )
      if (evalTitle) {
        title = evalTitle
        tab.title = title
      }
    } catch {}

    return { tabId: sessionId, url, title }
  }

  async snapshot(
    tabId?: string,
    maxChars = 10000,
  ): Promise<
    DomSnapshotResult & {
      readonly tabId: string
      readonly consoleErrors: readonly string[]
      readonly failedRequests: readonly string[]
    }
  > {
    const { client, sessionId } = await this.session(tabId)
    const data = (await this.evalInIsolatedWorld<DomSnapshotResult>(
      client,
      sessionId,
      'mcph-snapshot',
      buildSnapshotScript(maxChars),
    )) ?? { url: '', title: '', elements: [], text: '' }

    let tab = this.tabsMap.get(sessionId)
    if (!tab) {
      tab = {
        tabId: sessionId,
        url: data.url || '',
        title: data.title || '',
        active: true,
        sessionId,
      }
      this.tabsMap.set(sessionId, tab)
    }
    if (data.url) tab.url = data.url
    if (data.title) tab.title = data.title

    return {
      tabId: sessionId,
      url: data.url || tab.url,
      title: data.title || tab.title,
      elements: data.elements || [],
      ...(data.hiddenCount !== undefined ? { hiddenCount: data.hiddenCount } : {}),
      ...(data.viewport ? { viewport: data.viewport } : {}),
      text: data.text || '',
      consoleErrors: this.getConsoleErrors(sessionId),
      failedRequests: this.getFailedRequests(sessionId),
    }
  }

  getConsoleErrors(tabId?: string): readonly string[] {
    const log = this.tabLog(this.resolveTabSession(tabId))
    return log.entries
      .filter((e) => e.kind !== 'network' && e.level !== 'log')
      .map(BrowserManager.fmt)
  }

  getFailedRequests(tabId?: string): readonly string[] {
    const log = this.tabLog(this.resolveTabSession(tabId))
    return log.entries.filter((e) => e.kind === 'network').map(BrowserManager.fmt)
  }

  async setViewport(args: {
    readonly width: number
    readonly height: number
    readonly mobile?: boolean
    readonly deviceScaleFactor?: number
    readonly tabId?: string
  }): Promise<void> {
    const { client, sessionId } = await this.session(args.tabId)
    const width = clamp(Math.round(args.width), 200, 3840)
    const height = clamp(Math.round(args.height), 200, 2160)
    const deviceScaleFactor = clamp(args.deviceScaleFactor ?? 1, 0.5, 4)
    const mobile = Boolean(args.mobile)
    this.viewportsByTab.set(sessionId, { width, height, deviceScaleFactor, mobile })
    await client.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width,
        height,
        deviceScaleFactor,
        mobile,
        screenWidth: width,
        screenHeight: height,
      },
      sessionId,
    )
    await this.setTouch(client, sessionId, mobile)
  }

  private async setTouch(client: CdpClient, sessionId: string, enabled: boolean): Promise<void> {
    if (this.touchTabs.has(sessionId) === enabled) return
    await client.send(
      'Emulation.setTouchEmulationEnabled',
      enabled ? { enabled, maxTouchPoints: 5 } : { enabled },
      sessionId,
    )
    if (enabled) this.touchTabs.add(sessionId)
    else this.touchTabs.delete(sessionId)
  }

  private async resolveTargetCoords(
    client: CdpClient,
    target: { readonly ref?: string; readonly selector?: string },
    sessionId: string,
  ): Promise<{
    readonly x: number
    readonly y: number
    readonly disabled: boolean
    readonly visible: boolean
  }> {
    const res = await this.evalInIsolatedWorld<{
      found: boolean
      x: number
      y: number
      disabled: boolean
      visible: boolean
    }>(client, sessionId, 'mcph-resolve', buildResolveTargetScript(target))
    if (!res?.found) {
      throw new HarnessError(
        `Element reference or selector not found: ${target.ref || target.selector}`,
        'REF_STALE',
        { hint: 'Run browser(action="snapshot") to refresh element refs before interacting.' },
      )
    }
    return { x: res.x, y: res.y, disabled: Boolean(res.disabled), visible: res.visible !== false }
  }

  async click(args: {
    readonly ref?: string
    readonly selector?: string
    readonly tabId?: string
  }): Promise<void> {
    const { client, sessionId } = await this.session(args.tabId)
    const { x, y, disabled, visible } = await this.resolveTargetCoords(client, args, sessionId)
    if (disabled) {
      throw new HarnessError(
        `Cannot click disabled element: ${args.ref || args.selector}`,
        'INVALID_ARGS',
        { hint: 'Element is disabled; satisfy form constraints or wait until it is enabled.' },
      )
    }
    if (!visible) {
      throw new HarnessError(
        `Target element is not visible in layout: ${args.ref || args.selector}`,
        'INVALID_ARGS',
        { hint: 'Check CSS display/visibility or scroll/viewport before clicking.' },
      )
    }

    await this.pointer({ kind: 'click', x, y, tabId: sessionId })
  }

  /**
   * Real pointer input via CDP. Coordinates are CSS pixels in the main-frame viewport.
   * kind: move | down | up | click (mouse, clickCount/button/hold ms) | tap (touch) | drag (mouse or touch).
   */
  async pointer(args: {
    readonly kind: 'move' | 'down' | 'up' | 'click' | 'tap' | 'drag'
    readonly x: number
    readonly y: number
    readonly toX?: number
    readonly toY?: number
    readonly button?: 'left' | 'right' | 'middle'
    readonly clickCount?: number
    readonly steps?: number
    readonly ms?: number
    readonly touch?: boolean
    readonly tabId?: string
  }): Promise<void> {
    const { client, sessionId } = await this.session(args.tabId)
    const { kind, x, y } = args
    const button = args.button ?? 'left'
    const mask = button === 'left' ? 1 : button === 'right' ? 2 : 4
    const ms = clamp(args.ms ?? 0, 0, 10_000)
    const held = (): number => this.heldButtons.get(sessionId) ?? 0
    const mouse = (type: string, px: number, py: number, extra: Record<string, unknown> = {}) =>
      client.send('Input.dispatchMouseEvent', { type, x: px, y: py, ...extra }, sessionId)
    const touch = async (type: string, px: number, py: number) => {
      await client.send(
        'Input.dispatchTouchEvent',
        { type, touchPoints: type === 'touchEnd' ? [] : [{ x: px, y: py }] },
        sessionId,
      )
    }

    if (kind === 'move') {
      await mouse('mouseMoved', x, y, { buttons: held(), button: held() ? 'left' : 'none' })
    } else if (kind === 'down') {
      await mouse('mouseMoved', x, y, { buttons: held() })
      this.heldButtons.set(sessionId, held() | mask)
      await mouse('mousePressed', x, y, { button, buttons: held(), clickCount: 1 })
    } else if (kind === 'up') {
      this.heldButtons.set(sessionId, held() & ~mask)
      await mouse('mouseReleased', x, y, { button, buttons: held(), clickCount: 1 })
    } else if (kind === 'click') {
      const count = clamp(Math.round(args.clickCount ?? 1), 1, 3)
      await mouse('mouseMoved', x, y, { buttons: held() })
      for (let i = 1; i <= count; i++) {
        await mouse('mousePressed', x, y, { button, buttons: mask, clickCount: i })
        if (ms) await sleep(ms)
        await mouse('mouseReleased', x, y, { button, buttons: 0, clickCount: i })
      }
    } else if (kind === 'tap') {
      await this.setTouch(client, sessionId, true)
      await touch('touchStart', x, y)
      if (ms) await sleep(ms)
      await touch('touchEnd', x, y)
    } else {
      const toX = args.toX ?? x
      const toY = args.toY ?? y
      const steps = clamp(Math.round(args.steps ?? 10), 1, 100)
      const useTouch = Boolean(args.touch)
      if (useTouch) await this.setTouch(client, sessionId, true)
      if (useTouch) await touch('touchStart', x, y)
      else {
        await mouse('mouseMoved', x, y)
        await mouse('mousePressed', x, y, { button, buttons: mask, clickCount: 1 })
      }
      try {
        for (let i = 1; i <= steps; i++) {
          const px = x + ((toX - x) * i) / steps
          const py = y + ((toY - y) * i) / steps
          if (useTouch) await touch('touchMove', px, py)
          else await mouse('mouseMoved', px, py, { button, buttons: mask })
          if (ms) await sleep(ms / steps)
        }
      } finally {
        if (useTouch) await touch('touchEnd', toX, toY)
        else await mouse('mouseReleased', toX, toY, { button, buttons: 0, clickCount: 1 })
      }
    }
  }

  async type(args: {
    readonly ref?: string
    readonly selector?: string
    readonly text: string
    readonly clear?: boolean
    readonly tabId?: string
  }): Promise<void> {
    const { client, sessionId } = await this.session(args.tabId)

    if (args.ref || args.selector) {
      await this.click({ ref: args.ref, selector: args.selector, tabId: sessionId })
    }

    if (args.clear) {
      const targetExpr = args.ref
        ? `document.querySelector('[data-mcph-ref="' + ${JSON.stringify(args.ref)} + '"]')`
        : args.selector
          ? `document.querySelector(${JSON.stringify(args.selector)})`
          : 'document.activeElement'
      const expr = `(el => { if (el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } })(${targetExpr})`
      await this.evalInIsolatedWorld(client, sessionId, 'mcph-clear', expr)
    }

    await client.send('Input.insertText', { text: args.text }, sessionId)
  }

  /** Press a key (keydown + keyup with real keyCode); `ms` holds it down in between. */
  async press(args: {
    readonly key: string
    readonly ms?: number
    readonly tabId?: string
  }): Promise<void> {
    const { client, sessionId } = await this.session(args.tabId)
    const k = resolveKey(args.key)
    const base = {
      key: k.key,
      ...(k.code ? { code: k.code } : {}),
      windowsVirtualKeyCode: k.vk,
      nativeVirtualKeyCode: k.vk,
    }
    await client.send(
      'Input.dispatchKeyEvent',
      { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text } : {}) },
      sessionId,
    )
    const ms = clamp(args.ms ?? 0, 0, 10_000)
    if (ms) await sleep(ms)
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sessionId)
  }

  async select(args: {
    readonly ref?: string
    readonly selector?: string
    readonly value: string
    readonly tabId?: string
  }): Promise<void> {
    const { client, sessionId } = await this.session(args.tabId)
    const script = buildSelectOptionScript({ ref: args.ref, selector: args.selector }, args.value)
    const res = await this.evalInIsolatedWorld<{
      found: boolean
      selectedValue?: string
      error?: string
    }>(client, sessionId, 'mcph-select', script)
    if (!res?.found) {
      throw new HarnessError('Select element not found', 'REF_STALE', {
        hint: 'Run snapshot to confirm a visible <select> element ref or CSS selector.',
      })
    }
    if (res.error) {
      throw new HarnessError(res.error, 'INVALID_ARGS', {
        hint: 'Pass a matching option value or visible option text.',
      })
    }
  }

  async scroll(args: {
    readonly deltaY?: number
    readonly deltaX?: number
    readonly x?: number
    readonly y?: number
    readonly tabId?: string
  }): Promise<void> {
    const { client, sessionId } = await this.session(args.tabId)
    const vp = this.viewportsByTab.get(sessionId) ?? DEFAULT_VIEWPORT
    await client.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseWheel',
        x: args.x ?? Math.round(vp.width / 2),
        y: args.y ?? Math.round(vp.height / 2),
        deltaX: args.deltaX ?? 0,
        deltaY: args.deltaY ?? 100,
      },
      sessionId,
    )
  }

  /**
   * Sleep and/or wait for N animation frames and/or a JS predicate (expression) to become truthy.
   * Never throws on predicate timeout; returns timedOut=true instead.
   */
  async wait(args: {
    readonly ms?: number
    readonly frames?: number
    readonly until?: string
    readonly timeoutMs?: number
    readonly tabId?: string
  }): Promise<{
    readonly waitedMs: number
    readonly timedOut: boolean
    readonly lastError?: string
  }> {
    const { client, sessionId } = await this.session(args.tabId)
    const t0 = Date.now()
    if (args.ms) await sleep(clamp(args.ms, 0, 60_000))
    const frames = clamp(Math.round(args.frames ?? 0), 0, 6000)
    if (!frames && !args.until) return { waitedMs: Date.now() - t0, timedOut: false }

    const limit = clamp(args.timeoutMs ?? 10_000, 100, 60_000)
    const script = `new Promise(resolve => {
      let frames = ${frames}, lastError, done = false;
      const pred = ${args.until ? `async () => (${args.until})` : 'null'};
      const wd = setTimeout(() => { done = true; resolve({ ok: false, lastError }); }, ${limit});
      const step = async () => {
        if (done) return;
        if (frames > 0) { frames--; return requestAnimationFrame(step); }
        if (pred) {
          let v = false;
          try { v = await pred(); } catch (e) { lastError = String(e && e.message || e); }
          if (done) return;
          if (!v) return setTimeout(step, 50);
        }
        done = true;
        clearTimeout(wd);
        resolve({ ok: true });
      };
      step();
    })`
    const res = await client.send<{
      result?: { value?: { ok: boolean; lastError?: string } }
      exceptionDetails?: { exception?: { description?: string }; text?: string }
    }>(
      'Runtime.evaluate',
      { expression: script, returnByValue: true, awaitPromise: true },
      sessionId,
      limit + 5000,
    )
    if (res.exceptionDetails) {
      throw new HarnessError(
        `wait failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`,
        'EVAL_ERROR',
        { hint: 'until must be a single JS expression, e.g. window.game.score > 0' },
      )
    }
    const v = res.result?.value
    return {
      waitedMs: Date.now() - t0,
      timedOut: !v?.ok,
      ...(v?.lastError ? { lastError: v.lastError } : {}),
    }
  }

  /**
   * Capture the viewport, the full page, or one element. Default JPEG q70; output width is capped
   * at 1280 device pixels (downscaled) so the payload stays small.
   */
  async screenshot(args: {
    readonly fullPage?: boolean
    readonly format?: string
    readonly ref?: string
    readonly selector?: string
    readonly tabId?: string
  }): Promise<{
    readonly mimeType: 'image/png' | 'image/jpeg'
    readonly data: Buffer
    readonly width: number
    readonly height: number
    /** Viewport CSS position of the image's top-left corner, and CSS px per image px. */
    readonly cssOrigin: { readonly x: number; readonly y: number }
    readonly cssPerPixel: number
  }> {
    const { client, sessionId } = await this.session(args.tabId)
    const vp = this.viewportsByTab.get(sessionId) ?? DEFAULT_VIEWPORT
    const fmt = args.format === 'png' ? 'png' : 'jpeg'

    const metrics = await client.send<{
      cssVisualViewport?: {
        pageX: number
        pageY: number
        clientWidth: number
        clientHeight: number
      }
      cssContentSize?: { width: number; height: number }
      contentSize?: { width: number; height: number }
    }>('Page.getLayoutMetrics', {}, sessionId)

    let region: { x: number; y: number; width: number; height: number } | undefined
    if (args.ref || args.selector) {
      const r = await this.evalInIsolatedWorld<{
        found: boolean
        x: number
        y: number
        width: number
        height: number
      }>(client, sessionId, 'mcph-rect', buildElementRectScript(args))
      if (!r?.found) {
        throw new HarnessError(
          `Element reference or selector not found: ${args.ref || args.selector}`,
          'REF_STALE',
          {
            hint: 'Run browser(action="snapshot") to refresh element refs, or check the selector.',
          },
        )
      }
      region = { x: r.x, y: r.y, width: r.width, height: r.height }
    } else if (args.fullPage) {
      const cs = metrics.cssContentSize ?? metrics.contentSize
      if (cs)
        region = { x: 0, y: 0, width: Math.min(3840, cs.width), height: Math.min(16384, cs.height) }
    } else if (metrics.cssVisualViewport) {
      const v = metrics.cssVisualViewport
      region = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight }
    }

    const captureParams: Record<string, unknown> = { format: fmt }
    if (fmt === 'jpeg') captureParams.quality = JPEG_QUALITY
    if (region && region.width >= 1 && region.height >= 1) {
      const dpr = vp.deviceScaleFactor
      const scale = Math.min(
        1,
        MAX_SHOT_WIDTH / (region.width * dpr),
        MAX_SHOT_HEIGHT / (region.height * dpr),
      )
      captureParams.captureBeyondViewport = true
      captureParams.clip = {
        x: region.x,
        y: region.y,
        width: Math.ceil(region.width),
        height: Math.ceil(region.height),
        scale,
      }
    }

    const res = await client.send<{ data: string }>(
      'Page.captureScreenshot',
      captureParams,
      sessionId,
    )
    const buf = Buffer.from(res.data, 'base64')
    const parsedDims = parseImageDimensions(buf, fmt)

    return {
      mimeType: fmt === 'jpeg' ? 'image/jpeg' : 'image/png',
      data: buf,
      width: parsedDims?.width ?? vp.width,
      height: parsedDims?.height ?? vp.height,
      cssOrigin: {
        x: Math.round((region?.x ?? 0) - (metrics.cssVisualViewport?.pageX ?? 0)),
        y: Math.round((region?.y ?? 0) - (metrics.cssVisualViewport?.pageY ?? 0)),
      },
      cssPerPixel: (region?.width ?? vp.width) / (parsedDims?.width ?? vp.width),
    }
  }

  async eval(args: {
    readonly script: string
    readonly tabId?: string
    readonly timeoutMs?: number
  }): Promise<unknown> {
    const { client, sessionId } = await this.session(args.tabId)

    try {
      const res = await client.send<{
        result: {
          type?: string
          subtype?: string
          className?: string
          description?: string
          value?: unknown
          unserializableValue?: string
        }
        exceptionDetails?: {
          text?: string
          lineNumber?: number
          columnNumber?: number
          exception?: { description?: string }
        }
      }>(
        'Runtime.evaluate',
        { expression: args.script, returnByValue: true, awaitPromise: true, replMode: true },
        sessionId,
        args.timeoutMs,
      )

      if (res.exceptionDetails) {
        const msg =
          res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          'Uncaught exception'
        const line =
          typeof res.exceptionDetails.lineNumber === 'number'
            ? ` (line ${res.exceptionDetails.lineNumber + 1})`
            : ''
        throw new HarnessError(`Evaluation exception${line}: ${msg}`, 'EVAL_ERROR', {
          hint: 'Fix the script exception or wrap statements in (() => { ... })() returning a JSON-serializable value.',
        })
      }

      if (
        res.result?.value === undefined &&
        res.result?.type === 'object' &&
        res.result?.subtype === 'node'
      ) {
        throw new HarnessError(
          `Evaluation returned a non-serializable DOM node (${res.result.className ?? res.result.description ?? 'Node'})`,
          'EVAL_ERROR',
          {
            hint: 'Extract plain JSON fields (e.g., textContent, getBoundingClientRect(), attributes, canvas.toDataURL()) instead of returning the DOM element itself.',
          },
        )
      }

      if (res.result?.unserializableValue !== undefined) return res.result.unserializableValue
      if (
        res.result?.value === undefined &&
        (res.result?.type === 'function' || res.result?.type === 'symbol')
      ) {
        return res.result.description
      }

      return res.result?.value
    } catch (err) {
      if (err instanceof HarnessError && err.code !== 'INTERNAL') throw err
      const msg = err instanceof Error ? err.message : String(err)
      throw new HarnessError(`Evaluation failed: ${msg}`, 'EVAL_ERROR', {
        hint: 'Return an acyclic, JSON-serializable value or increase timeout_ms.',
        cause: err,
      })
    }
  }

  tabs(): readonly {
    readonly tabId: string
    readonly url: string
    readonly title: string
    readonly active: boolean
  }[] {
    const out: {
      readonly tabId: string
      readonly url: string
      readonly title: string
      readonly active: boolean
    }[] = []
    for (const tab of this.tabsMap.values()) {
      out.push({
        tabId: tab.tabId,
        url: tab.url,
        title: tab.title,
        active: tab.active,
      })
    }
    return out
  }

  async newTab(url?: string): Promise<{ readonly tabId: string; readonly url: string }> {
    if (url) {
      await assertUrlAllowed(url, this.config, this.egressOptions)
    }
    const client = await this.ensureClient()
    const targetUrl = url || 'about:blank'
    const res = await client.send<{ targetId: string }>('Target.createTarget', { url: targetUrl })
    const targetId = res.targetId
    for (let i = 0; i < 30 && !this.targetToTab.has(targetId); i++) await sleep(100)
    const sessionId = this.targetToTab.get(targetId) || targetId
    await this.tabReady.get(sessionId)
    return { tabId: sessionId, url: targetUrl }
  }

  async closeTab(tabId: string): Promise<void> {
    const client = await this.ensureClient()
    let targetId: string | undefined
    for (const [tId, sId] of this.targetToTab.entries()) {
      if (sId === tabId || tId === tabId) {
        targetId = tId
        this.targetToTab.delete(tId)
        break
      }
    }
    if (targetId) {
      await client.send('Target.closeTarget', { targetId })
    }
    this.forgetTab(tabId)
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close()
      this.client = undefined
    }
    this.clearTabState()
  }

  private clearTabState(): void {
    this.tabsMap.clear()
    this.targetToTab.clear()
    this.tabReady.clear()
    this.logsByTab.clear()
    this.requestsByTab.clear()
    this.viewportsByTab.clear()
    this.heldButtons.clear()
    this.touchTabs.clear()
  }
}
