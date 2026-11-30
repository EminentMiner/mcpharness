/**
 * Structured JSONL logger with automatic secret key/value redaction.
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const SECRET_KEY_RE =
  /(token|secret|password|passwd|authorization|cookie|totp|verifier|code_challenge)/i

function redactValue(key: string, val: unknown): unknown {
  if (SECRET_KEY_RE.test(key)) return '[REDACTED]'
  if (typeof val === 'string' && /^Bearer\s+/i.test(val)) return 'Bearer [REDACTED]'
  if (typeof val === 'string' && /^mcp_(at|rt)_[A-Za-z0-9_-]+$/.test(val)) return '[REDACTED_TOKEN]'
  return val
}

function sanitizeFields(fields?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!fields) return undefined
  const clean: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(fields)) {
    clean[k] = redactValue(k, v)
  }
  return clean
}

export class Logger {
  private readonly logFile: string | null

  constructor(logDir?: string) {
    if (logDir) {
      const day = new Date().toISOString().slice(0, 10).replaceAll('-', '')
      this.logFile = join(logDir, `mcph-${day}.jsonl`)
    } else {
      this.logFile = null
    }
  }

  private emit(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
    const record = {
      ts: new Date().toISOString(),
      level,
      event,
      ...sanitizeFields(fields),
    }
    const line = `${JSON.stringify(record)}\n`
    if (this.logFile) {
      try {
        appendFileSync(this.logFile, line, 'utf8')
      } catch {}
    }
    if (level === 'error' || level === 'warn') {
      process.stderr.write(line)
    }
  }

  debug(event: string, fields?: Record<string, unknown>): void {
    this.emit('debug', event, fields)
  }

  info(event: string, fields?: Record<string, unknown>): void {
    this.emit('info', event, fields)
  }

  warn(event: string, fields?: Record<string, unknown>): void {
    this.emit('warn', event, fields)
  }

  error(event: string, fields?: Record<string, unknown>): void {
    this.emit('error', event, fields)
  }
}
