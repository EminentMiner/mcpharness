/**
 * Secure sandbox runner for CodeMode scripts using isolated child processes and node:vm realms.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { IS_WIN } from '../platform.ts'

export interface SandboxRunOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly onRpc: (tool: string, args: Record<string, unknown>, id: number) => Promise<unknown>
}

export interface SandboxRunResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly logs: readonly string[]
  readonly error?: string
  /** Ids (RPC sequence numbers) of failed tool results the script never inspected. */
  readonly unhandled?: readonly number[]
  readonly timedOut?: boolean
  readonly cancelled?: boolean
  readonly durationMs: number
}

export const DEFAULT_TIMEOUT_MS = 45_000
export const MAX_TIMEOUT_MS = 120_000

/**
 * `ui("Window title")` for scripts: act on desktop controls by name instead of tracking shot ids and
 * refs. Every call reads the window fresh, waits for the control to appear, and throws when the name is
 * missing or ambiguous rather than guess. Runs inside the sandbox realm on top of tools.look/desktop,
 * so each step passes the same policy gate. Plain string: no backticks, backslashes or ${}.
 */
const UI_HELPER = `
      const ui = (win) => {
        const where = /^0x/i.test(win) ? { hwnd: win } : { title_contains: win }
        const read = async (query) => (await tools.look({ action: 'window', ...where, query, max_dim: 128 })).data
        const list = (els) => els.slice(0, 12).map((e) => e.ref + ' ' + e.role + ' "' + e.name + '"').join(', ')
        const matches = (shot, name, o) => {
          const want = name.toLowerCase()
          const byRole = shot.elements.filter((e) => !o.role || e.role.toLowerCase() === o.role.toLowerCase())
          const exact = byRole.filter((e) => e.name.toLowerCase() === want)
          const near = exact.length ? exact : byRole.filter((e) => e.name.toLowerCase().includes(want))
          // A field and the label beside it usually share a name; the label is never the target.
          const controls = near.filter((e) => e.role !== 'Text')
          return controls.length ? controls : near
        }
        const one = async (name, o = {}) => {
          const until = Date.now() + (o.timeout_ms ?? 3000)
          for (;;) {
            let shot, missing
            try {
              shot = await read(name)
            } catch (err) {
              if (err.code !== 'WINDOW_NOT_FOUND') throw err
              missing = err
            }
            const found = shot ? matches(shot, name, o) : []
            const enough = found.length === 1 || (o.seen && found.length > 0 && found[0].role === 'Text')
            if (o.nth !== undefined ? found[o.nth] : enough) {
              return { shot, el: found[o.nth ?? 0] }
            }
            if (found.length > 1 && o.nth === undefined) {
              throw new Error('ui: "' + name + '" matches ' + found.length + ' controls; pass role or nth: ' + list(found))
            }
            if (Date.now() >= until) {
              if (missing) throw missing
              const all = (await read()).elements
              throw new Error('ui: no control "' + name + '"' + (o.role ? ' with role ' + o.role : '') + ' in "' + win + '". Controls there: ' + list(all))
            }
            await sleep(250)
          }
        }
        const act = async (action, name, o, extra) => {
          const { shot, el } = await one(name, o)
          return (await tools.desktop({ action, shot_id: shot.shotId, ref: el.ref, ...extra })).text
        }
        return Object.freeze({
          find: async (query) => (await read(query)).elements,
          wait: async (name, o) => (await one(name, { timeout_ms: 10000, ...o, seen: true })).el,
          click: (name, o) => act(o?.mouse ? 'click' : 'uia_invoke', name, o),
          set: (name, value, o) => act('uia_set_value', name, o, { value: String(value) }),
        })
      }
      globalThis.ui = ui
`

/**
 * Passes RPC data across the VM boundary as strings.
 * Keeps result fields readable both at the top level and under data.
 * Reading any result field except text counts as handling a failure.
 */
