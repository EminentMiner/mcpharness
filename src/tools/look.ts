/**
 * MCP Tool for inspecting desktop screen, windows, and monitors.
 */

import type { DesktopSidecar } from '../desktop/sidecar.ts'
import { HarnessError } from '../errors.ts'
import type { ToolDefinition } from '../types.ts'

/**
 * Create the `look` tool definition wired to the desktop sidecar.
 */
export function createLookTool(sidecar: DesktopSidecar): ToolDefinition {
  return {
    name: 'look',
    title: 'Inspect Desktop Screen & Windows',
    description:
      'Inspect desktop monitors, windows, or capture screenshots with UIA element annotations.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['screen', 'window', 'monitors', 'windows'],
          description: 'Inspection action to perform',
        },
        monitor: {
          type: 'integer',
          minimum: 0,
          description: 'Monitor index for action=screen',
        },
        hwnd: {
          type: 'string',
          description: 'Window handle hex/decimal string for action=window',
        },
        title_contains: {
          type: 'string',
          description: 'Window title substring for action=window',
        },
        max_dim: {
          type: 'integer',
          minimum: 128,
          maximum: 2560,
          description: 'Maximum dimension (width or height) for screenshots (default 1280)',
        },
        format: {
          type: 'string',
          enum: ['jpeg', 'png'],
          description: 'Image format (default jpeg)',
        },
        include_uia: {
          type: 'boolean',
          description: 'Whether to include UIA element hierarchy/annotations (default true)',
        },
        query: {
          type: 'string',
          description:
            'List only controls and plain text labels containing this (name, role or value)',
        },
        include_minimized: {
          type: 'boolean',
          description: 'Whether to include minimized windows for action=windows (default false)',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Inspect Desktop Screen & Windows',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(args) {
      const action = args.action
      if (
        typeof action !== 'string' ||
        !['screen', 'window', 'monitors', 'windows'].includes(action)
      ) {
        throw new HarnessError(
          "Missing or invalid 'action' parameter for look tool",
          'INVALID_ARGS',
          {
            hint: "Action must be 'screen', 'window', 'monitors', or 'windows'.",
          },
        )
      }

      if (action === 'monitors') {
        const res = await sidecar.monitors()
        const lines = res.monitors.map(
          (m) =>
            `- Monitor ${m.index}: [${m.x}, ${m.y}, ${m.width}x${m.height}] DPI=${m.dpi}${
              m.primary ? ' (primary)' : ''
            }`,
        )
        const text = `Monitors (virtual bounds: ${res.virtualBounds.width}x${res.virtualBounds.height} at [${res.virtualBounds.x}, ${res.virtualBounds.y}]):\n${lines.join(
          '\n',
        )}`
        return {
          content: [{ type: 'text', text }],
          structuredContent: res,
        }
      }

      if (action === 'windows') {
        const includeMinimized = args.include_minimized === true
        const wins = await sidecar.windows(includeMinimized)
        const lines = wins.map(
          (w) =>
            `- [${w.hwnd}] "${w.title}" (${w.processName}) bounds=[${w.bounds.x}, ${w.bounds.y}, ${w.bounds.width}x${w.bounds.height}]${
              w.foreground ? ' [foreground]' : ''
            }${w.protected ? ' [protected]' : ''}${w.minimized ? ' [minimized]' : ''}`,
        )
        const text = `Desktop Windows (${wins.length}):\n${lines.join('\n')}`
        return {
          content: [{ type: 'text', text }],
          structuredContent: { windows: wins },
        }
      }

      if (action === 'screen' || action === 'window') {
        if (action === 'window' && args.hwnd === undefined && args.title_contains === undefined) {
          throw new HarnessError(
            "action='window' requires either 'hwnd' or 'title_contains'",
            'INVALID_ARGS',
            {
              hint: 'Call look(action="windows") first to find a window hwnd or title substring.',
            },
          )
        }

        const monitor = typeof args.monitor === 'number' ? args.monitor : undefined
        const hwnd = typeof args.hwnd === 'string' ? args.hwnd : undefined
        const titleContains =
          typeof args.title_contains === 'string' ? args.title_contains : undefined
        const maxDim = typeof args.max_dim === 'number' ? args.max_dim : 1280
        const format = args.format === 'png' ? 'png' : 'jpeg'
        const includeUia = args.include_uia !== false
        const query = typeof args.query === 'string' && args.query !== '' ? args.query : undefined

        const capture = await sidecar.capture({
          action,
          monitor,
          hwnd,
          titleContains,
          maxDim,
          format,
          includeUia,
          query,
        })

        const elementLines = capture.elements.map(
          (el) =>
            `${el.ref} | ${el.role} | "${el.name}"${
              el.value !== undefined && el.value !== el.name ? ` = "${el.value}"` : ''
            } | [${el.x},${el.y},${el.width},${el.height}] | [${el.patterns.join(', ')}]${
              el.state?.length ? ` | ${el.state.join(', ')}` : ''
            }`,
        )
        const unlisted = capture.elementsTotal - capture.elements.length
        if (unlisted > 0) {
          elementLines.push(`(+${unlisted} more not listed; narrow with query="<text>")`)
        }
        if (capture.uiaTimedOut) {
          elementLines.push('(this window was slow to answer, so controls may be missing)')
        }

        const summary = [
          `shot_id: ${capture.shotId}`,
          `hwnd: ${capture.hwnd || 'desktop'}`,
          `windowTitle: ${capture.windowTitle || 'N/A'}`,
          `size: ${capture.width}x${capture.height} (raw: ${capture.rawWidth}x${capture.rawHeight})`,
          `origin: [${capture.originX}, ${capture.originY}], scale: ${capture.scale}`,
          `redacted: ${capture.redactedCount}, uiaTimedOut: ${Boolean(capture.uiaTimedOut)}`,
          'coords: desktop x/y are 0-1000 across this image, not pixels; pass this shot_id with them',
          `elements (${capture.elements.length}${query ? ` matching "${query}"` : ''}):`,
          ...elementLines,
        ].join('\n')

        const structuredWithoutBytes: Record<string, unknown> = {
          shotId: capture.shotId,
          width: capture.width,
          height: capture.height,
          rawWidth: capture.rawWidth,
          rawHeight: capture.rawHeight,
          scale: capture.scale,
          originX: capture.originX,
          originY: capture.originY,
          monitor: capture.monitor,
          windowTitle: capture.windowTitle,
          hwnd: capture.hwnd,
          redactedCount: capture.redactedCount,
          uiaTimedOut: capture.uiaTimedOut,
          elements: capture.elements,
          elementsTotal: capture.elementsTotal,
        }

        return {
          content: [
            {
              type: 'image',
              mimeType: capture.mimeType,
              data: capture.imageBase64,
            },
            {
              type: 'text',
              text: summary,
            },
          ],
          structuredContent: structuredWithoutBytes,
        }
      }

      throw new HarnessError(`Invalid look action: ${String(action)}`, 'INVALID_ARGS', {
        hint: "Use one of: 'screen', 'window', 'monitors', or 'windows'.",
      })
    },
  }
}
