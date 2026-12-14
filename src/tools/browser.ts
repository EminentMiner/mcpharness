/**
 * MCP Tool definition for browser automation: navigation, DOM/pointer/keyboard input, screenshots,
 * evaluation, wait, runtime error/console surfacing, viewport emulation, and tabs.
 */

import type { BrowserManager } from '../browser/browser.ts'
import { allowedLocalPorts } from '../browser/egress.ts'
import { HarnessError } from '../errors.ts'
import type { McpContentBlock, ToolDefinition, ToolResult } from '../types.ts'

const MAX_EVAL_CHARS = 20_000

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function needXY(args: Record<string, unknown>, action: string): { x: number; y: number } {
  const x = num(args.x)
  const y = num(args.y)
  if (x === undefined || y === undefined)
    throw new HarnessError(`Action '${action}' requires 'x' and 'y'`, 'INVALID_ARGS', {
      hint: 'x/y are CSS pixels in the viewport (top-left origin). Use snapshot/screenshot to find them.',
    })
  return { x, y }
}

/**
 * Create the `browser` tool wired to the given BrowserManager instance.
 */
export function createBrowserTool(manager: BrowserManager): ToolDefinition {
  const run = async (args: Record<string, unknown>): Promise<ToolResult> => {
    const action = args.action as string
    const tabId = args.tab_id as string | undefined
    const ms = num(args.ms)

    switch (action) {
      case 'goto': {
        const url = args.url as string
        if (!url)
          throw new HarnessError("Action 'goto' requires 'url'", 'INVALID_ARGS', {
            hint: 'Provide an absolute http://, https://, or about:blank URL.',
          })
        const res = await manager.goto(url, tabId)
        return {
          content: [
            {
              type: 'text',
              text: `Navigated to ${res.url} (${res.title}) [tabId: ${res.tabId}]`,
            },
          ],
          structuredContent: { ...res },
        }
      }
      case 'click': {
        const ref = args.ref as string | undefined
        const selector = args.selector as string | undefined
        if (!ref && !selector) {
          const { x, y } = needXY(args, 'click')
          const button = (args.button as 'left' | 'right' | 'middle' | undefined) ?? 'left'
          const clickCount = num(args.click_count) ?? 1
          await manager.pointer({ kind: 'click', x, y, button, clickCount, ms, tabId })
          return {
            content: [
              { type: 'text', text: `Clicked (${x}, ${y}) button=${button} count=${clickCount}` },
            ],
          }
        }
        await manager.click({ ref, selector, tabId })
        return {
          content: [{ type: 'text', text: `Clicked target ${ref || selector}` }],
        }
      }
      case 'mouse_move':
      case 'mouse_down':
      case 'mouse_up': {
        const { x, y } = needXY(args, action)
        const button = (args.button as 'left' | 'right' | 'middle' | undefined) ?? 'left'
        const kind = action === 'mouse_move' ? 'move' : action === 'mouse_down' ? 'down' : 'up'
        await manager.pointer({ kind, x, y, button, tabId })
        return { content: [{ type: 'text', text: `${action} at (${x}, ${y})` }] }
      }
      case 'tap': {
        const { x, y } = needXY(args, 'tap')
        await manager.pointer({ kind: 'tap', x, y, ms, tabId })
        return { content: [{ type: 'text', text: `Touch tap at (${x}, ${y})` }] }
      }
      case 'drag': {
        const { x, y } = needXY(args, 'drag')
        const toX = num(args.to_x)
        const toY = num(args.to_y)
        if (toX === undefined || toY === undefined)
          throw new HarnessError("Action 'drag' requires 'to_x' and 'to_y'", 'INVALID_ARGS', {
            hint: 'Drag runs from (x, y) to (to_x, to_y) in viewport CSS pixels; set touch=true for a swipe.',
          })
        const touch = args.touch === true
        await manager.pointer({
          kind: 'drag',
          x,
          y,
          toX,
          toY,
          steps: num(args.steps),
          ms,
          touch,
          tabId,
        })
        return {
          content: [
            {
              type: 'text',
              text: `${touch ? 'Touch swipe' : 'Mouse drag'} (${x}, ${y}) -> (${toX}, ${toY})`,
            },
          ],
        }
      }
      case 'type': {
        const text = args.text as string
        if (text === undefined || text === null)
          throw new HarnessError("Action 'type' requires 'text'", 'INVALID_ARGS', {
            hint: 'Pass the text string to type into the target or focused element.',
          })
        const ref = args.ref as string | undefined
        const selector = args.selector as string | undefined
        const clear = args.clear as boolean | undefined
        await manager.type({ ref, selector, text, clear, tabId })
        return {
          content: [
            { type: 'text', text: `Typed text into target ${ref || selector || 'focused'}` },
          ],
        }
      }
      case 'press': {
        const key = args.key as string
        if (!key)
          throw new HarnessError("Action 'press' requires 'key'", 'INVALID_ARGS', {
            hint: 'Provide a key name such as Enter, Tab, Escape, ArrowDown, Space, or a character like a.',
          })
        await manager.press({ key, ms, tabId })
        return {
          content: [{ type: 'text', text: `Pressed key ${key}${ms ? ` (held ${ms}ms)` : ''}` }],
        }
      }
      case 'select': {
        const value = args.value as string
        if (value === undefined || value === null)
          throw new HarnessError("Action 'select' requires 'value'", 'INVALID_ARGS', {
            hint: 'Provide the option value or visible text to select.',
          })
        const ref = args.ref as string | undefined
        const selector = args.selector as string | undefined
        if (!ref && !selector)
          throw new HarnessError("Action 'select' requires 'ref' or 'selector'", 'INVALID_ARGS', {
            hint: 'Pass a <select> ref from snapshot or a CSS selector.',
          })
        await manager.select({ ref, selector, value, tabId })
        return {
          content: [{ type: 'text', text: `Selected value ${value} on ${ref || selector}` }],
        }
      }
      case 'scroll': {
        const deltaY = args.delta_y as number | undefined
        const deltaX = args.delta_x as number | undefined
        await manager.scroll({ deltaY, deltaX, x: num(args.x), y: num(args.y), tabId })
        return {
          content: [
            {
              type: 'text',
              text: `Scrolled page (deltaX: ${deltaX ?? 0}, deltaY: ${deltaY ?? 100})`,
            },
          ],
        }
      }
      case 'wait': {
        const frames = num(args.frames)
        const until = args.until as string | undefined
        if (ms === undefined && frames === undefined && !until)
          throw new HarnessError(
            "Action 'wait' requires 'ms', 'frames', or 'until'",
            'INVALID_ARGS',
            {
              hint: 'e.g. ms=500, frames=60 (animation frames), or until="window.game.state === \'over\'".',
            },
          )
        const res = await manager.wait({
          ms,
          frames,
          until,
          timeoutMs: num(args.timeout_ms),
          tabId,
        })
        const text = res.timedOut
          ? `Wait TIMED OUT after ${res.waitedMs}ms; condition still not met${res.lastError ? ` (last predicate error: ${res.lastError})` : ''}`
          : `Waited ${res.waitedMs}ms`
        return { content: [{ type: 'text', text }], structuredContent: { ...res } }
      }
      case 'snapshot': {
        const snapshot = await manager.snapshot(tabId)
        const vp = snapshot.viewport
        const vpLine = vp
          ? `\nViewport: ${vp.width}x${vp.height} css px, dpr ${vp.dpr}, scroll (${vp.scrollX}, ${vp.scrollY})`
          : ''
        const shown = snapshot.elements.slice(0, 80)
        const elLines = shown
          .map((e) => {
            const r = e.rect
            return `${e.ref} ${e.role}${e.name ? ` "${e.name}"` : ''}${e.disabled ? ' (disabled)' : ''} @${r.x},${r.y} ${r.width}x${r.height}`
          })
          .join('\n')
        const more =
          snapshot.elements.length > shown.length
            ? `\n(+${snapshot.elements.length - shown.length} more in structuredContent)`
            : ''
        return {
          content: [
            {
              type: 'text',
              text: `URL: ${snapshot.url}\nTitle: ${snapshot.title}${vpLine}\nElements: ${snapshot.elements.length}${elLines ? `\n${elLines}${more}` : ''}\n\nText:\n${snapshot.text}`,
            },
          ],
          structuredContent: { ...snapshot },
        }
      }
      case 'viewport': {
        const width = typeof args.width === 'number' ? args.width : 1280
        const height = typeof args.height === 'number' ? args.height : 800
        const mobile = args.mobile === true
        const deviceScaleFactor =
          typeof args.device_scale_factor === 'number' ? args.device_scale_factor : 1
        await manager.setViewport({ width, height, mobile, deviceScaleFactor, tabId })
        return {
          content: [
            {
              type: 'text',
              text: `Viewport set to ${width}x${height} (mobile=${mobile}, dpr=${deviceScaleFactor})`,
            },
          ],
          structuredContent: { width, height, mobile, deviceScaleFactor },
        }
      }
      case 'screenshot': {
        const fullPage = args.full_page as boolean | undefined
        const format = args.format === 'png' ? 'png' : 'jpeg'
        const ref = args.ref as string | undefined
        const selector = args.selector as string | undefined
        const shot = await manager.screenshot({ fullPage, format, ref, selector, tabId })
        // The image may be scaled down or start elsewhere than the viewport, so say how to aim from it.
        const axis = (name: string, origin: number): string =>
          `${name} = image_${name}${shot.cssPerPixel.toFixed(3) === '1.000' ? '' : ` * ${shot.cssPerPixel.toFixed(3)}`}${origin === 0 ? '' : origin > 0 ? ` + ${origin}` : ` - ${-origin}`}`
        const coords = `coords for browser x/y (CSS px): ${axis('x', shot.cssOrigin.x)}, ${axis('y', shot.cssOrigin.y)}`
        const what = ref || selector ? ` of ${ref || selector}` : fullPage ? ' (full page)' : ''
        return {
          content: [
            {
              type: 'text',
              text: `Screenshot${what} captured (${shot.width}x${shot.height} ${shot.mimeType}, ${Math.round(shot.data.length / 1024)}KB). ${coords}`,
            },
            { type: 'image', mimeType: shot.mimeType, data: shot.data.toString('base64') },
          ],
          structuredContent: {
            width: shot.width,
            height: shot.height,
            mimeType: shot.mimeType,
          },
        }
      }
      case 'eval': {
        const script = args.script as string
        if (!script)
          throw new HarnessError("Action 'eval' requires 'script'", 'INVALID_ARGS', {
            hint: 'Provide JavaScript expression or IIFE in script.',
          })
        const timeoutMs = args.timeout_ms as number | undefined
        const result = await manager.eval({ script, tabId, timeoutMs })
        let formatted = result === undefined ? 'undefined' : JSON.stringify(result, null, 2)
        if (formatted.length > MAX_EVAL_CHARS)
          formatted = `${formatted.slice(0, MAX_EVAL_CHARS)}\n... [truncated ${formatted.length - MAX_EVAL_CHARS} chars]`
        return {
          content: [{ type: 'text', text: `Evaluation result:\n${formatted}` }],
          structuredContent: { result },
        }
      }
      case 'console': {
        const level = args.level === 'error' || args.level === 'warn' ? args.level : 'all'
        const { lines, total } = manager.getLogs({ level, limit: num(args.limit), tabId })
        return {
          content: [
            {
              type: 'text',
              text:
                lines.length > 0
                  ? `Console (${lines.length} of ${total}, level=${level}):\n${lines.join('\n')}`
                  : `No console entries (level=${level}).`,
            },
          ],
          structuredContent: { lines, total },
        }
      }
      case 'console_errors': {
        const errors = manager.getConsoleErrors(tabId)
        manager.takeNewIssues(tabId)
        return {
          content: [
            {
              type: 'text',
              text:
                errors.length > 0
                  ? `Console Errors (${errors.length}):\n${errors.join('\n')}`
                  : 'No console errors captured.',
            },
          ],
          structuredContent: { consoleErrors: errors },
        }
      }
      case 'failed_requests': {
        const failed = manager.getFailedRequests(tabId)
        manager.takeNewIssues(tabId)
        return {
          content: [
            {
              type: 'text',
              text:
                failed.length > 0
                  ? `Failed Requests (${failed.length}):\n${failed.join('\n')}`
                  : 'No failed requests captured.',
            },
          ],
          structuredContent: { failedRequests: failed },
        }
      }
      case 'tabs': {
        const list = manager.tabs()
        return {
          content: [
            { type: 'text', text: `Open tabs: ${list.length}\n${JSON.stringify(list, null, 2)}` },
          ],
          structuredContent: { tabs: list },
        }
      }
      case 'new_tab': {
        const url = args.url as string | undefined
        const res = await manager.newTab(url)
        return {
          content: [{ type: 'text', text: `Opened new tab [tabId: ${res.tabId}] (${res.url})` }],
          structuredContent: { ...res },
        }
      }
      case 'close_tab': {
        if (!tabId)
          throw new HarnessError("Action 'close_tab' requires 'tab_id'", 'INVALID_ARGS', {
            hint: 'Call browser(action="tabs") to list active tab_id values.',
          })
        await manager.closeTab(tabId)
        return {
          content: [{ type: 'text', text: `Closed tab [tabId: ${tabId}]` }],
        }
      }
      default:
        throw new HarnessError(`Unknown browser action: ${action}`, 'INVALID_ARGS', {
          hint: 'See the action enum in the tool schema.',
        })
    }
  }

  return {
    name: 'browser',
    title: 'Browser Automation',
    description: `Drive a Chromium browser on THIS PC to build/test what runs here (local dev servers, canvas games). For the public web, use your own browsing/search instead. Local dev servers: only ports ${allowedLocalPorts(manager.config).join(', ') || 'none configured'} are reachable, plus ports opened by servers started through mcph exec. Coordinates x/y/to_x/to_y are CSS pixels in the viewport (top-left origin; same units as snapshot rects and getBoundingClientRect). screenshot returns an image; every response ends with "[new since last call: ...]" when the page threw exceptions, logged console.error, or had HTTP 4xx/5xx/failed requests (use action=console for full logs). Only allowlisted localhost ports and public hosts are reachable.`,
    annotations: {
      title: 'Browser Automation',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'goto',
            'click',
            'type',
            'press',
            'select',
            'scroll',
            'snapshot',
            'screenshot',
            'eval',
            'tabs',
            'new_tab',
            'close_tab',
            'viewport',
            'console',
            'console_errors',
            'failed_requests',
            'mouse_move',
            'mouse_down',
            'mouse_up',
            'drag',
            'tap',
            'wait',
          ],
          description:
            'click: ref/selector, or x+y for a real mouse click (button, click_count, ms=hold). drag: x,y -> to_x,to_y (steps, ms=duration, touch=true for swipe). tap: touch tap at x,y. press: key (ms=hold). wait: ms and/or frames (animation frames) and/or until (JS expression, polled until truthy, timeout_ms). eval: runs in the page (top-level const re-declaration OK, await OK), returns JSON. console: recent logs (level, limit). viewport: width/height/mobile/device_scale_factor (mobile=true enables touch).',
        },
        url: { type: 'string', description: 'URL for goto or new_tab' },
        width: {
          type: 'integer',
          minimum: 200,
          maximum: 3840,
          description: 'Viewport width for viewport action',
        },
        height: {
          type: 'integer',
          minimum: 200,
          maximum: 2160,
          description: 'Viewport height for viewport action',
        },
        mobile: { type: 'boolean', description: 'Emulate mobile viewport (+ touch)' },
        device_scale_factor: {
          type: 'number',
          minimum: 0.5,
          maximum: 4,
          description: 'Device scale factor (DPR) for viewport action (default 1)',
        },
        ref: { type: 'string', description: 'Element ref from snapshot (e.g. e1)' },
        selector: { type: 'string', description: 'CSS selector' },
        x: { type: 'number', description: 'Viewport x (CSS px) for click/mouse_*/drag/tap/scroll' },
        y: { type: 'number', description: 'Viewport y (CSS px)' },
        to_x: { type: 'number', description: 'Drag end x (CSS px)' },
        to_y: { type: 'number', description: 'Drag end y (CSS px)' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button' },
        click_count: { type: 'integer', minimum: 1, maximum: 3, description: '2 = double click' },
        steps: { type: 'integer', minimum: 1, maximum: 100, description: 'Drag move steps (10)' },
        touch: { type: 'boolean', description: 'drag with touch events (swipe)' },
        ms: {
          type: 'number',
          minimum: 0,
          maximum: 60000,
          description: 'Duration ms: hold for click/tap/press, total for drag, sleep for wait',
        },
        frames: {
          type: 'integer',
          minimum: 1,
          maximum: 6000,
          description: 'wait: animation frames',
        },
        until: { type: 'string', description: 'wait: JS expression to poll until truthy' },
        level: {
          type: 'string',
          enum: ['error', 'warn', 'all'],
          description: 'console: minimum level (default all)',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'console: max lines (50)',
        },
        text: { type: 'string', description: 'Text to type' },
        clear: { type: 'boolean', description: 'Clear input before typing' },
        key: { type: 'string', description: 'Key: Enter, Escape, ArrowLeft, Space, a, F5, ...' },
        value: { type: 'string', description: 'Option value to select' },
        delta_y: { type: 'number', description: 'Vertical scroll delta' },
        delta_x: { type: 'number', description: 'Horizontal scroll delta' },
        script: { type: 'string', description: 'JavaScript to evaluate (result returned as JSON)' },
        tab_id: { type: 'string', description: 'Target tab ID (default: first tab)' },
        full_page: { type: 'boolean', description: 'Screenshot the whole scrollable page' },
        format: {
          type: 'string',
          enum: ['jpeg', 'png'],
          description: 'Screenshot format (default jpeg q70, max 1280px wide; png = lossless)',
        },
        timeout_ms: { type: 'number', description: 'eval/wait timeout in ms' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute: async (args) => {
      const res = await run(args)
      const tail = manager.takeNewIssues(args.tab_id as string | undefined)
      if (!tail) return res
      const content: McpContentBlock[] = [...res.content, { type: 'text', text: tail }]
      return { ...res, content }
    },
  }
}