const SANDBOX_WORKER_BOOTSTRAP = `
import vm from 'node:vm'
import { createInterface } from 'node:readline'

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false })

let rpcCounter = 0
const pendingRpcs = new Map()

rl.on('line', async (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }

  if (msg.type === 'rpc_res') {
    const resolve = pendingRpcs.get(msg.id)
    if (resolve) {
      pendingRpcs.delete(msg.id)
      resolve(JSON.stringify(msg))
    }
    return
  }

  if (msg.type === 'exec') {
    const logs = []
    const logBridge = (s) => {
      logs.push(String(s).slice(0, 1000))
      if (logs.length > 100) logs.shift()
    }

    const callRpc = (tool, argsJson, resolve) => {
      const id = ++rpcCounter
      pendingRpcs.set(id, resolve)
      try {
        process.stdout.write(\`\${JSON.stringify({ type: 'rpc', id, tool, args: JSON.parse(argsJson) })}\\n\`)
      } catch (err) {
        pendingRpcs.delete(id)
        resolve(JSON.stringify({ id, ok: false, error: String(err) }))
      }
    }

    const sleepBridge = (ms, resolve) => setTimeout(resolve, ms)

    const sandboxGlobals = { URL, URLSearchParams, TextEncoder, TextDecoder, AbortSignal }

    const context = vm.createContext(sandboxGlobals, { codeGeneration: { strings: false, wasm: false } })

    const initScript = new vm.Script(\`(function(rpcBridge, logBridge, sleepBridge) {
      const failed = new Set()
      const inspected = new Set()
      const rpc = (tool, args) => new Promise((resolve) => {
        let s
        try {
          s = JSON.stringify(args ?? {})
        } catch {
          resolve('{"ok":false,"code":"INVALID_ARGS","error":"tool args are not JSON-serializable"}')
          return
        }
        rpcBridge(tool, s, resolve)
      })
      const call = async (tool, args) => {
        const m = JSON.parse(await rpc(tool, args))
        if (!m.ok) {
          const e = new Error(m.error)
          e.code = m.code
          e.hint = m.hint
          e.tool = tool
          throw e
        }
        const r = m.value
        if (r && r.data && typeof r.data === 'object') {
          for (const k of Object.keys(r.data)) if (!(k in r)) r[k] = r.data[k]
        }
        if (r && r.ok === false) {
          failed.add(m.id)
          for (const k of Object.keys(r)) {
            if (k === 'text') continue
            const v = r[k]
            Object.defineProperty(r, k, { enumerable: true, get() { inspected.add(m.id); return v } })
          }
        }
        return r
      }
      const fmt = (a) => {
        try {
          return typeof a === 'object' && a !== null ? JSON.stringify(a) : String(a)
        } catch {
          return String(a)
        }
      }
      const log = (...args) => logBridge(args.map(fmt).join(' '))
      const tools = new Proxy({}, {
        get(_t, prop) {
          if (typeof prop !== 'string' || prop === 'then') return undefined
          return (args) => call(prop, args)
        }
      })
      globalThis.console = Object.freeze({ log, info: log, warn: log, error: log, debug: log })
      globalThis.tools = tools
      globalThis.codemode = tools
      const sleep = (ms) => new Promise((resolve) => sleepBridge(Number(ms) || 0, resolve))
      globalThis.sleep = sleep
${UI_HELPER}
      Object.freeze(tools)
      return () => [...failed].filter((id) => !inspected.has(id))
    })\`)

    let unhandled = () => []
    try {
      const initFn = initScript.runInContext(context)
      unhandled = initFn(callRpc, logBridge, sleepBridge)

      let out = vm.runInContext(msg.code, context)
      if (typeof out === 'function') {
        out = out(context.tools)
      }
      const resolved = await out

      let serializedValue = null
      try {
        serializedValue = JSON.parse(JSON.stringify(resolved ?? null))
      } catch {
        serializedValue = String(resolved)
      }

      process.stdout.write(\`\${JSON.stringify({ type: 'done', ok: true, value: serializedValue, logs, unhandled: unhandled() })}\\n\`, () => process.exit(0))
    } catch (err) {
      const errMsg = err && typeof err.message === 'string' ? err.message : String(err)
      let un = []
      try { un = unhandled() } catch {}
      process.stdout.write(\`\${JSON.stringify({ type: 'done', ok: false, error: errMsg, logs, unhandled: un })}\\n\`, () => process.exit(0))
    }
  }
})
`

