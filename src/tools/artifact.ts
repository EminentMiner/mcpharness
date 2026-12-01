/**
 * MCP Tool definition for capability-signed zero-token artifact transfers between Windows host and Gemini Remote Computer.
 */

import { existsSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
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
      'Move files between this PC and your sandbox without putting them in context. download_url: a short-lived link to fetch a PC file. upload_url: a single-use PUT link to write a PC file; ChatGPT: instead pass your sandbox file (/mnt/data/...) as `file` and mcph saves it at `path` directly (path may be a folder).',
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
            'download_url mints a GET URL to read a host file; upload_url mints a single-use PUT URL to write a file (binaries or large files only: text, code and patches go straight into code_patch, which needs no upload command).',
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
        file: {
          type: 'object',
          description:
            'ChatGPT only, with upload_url: the file to save (ChatGPT fills this from a /mnt/data path). No link or upload command needed.',
          properties: {
            download_url: { type: 'string' },
            file_id: { type: 'string' },
            mime_type: { type: 'string' },
            file_name: { type: 'string' },
          },
          required: ['download_url', 'file_id'],
          additionalProperties: false,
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
    _meta: { 'openai/fileParams': ['file'] },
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
      const file = args.file as { download_url?: unknown; file_name?: unknown } | undefined
      if (file && typeof file.download_url === 'string') {
        if (mode !== 'upload') {
          throw new HarnessError('file is only used with action=upload_url', 'INVALID_ARGS')
        }
        let target = resolveInRoots(rawPath, ctx.cwd, config.roots, false)
        if (existsSync(target) && statSync(target).isDirectory()) {
          const name = basename(String(file.file_name ?? '').replaceAll('\\', '/'))
          if (!name || name === '.' || name === '..') {
            throw new HarnessError('path is a folder and the file has no name', 'INVALID_ARGS', {
              hint: 'Give the full target file path.',
            })
          }
          target = resolveInRoots(join(target, name), ctx.cwd, config.roots, false)
        }
        const saved = await store.saveFromUrl({
          absPath: target,
          url: file.download_url,
          sessionId: ctx.sessionId,
          maxBytes: typeof args.max_bytes === 'number' ? args.max_bytes : undefined,
          signal: ctx.signal,
        })
        return {
          content: [
            {
              type: 'text',
              text: `Saved ${saved.bytes} bytes to ${saved.path} (sha256 ${saved.sha256})`,
            },
          ],
          structuredContent: { ...saved },
        }
      }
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
