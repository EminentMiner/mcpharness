/**
 * MCP Tool for desktop mouse, keyboard, and UIA input actions.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { DesktopInputParams, DesktopSidecar } from '../desktop/sidecar.ts'
import { HarnessError } from '../errors.ts'
import type { ToolDefinition } from '../types.ts'
import { posixClipboardRead, posixClipboardWrite } from './host-posix.ts'

const execFileAsync = promisify(execFile)

export interface DesktopGuardOptions {
  /**
   * True while an owner decision is pending (OAuth consent popup open, or a policy approval row
   * pending). The desktop tool shares the owner's interactive desktop, so input is refused during
   * that window or a connected model could click "Yes" on its own request.
   */
  readonly ownerDecisionPending?: () => boolean
}

/** Window-title fragments (lower case) of the owner's approval surfaces: consent popup + admin pages. */
const OWNER_SURFACE_TITLES = [
  'mcph - approve connection',
  'mcp harness admin',
  'mcph admin',
] as const

/** Everything that changes state or injects input. `move` and `clipboard_get` are read-only. */
const INPUT_ACTIONS: ReadonlySet<string> = new Set([
  'click',
  'double_click',
  'right_click',
  'drag',
  'type',
  'hotkey',
  'scroll',
  'uia_invoke',
  'uia_set_value',
  'uia_toggle',
  'clipboard_set',
])

const isOwnerSurfaceTitle = (title: string): boolean => {
  const t = title.toLowerCase()
  return OWNER_SURFACE_TITLES.some((needle) => t.includes(needle))
}

/**
 * Create the `desktop` tool definition wired to the desktop sidecar.
 */
