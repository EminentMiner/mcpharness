/**
 * MCP Tool definition for capability-signed zero-token artifact transfers between Windows host and Gemini Remote Computer.
 */

import { existsSync } from 'node:fs'
import { HarnessError } from '../errors.ts'
import { resolveInRoots } from '../fs/paths.ts'
import type { ArtifactStore } from '../http/artifacts.ts'
import type { McphConfig, ToolContext, ToolDefinition } from '../types.ts'

/**
 * Create the `artifact` tool wired to the shared `ArtifactStore`.
 */
export function createArtifactTool(store: ArtifactStore, config: McphConfig): ToolDefinition {
  return {
    name: 'artifact',
    title: 'Capability-Signed Artifact URL',
    description:
      'Mint short-lived HTTPS capability URLs for direct file transfer between Windows host and Gemini Remote Computer without consuming context tokens.',
    annotations: {
      title: 'Artifact Transfer',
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
          enum: ['download_url', 'upload_url'],
          description:
            'download_url mints a GET URL to read a host file; upload_url mints a single-use PUT URL to write a file.',
        },
        path: {
          type: 'string',
          description: 'Target file path inside workspace roots.',
        },
        ttl_s: {
          type: 'integer',
          minimum: 10,
          maximum: 900,
          description: 'Capability URL lifetime in seconds (default 300, max 900).',
        },
        max_bytes: {
          type: 'integer',
          minimum: 1024,
          maximum: 268435456,
          description: 'Maximum transfer size in bytes (default 256 MiB).',
        },
      },
      required: ['action', 'path'],
      additionalProperties: false,
    },
    execute: async (args: Record<string, unknown>, ctx: ToolContext) => {
      const action = args.action
      const rawPath = args.path
      if (action !== 'download_url' && action !== 'upload_url') {
        throw new HarnessError('Invalid artifact action', 'INVALID_ARGS')
      }
      if (typeof rawPath !== 'string' || rawPath.trim() === '') {
        throw new HarnessError('artifact requires a non-empty path', 'INVALID_ARGS')
      }

      const mode = action === 'download_url' ? 'download' : 'upload'
      const absPath = resolveInRoots(rawPath, ctx.cwd, config.roots, mode === 'download')
      if (mode === 'download' && !existsSync(absPath)) {
        throw new HarnessError(`File not found: ${absPath}`, 'FS_NOT_FOUND')
      }

      const minted = store.mintTicket({
        mode,
        absPath,
        sessionId: ctx.sessionId,
        familyId: ctx.familyId,
        ttlSeconds: typeof args.ttl_s === 'number' ? args.ttl_s : undefined,
        maxBytes: typeof args.max_bytes === 'number' ? args.max_bytes : undefined,
      })

      return {
        content: [
          {
            type: 'text',
            text: `${action} minted (${minted.maxUses} use(s), expires ${new Date(minted.expiresAt).toISOString()}): ${minted.url}`,
          },
        ],
        structuredContent: {
          url: minted.url,
          mode: minted.mode,
          path: minted.path,
          maxBytes: minted.maxBytes,
          maxUses: minted.maxUses,
          expiresAt: minted.expiresAt,
        },
      }
    },
  }
}