/**
 * Manages sandboxed child worker execution for CodeMode scripts.
 */
export class SandboxRunner {
  dispose(): void {}

  async run(_compiledCode: string, options: SandboxRunOptions): Promise<SandboxRunResult> {
    const startTime = Date.now()
    const timeoutMs = Math.max(
      50,
      Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
    )

    const child = spawn(
      process.execPath,
      [
        '--permission',
        '--no-warnings',
        '--max-old-space-size=128',
        '--input-type=module',
        '-e',
        SANDBOX_WORKER_BOOTSTRAP,
      ],
      {
        env: IS_WIN ? { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' } : {},
        cwd: tmpdir(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )

    child.stdin?.on('error', () => {})

    return new Promise<SandboxRunResult>((resolve) => {
      let settled = false
      let logs: readonly string[] = []
      let rl: ReturnType<typeof createInterface> | null = null

      const cleanup = () => {
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort)
        }
        clearTimeout(timer)
        try {
          rl?.close()
        } catch {}
      }

      const finish = (result: Omit<SandboxRunResult, 'durationMs'>) => {
        if (settled) return
        settled = true
        cleanup()
        try {
          child.stdin?.destroy()
          child.stdout?.destroy()
          child.stderr?.destroy()
          child.kill()
        } catch {}
        const durationMs = Date.now() - startTime
        resolve({
          ...result,
          durationMs,
        })
      }

      const timer = setTimeout(() => {
        finish({
          ok: false,
          error: `Sandbox execution timed out after ${timeoutMs}ms`,
          logs,
          timedOut: true,
        })
      }, timeoutMs)

      const onAbort = () => {
        finish({
          ok: false,
          error: 'Sandbox execution cancelled',
          logs,
          cancelled: true,
        })
      }

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort()
          return
        }
        options.signal.addEventListener('abort', onAbort)
      }

      child.on('error', (err) => {
        finish({
          ok: false,
          error: `Child process error: ${err.message}`,
          logs,
        })
      })

      child.on('exit', (code) => {
        if (!settled) {
          finish({
            ok: false,
            error: `Child process exited unexpectedly with code ${code}`,
            logs,
          })
        }
      })

      if (!child.stdout) {
        finish({ ok: false, error: 'Child process stdout unavailable', logs })
        return
      }
      rl = createInterface({ input: child.stdout })
      rl.on('line', (line: string) => {
        const trimmed = line.trim()
        if (!trimmed) return
        try {
          const msg = JSON.parse(trimmed)
          if (msg.type === 'rpc') {
            options.onRpc(msg.tool, msg.args, msg.id).then(
              (res) => {
                if (settled || !child.stdin || child.stdin.destroyed || !child.stdin.writable)
                  return
                try {
                  child.stdin.write(
                    `${JSON.stringify({ type: 'rpc_res', id: msg.id, ok: true, value: res })}\n`,
                  )
                } catch {}
              },
              (err) => {
                if (settled || !child.stdin || child.stdin.destroyed || !child.stdin.writable)
                  return
                try {
                  child.stdin.write(
                    `${JSON.stringify({ type: 'rpc_res', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err), code: (err as { code?: unknown })?.code, hint: (err as { hint?: unknown })?.hint })}\n`,
                  )
                } catch {}
              },
            )
          } else if (msg.type === 'done') {
            logs = msg.logs || []
            finish({
              ok: msg.ok,
              value: msg.value,
              error: msg.error,
              logs,
              unhandled: msg.unhandled ?? [],
            })
          }
        } catch {}
      })

      try {
        child.stdin?.write(`${JSON.stringify({ type: 'exec', code: _compiledCode })}\n`)
      } catch (err) {
        finish({
          ok: false,
          error: `Failed to write to child stdin: ${err instanceof Error ? err.message : String(err)}`,
          logs,
        })
      }
    })
  }
}