export function createDesktopTool(
  sidecar: DesktopSidecar,
  guard: DesktopGuardOptions = {},
): ToolDefinition {
  /** Throws APPROVAL_DENIED when input could reach an owner approval surface. Fails closed. */
  const assertNoOwnerSurface = async (expectedHwnd: string | undefined): Promise<void> => {
    if (guard.ownerDecisionPending?.()) {
      throw new HarnessError(
        'Desktop input is disabled while an owner approval is pending.',
        'APPROVAL_DENIED',
        { hint: 'Wait for the owner to answer the pending consent or policy approval prompt.' },
      )
    }
    const wins = await sidecar.windows()
    const hit = wins.find(
      (w) => isOwnerSurfaceTitle(w.title) && (w.foreground || w.hwnd === expectedHwnd),
    )
    if (hit) {
      throw new HarnessError(
        'Desktop input is refused while the owner approval window is targeted.',
        'APPROVAL_DENIED',
        { hint: 'The foreground window is an mcph approval surface; input is not allowed there.' },
      )
    }
  }

  return {
    name: 'desktop',
    title: 'Desktop Mouse, Keyboard & UIA Input',
    description:
      'Perform mouse clicks, dragging, typing, hotkeys, scrolling, or UIA element interactions.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'click',
            'double_click',
            'right_click',
            'move',
            'drag',
            'type',
            'hotkey',
            'scroll',
            'uia_invoke',
            'uia_set_value',
            'uia_toggle',
            'clipboard_get',
            'clipboard_set',
          ],
          description: 'Input action to perform',
        },
        shot_id: {
          type: 'string',
          description:
            'Screenshot ID associated with element reference (required for ref and uia_* actions)',
        },
        ref: {
          type: 'string',
          description: 'Element reference (e.g. d1)',
        },
        x: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Normalized X coordinate (0-1000)',
        },
        y: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Normalized Y coordinate (0-1000)',
        },
        to_x: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Normalized target X coordinate for drag (0-1000)',
        },
        to_y: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Normalized target Y coordinate for drag (0-1000)',
        },
        text: {
          type: 'string',
          description: 'Text to type for action=type',
        },
        keys: {
          type: 'array',
          items: { type: 'string' },
          description: 'Keys for action=hotkey',
        },
        delta_x: {
          type: 'number',
          description: 'Scroll delta X for action=scroll',
        },
        delta_y: {
          type: 'number',
          description: 'Scroll delta Y for action=scroll',
        },
        value: {
          type: 'string',
          description: 'Value for action=uia_set_value',
        },
        expected_hwnd: {
          type: 'string',
          description: 'Expected window handle verification',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Desktop Mouse, Keyboard & UIA Input',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(args) {
      const action = args.action
      const validActions = [
        'click',
        'double_click',
        'right_click',
        'move',
        'drag',
        'type',
        'hotkey',
        'scroll',
        'uia_invoke',
        'uia_set_value',
        'uia_toggle',
        'clipboard_get',
        'clipboard_set',
      ]
      if (typeof action !== 'string' || !validActions.includes(action)) {
        throw new HarnessError(
          "Missing or invalid 'action' parameter for desktop tool",
          'INVALID_ARGS',
          { hint: `Action must be one of: ${validActions.join(', ')}.` },
        )
      }

      if (INPUT_ACTIONS.has(action)) {
        await assertNoOwnerSurface(
          typeof args.expected_hwnd === 'string' ? args.expected_hwnd : undefined,
        )
      }

      if (action === 'clipboard_get' && process.platform !== 'win32') {
        const clip = (await posixClipboardRead()).slice(0, 65_536)
        return {
          content: [{ type: 'text', text: clip || '(clipboard empty)' }],
          structuredContent: { text: clip },
        }
      }

      if (action === 'clipboard_get') {
        const { stdout } = await execFileAsync(
          'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw',
          ],
          { windowsHide: true, timeout: 5000, maxBuffer: 128 * 1024 },
        )
        const clip = stdout.slice(0, 65_536)
        return {
          content: [{ type: 'text', text: clip || '(clipboard empty)' }],
          structuredContent: { text: clip },
        }
      }

      if (action === 'clipboard_set') {
        const clipText = typeof args.text === 'string' ? args.text : ''
        if (clipText.length > 65_536) {
          throw new HarnessError('Clipboard text exceeds 64 KiB cap', 'INVALID_ARGS', {
            hint: 'Truncate clipboard text to <= 65536 characters.',
          })
        }
        if (process.platform !== 'win32') {
          await posixClipboardWrite(clipText)
        } else if (clipText === '') {
          await execFileAsync(
            'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            [
              '-NoLogo',
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear()',
            ],
            { windowsHide: true, timeout: 5000 },
          )
        } else {
          const b64 = Buffer.from(clipText, 'utf8').toString('base64')
          await execFileAsync(
            'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            [
              '-NoLogo',
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `$t=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`,
            ],
            { windowsHide: true, timeout: 5000 },
          )
        }
        return {
          content: [{ type: 'text', text: `Copied ${clipText.length} chars to clipboard.` }],
          structuredContent: { copiedChars: clipText.length },
        }
      }

      const shotId = typeof args.shot_id === 'string' ? args.shot_id : undefined
      const ref = typeof args.ref === 'string' ? args.ref : undefined
      const x = typeof args.x === 'number' ? args.x : undefined
      const y = typeof args.y === 'number' ? args.y : undefined
      const toX = typeof args.to_x === 'number' ? args.to_x : undefined
      const toY = typeof args.to_y === 'number' ? args.to_y : undefined
      const text = typeof args.text === 'string' ? args.text : undefined
      const keys = Array.isArray(args.keys)
        ? args.keys.filter((k) => typeof k === 'string')
        : undefined
      const deltaX = typeof args.delta_x === 'number' ? args.delta_x : undefined
      const deltaY = typeof args.delta_y === 'number' ? args.delta_y : undefined
      const value = typeof args.value === 'string' ? args.value : undefined
      const expectedHwnd = typeof args.expected_hwnd === 'string' ? args.expected_hwnd : undefined

      if (action === 'uia_invoke' || action === 'uia_toggle' || action === 'uia_set_value') {
        if (!shotId || !ref) {
          throw new HarnessError(
            `Action '${action}' requires both 'shot_id' and 'ref'`,
            'INVALID_ARGS',
            {
              hint: 'Provide shot_id and ref obtained from look action.',
            },
          )
        }
        if (action === 'uia_set_value' && (!value || value.trim() === '')) {
          throw new HarnessError(
            "Action 'uia_set_value' requires non-empty 'value'",
            'INVALID_ARGS',
            { hint: 'Provide the string value to assign to the target UIA control.' },
          )
        }

        const uiaActionName =
          action === 'uia_invoke' ? 'invoke' : action === 'uia_set_value' ? 'set_value' : 'toggle'
        const res = await sidecar.uiaAction({
          action: uiaActionName,
          shotId,
          ref,
          value,
          expectedHwnd,
        })
        return {
          content: [
            {
              type: 'text',
              text: `Successfully executed UIA action '${action}' on ref '${ref}' (shot: ${shotId})${
                res.state ? ` [state: ${res.state}]` : ''
              }`,
            },
          ],
          structuredContent: res,
        }
      }

      if (action === 'type') {
        if (!text || text === '') {
          throw new HarnessError("Action 'type' requires non-empty 'text'", 'INVALID_ARGS', {
            hint: 'Provide non-empty text to send to the focused window.',
          })
        }
        const res = await sidecar.input({
          action: 'type',
          text,
          expectedHwnd,
        })
        return {
          content: [{ type: 'text', text: `Successfully typed text (${text.length} chars).` }],
          structuredContent: res,
        }
      }

      if (action === 'hotkey') {
        if (!keys || keys.length === 0) {
          throw new HarnessError(
            "Action 'hotkey' requires non-empty 'keys' array",
            'INVALID_ARGS',
            { hint: 'Provide an array of keys such as ["ctrl", "c"] or ["alt", "tab"].' },
          )
        }
        const res = await sidecar.input({
          action: 'hotkey',
          keys,
          expectedHwnd,
        })
        return {
          content: [{ type: 'text', text: `Successfully executed hotkey: ${keys.join('+')}` }],
          structuredContent: res,
        }
      }

      const hasRef = Boolean(ref && shotId)
      const hasCoords = x !== undefined && y !== undefined

      if (action === 'scroll') {
        if (deltaX === undefined && deltaY === undefined) {
          throw new HarnessError(
            "Action 'scroll' requires at least 'delta_x' or 'delta_y'",
            'INVALID_ARGS',
            { hint: 'Provide numeric delta_y (e.g. -3 or 3) and/or delta_x.' },
          )
        }
      } else if (action === 'drag') {
        if (!hasRef && (!hasCoords || toX === undefined || toY === undefined)) {
          throw new HarnessError(
            "Action 'drag' requires either (ref && shot_id) or (x, y and to_x, to_y)",
            'INVALID_ARGS',
            { hint: 'Provide x, y, to_x, to_y (0-1000) or ref + shot_id from look.' },
          )
        }
      } else {
        if (!hasRef && !hasCoords) {
          throw new HarnessError(
            `Action '${action}' requires either (ref && shot_id) or (x, y)`,
            'INVALID_ARGS',
            {
              hint: ref
                ? 'Provide shot_id from look alongside ref, or pass normalized x, y (0-1000).'
                : 'Specify ref with shot_id or normalized x, y coordinates (0-1000).',
            },
          )
        }
      }

      const inputAction = action as DesktopInputParams['action']
      const res = await sidecar.input({
        action: inputAction,
        shotId,
        ref,
        x,
        y,
        toX,
        toY,
        deltaX,
        deltaY,
        expectedHwnd,
      })

      const posInfo =
        res.screenX !== undefined && res.screenY !== undefined
          ? ` at screen [${res.screenX}, ${res.screenY}]`
          : ''
      return {
        content: [
          {
            type: 'text',
            text: `Successfully executed pointer action '${action}'${posInfo}`,
          },
        ],
        structuredContent: res,
      }
    },
  }
}
