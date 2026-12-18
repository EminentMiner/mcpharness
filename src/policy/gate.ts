/**
 * Policy execution gate enforcing risk classification, approvals, and auditing for mcph tool calls.
 */

import { randomUUID } from 'node:crypto'
import type { HarnessDb } from '../db/db.ts'
import { formatHarnessError, HarnessError } from '../errors.ts'
import { resolveInRoots } from '../fs/paths.ts'
import { computeFileVersion } from '../fs/version.ts'
import { sendApprovalToast } from '../http/toast.ts'
import { sha256Jcs } from '../policy/jcs.ts'
import {
  type ClassifyRiskOptions,
  classifyRisk,
  type PolicyClassification,
} from '../policy/reckless.ts'
import { extractToolTargetPaths } from '../policy/targets.ts'
import type { McphConfig, ToolContext, ToolDefinition, ToolResult } from '../types.ts'

/** Browser actions that only navigate or observe; everything else is input and is locked in Plan Mode. */
const BROWSER_PLAN_MODE_ACTIONS = new Set([
  'goto',
  'snapshot',
  'screenshot',
  'viewport',
  'scroll',
  'wait',
  'tabs',
  'new_tab',
  'close_tab',
  'console',
  'console_errors',
  'failed_requests',
])

export interface ApprovalPendingEvent {
  readonly approvalId: string
  readonly sessionId: string
  readonly toolName: string
  readonly tier: string
  readonly summary: string
  readonly adminUrl: string
}

export type ApprovalListener = (event: ApprovalPendingEvent) => void

export interface PolicyGateOptions {
  readonly db: HarnessDb
  readonly config: McphConfig
  readonly adminBaseUrl?: string
  readonly approvalTimeoutMs?: number
  readonly isOwnerPresent?: () => boolean
  readonly onToast?: (opts: {
    readonly summary: string
    readonly toolName: string
    readonly tier: string
    readonly adminUrl: string
  }) => void
}

/**
 * Manages risk gatekeeping, interactive approvals, audit trails, and execution safety.
 */
export class PolicyGate {
  private readonly db: HarnessDb
  private readonly config: McphConfig
  private readonly adminBaseUrl: string
  private readonly approvalTimeoutMs: number
  private readonly isOwnerPresent?: () => boolean
  private readonly onToast?: PolicyGateOptions['onToast']
  private readonly listeners = new Set<ApprovalListener>()
  private readonly waiters = new Map<string, (decision: 'approved' | 'denied') => void>()

  constructor(options: PolicyGateOptions) {
    this.db = options.db
    this.config = options.config
    this.adminBaseUrl = options.adminBaseUrl ?? `http://127.0.0.1:${options.config.adminPort}`
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? options.config.approvalTimeoutMs ?? 60_000
    this.isOwnerPresent = options.isOwnerPresent
    this.onToast = options.onToast
  }

  /** True when at least one SSE/listener client is actively watching approvals. */
  hasApprovalListeners(): boolean {
    return this.listeners.size > 0
  }

  /**
   * Subscribe to approval pending events. Returns an unsubscribe function.
   */
  subscribeApprovals(listener: ApprovalListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Resolve a pending approval (approved or denied), updating the database, audit table, and wake up waiters.
   */
  resolveApproval(approvalId: string, decision: 'approved' | 'denied', actor = 'admin'): boolean {
    const now = Date.now()
    return this.db.tx(() => {
      const selectStmt = this.db.prepare(
        'SELECT approval_id, session_id, tool_name, tier, summary FROM approvals WHERE approval_id = ? AND status = ?',
      )
      const row = selectStmt.get(approvalId, 'pending') as
        | {
            readonly approval_id: string
            readonly session_id: string
            readonly tool_name: string
            readonly tier: string
            readonly summary: string
          }
        | undefined

      if (!row) {
        return false
      }

      const updateStmt = this.db.prepare(
        'UPDATE approvals SET status = ?, decided_at = ? WHERE approval_id = ? AND status = ?',
      )
      const updateRes = updateStmt.run(decision, now, approvalId, 'pending')
      if (updateRes.changes === 0) {
        return false
      }

      const auditStmt = this.db.prepare(
        'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      auditStmt.run(
        now,
        row.session_id,
        actor,
        `approval:${decision}`,
        row.tool_name,
        decision === 'approved' ? 'ok' : 'denied',
        JSON.stringify({ approvalId, tier: row.tier, summary: row.summary }),
      )

      const waiter = this.waiters.get(approvalId)
      if (waiter) {
        this.waiters.delete(approvalId)
        waiter(decision)
      }

      return true
    })
  }

  /**
   * Dispatches a tool call through the policy gate, handling classification, approvals, audit logs, and execution.
   * Plan Mode permits browser reads through an allowlist. Wait expressions count as browser input.
   * Finalizes the running call record on every early exit, including expired or denied approvals.
   */
  async dispatchToolCall(
    tool: ToolDefinition,
    rawArgs: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    if (this.config.paused === true) {
      throw new HarnessError('All tools are paused by the owner in the admin console.', 'PAUSED', {
        hint: 'Ask the owner to resume tools in the mcph admin dashboard.',
      })
    }

    const wfRow = this.db
      .prepare('SELECT plan_mode FROM session_workflow WHERE session_id = ?')
      .get(ctx.sessionId) as { readonly plan_mode?: number } | undefined
    if (wfRow?.plan_mode === 1) {
      const locked =
        tool.name === 'code_patch' ||
        (tool.name === 'desktop' && rawArgs.action !== 'snapshot') ||
        (tool.name === 'artifact' && rawArgs.action === 'upload_url') ||
        (tool.name === 'browser' && !BROWSER_PLAN_MODE_ACTIONS.has(String(rawArgs.action))) ||
        (tool.name === 'browser' &&
          rawArgs.action === 'wait' &&
          rawArgs.until !== undefined &&
          rawArgs.until !== null &&
          String(rawArgs.until) !== '') ||
        (tool.name === 'host' &&
          (rawArgs.action === 'clipboard_write' || rawArgs.action === 'open_path')) ||
        (tool.name === 'exec' && rawArgs.elevated === true)
      if (locked) {
        throw new HarnessError(
          'Session is in Plan Mode (editing tools are locked). Complete read-only investigation and call workflow(action="exit_plan_mode", plan=...) first.',
          'PLAN_MODE_LOCKED',
          {
            hint: 'Call workflow with action="exit_plan_mode" and your plan to unlock mutating tools.',
          },
        )
      }
    }

    const resolvedTargetPaths: string[] = []
    for (const p of extractToolTargetPaths(tool.name, rawArgs)) {
      try {
        const abs = resolveInRoots(p, ctx.cwd, this.config.roots, false)
        resolvedTargetPaths.push(abs)
      } catch {
        resolvedTargetPaths.push(p)
      }
    }

    const targetVersions: Record<string, string> = {}
    for (const abs of resolvedTargetPaths) {
      try {
        targetVersions[abs] = `present:${computeFileVersion(abs).version}`
      } catch {
        targetVersions[abs] = 'absent'
      }
    }

    const classifyOpts: ClassifyRiskOptions = {
      dataDir: this.config.dataDir,
      cwd: ctx.cwd,
      policyBypass: this.config.policyBypass,
    }

    let decision: PolicyClassification = classifyRisk(
      tool.name,
      rawArgs,
      resolvedTargetPaths,
      classifyOpts,
    )

    if (this.config.policyMode === 'strict') {
      if (decision.action === 'allow' && decision.tier !== 'T0') {
        decision = {
          ...decision,
          action: 'ask',
          consequences: {
            ...decision.consequences,
            summary: `[Strict Mode Escalation] ${decision.consequences.summary}`,
          },
        }
      }
    }

    const now = Date.now()
    const argsDigest = sha256Jcs(rawArgs)

    this.db.tx(() => {
      const ensureCallStmt = this.db.prepare(
        'INSERT OR IGNORE INTO calls (call_id, session_id, tool_name, args_digest, outcome, started_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      ensureCallStmt.run(ctx.callId, ctx.sessionId, tool.name, argsDigest, 'running', now)
    })

    let timedOut = false
    try {
      if (decision.action === 'deny') {
        this.db.tx(() => {
          const auditStmt = this.db.prepare(
            'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          auditStmt.run(
            now,
            ctx.sessionId,
            'policy',
            'tool:call',
            tool.name,
            'denied',
            JSON.stringify({ reason: decision.reason, tier: decision.tier }),
          )
        })
        throw new HarnessError(decision.reason, 'APPROVAL_DENIED', {
          data: { policyCode: 'POLICY_DENIED', tier: decision.tier },
        })
      }

      if (decision.action === 'ask') {
        const approvalId = `apr_${randomUUID()}`
        const planDigest = sha256Jcs({ tool: tool.name, args: rawArgs, targetVersions })
        const expiresAt = now + this.approvalTimeoutMs
        const adminUrl = `${this.adminBaseUrl}/admin/approvals?id=${approvalId}`

        this.db.tx(() => {
          const insertApproval = this.db.prepare(
            'INSERT INTO approvals (approval_id, session_id, call_id, tool_name, tier, plan_digest, summary, consequences_json, target_versions_json, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          insertApproval.run(
            approvalId,
            ctx.sessionId,
            ctx.callId,
            tool.name,
            decision.tier,
            planDigest,
            decision.consequences.summary,
            JSON.stringify(decision.consequences),
            JSON.stringify(targetVersions),
            'pending',
            now,
            expiresAt,
          )
        })

        const event: ApprovalPendingEvent = {
          approvalId,
          sessionId: ctx.sessionId,
          toolName: tool.name,
          tier: decision.tier,
          summary: decision.consequences.summary,
          adminUrl,
        }

        if (this.onToast) {
          this.onToast({
            summary: decision.consequences.summary,
            toolName: tool.name,
            tier: decision.tier,
            adminUrl,
          })
        } else {
          sendApprovalToast({
            summary: decision.consequences.summary,
            toolName: tool.name,
            tier: decision.tier,
            adminUrl,
          })
        }

        for (const listener of this.listeners) {
          try {
            listener(event)
          } catch {}
        }

        if (this.isOwnerPresent && !this.isOwnerPresent()) {
          this.db.tx(() => {
            this.db
              .prepare('UPDATE approvals SET status = ? WHERE approval_id = ?')
              .run('expired', approvalId)
            this.db
              .prepare(
                'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
              )
              .run(
                Date.now(),
                ctx.sessionId,
                'system',
                'approval:unattended',
                tool.name,
                'error',
                JSON.stringify({ approvalId }),
              )
          })
          throw new HarnessError(
            `Approval required (${decision.tier}: ${decision.reason}), but no owner admin dashboard session is currently open. Open the mcph admin dashboard (npm run admin-link) and retry, or rephrase to a safer equivalent.`,
            'APPROVAL_REQUIRED',
            { data: { approvalId, unattended: true } },
          )
        }

        const approvalResultPromise = new Promise<'approved' | 'denied'>((resolvePromise) => {
          this.waiters.set(approvalId, resolvePromise)
        })

        const timeoutPromise = new Promise<'timeout'>((resolvePromise) => {
          setTimeout(() => resolvePromise('timeout'), this.approvalTimeoutMs)
        })

        const abortPromise = new Promise<'aborted'>((resolvePromise) => {
          if (ctx.signal.aborted) {
            resolvePromise('aborted')
          } else {
            ctx.signal.addEventListener('abort', () => resolvePromise('aborted'), { once: true })
          }
        })

        const outcome = await Promise.race([approvalResultPromise, timeoutPromise, abortPromise])

        this.waiters.delete(approvalId)

        if (outcome === 'aborted') {
          this.db.tx(() => {
            this.db
              .prepare('UPDATE approvals SET status = ? WHERE approval_id = ?')
              .run('expired', approvalId)
            this.db
              .prepare('UPDATE calls SET outcome = ?, ended_at = ? WHERE call_id = ?')
              .run('cancelled', Date.now(), ctx.callId)
          })
          throw new HarnessError('Cancelled while awaiting approval', 'CALL_CANCELLED')
        }

        if (outcome === 'timeout') {
          timedOut = true
          this.db.tx(() => {
            this.db
              .prepare('UPDATE approvals SET status = ? WHERE approval_id = ?')
              .run('expired', approvalId)
            const auditStmt = this.db.prepare(
              'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
            )
            auditStmt.run(
              Date.now(),
              ctx.sessionId,
              'system',
              'approval:timeout',
              tool.name,
              'error',
              JSON.stringify({ approvalId }),
            )
          })
          throw new HarnessError(
            `Approval timed out (${decision.tier}: ${decision.reason}). The owner was notified but didn't respond. Rephrase to a safer equivalent or ask the user to approve in the mcph admin dashboard.`,
            'APPROVAL_REQUIRED',
            {
              data: { approvalId },
            },
          )
        }

        if (outcome === 'denied') {
          this.db.tx(() => {
            const auditStmt = this.db.prepare(
              'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
            )
            auditStmt.run(
              Date.now(),
              ctx.sessionId,
              'admin',
              'approval:denied',
              tool.name,
              'denied',
              JSON.stringify({ approvalId }),
            )
          })
          throw new HarnessError(
            `Approval denied (${decision.tier}: ${decision.reason}). Rephrase to a safer equivalent or ask the user to approve in the mcph admin dashboard.`,
            'APPROVAL_DENIED',
            { data: { approvalId } },
          )
        }

        for (const abs of resolvedTargetPaths) {
          const expectedState = targetVersions[abs]
          let actualState = 'absent'
          try {
            actualState = `present:${computeFileVersion(abs).version}`
          } catch {
            actualState = 'absent'
          }
          if (expectedState && actualState !== expectedState) {
            throw new HarnessError(
              `File state changed for ${abs}: expected ${expectedState}, got ${actualState}`,
              'FS_STALE_VERSION',
            )
          }
        }

        const consumeNow = Date.now()
        const consumed = this.db.tx(() => {
          const stmt = this.db.prepare(
            'UPDATE approvals SET status = ? WHERE approval_id = ? AND status = ? AND plan_digest = ? AND expires_at > ?',
          )
          const res = stmt.run('consumed', approvalId, 'approved', planDigest, consumeNow)
          return res.changes > 0
        })

        if (!consumed) {
          throw new HarnessError('Approval could not be consumed', 'APPROVAL_DENIED')
        }
      }
    } catch (err: unknown) {
      const code = timedOut
        ? 'APPROVAL_TIMEOUT'
        : err instanceof HarnessError
          ? err.code
          : 'INTERNAL'
      const errorJson = JSON.stringify({
        isError: true,
        code,
        content: [{ type: 'text', text: formatHarnessError(err).slice(0, 4000) }],
      })
      this.db.tx(() => {
        this.db
          .prepare(
            "UPDATE calls SET outcome = 'error', error_code = ?, result_json = ?, ended_at = ? WHERE call_id = ? AND outcome = 'running'",
          )
          .run(code, errorJson, Date.now(), ctx.callId)
      })
      throw err
    }

    try {
      const res = await tool.execute(rawArgs, ctx)
      const endedAt = Date.now()
      const resultBytes = res.content.reduce(
        (sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0),
        0,
      )
      const rawBytes =
        typeof res.structuredContent?.rawBytes === 'number'
          ? res.structuredContent.rawBytes
          : resultBytes
      this.db.tx(() => {
        const updateCall = this.db.prepare(
          'UPDATE calls SET outcome = ?, result_json = NULL, result_bytes = ?, raw_bytes = ?, ended_at = ? WHERE call_id = ?',
        )
        updateCall.run('ok', resultBytes, rawBytes, endedAt, ctx.callId)

        const auditStmt = this.db.prepare(
          'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        auditStmt.run(
          endedAt,
          ctx.sessionId,
          'agent',
          'tool:call',
          tool.name,
          'ok',
          JSON.stringify({
            callId: ctx.callId,
            ...(decision.bypassed?.length ? { bypassed: decision.bypassed } : {}),
          }),
        )
      })
      return res
    } catch (err: unknown) {
      const endedAt = Date.now()
      const harnessErr =
        err instanceof HarnessError
          ? err
          : new HarnessError(err instanceof Error ? err.message : String(err), 'INTERNAL', {
              cause: err,
            })

      const callOutcome = harnessErr.code === 'CALL_CANCELLED' ? 'cancelled' : 'error'
      const errorJson = JSON.stringify({
        isError: true,
        code: harnessErr.code,
        content: [{ type: 'text', text: formatHarnessError(harnessErr).slice(0, 4000) }],
      })

      this.db.tx(() => {
        const updateCall = this.db.prepare(
          'UPDATE calls SET outcome = ?, error_code = ?, result_json = ?, ended_at = ? WHERE call_id = ?',
        )
        updateCall.run(callOutcome, harnessErr.code, errorJson, endedAt, ctx.callId)

        const auditStmt = this.db.prepare(
          'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        auditStmt.run(
          endedAt,
          ctx.sessionId,
          'agent',
          'tool:call',
          tool.name,
          'error',
          JSON.stringify({
            callId: ctx.callId,
            code: harnessErr.code,
            message: harnessErr.message,
            ...(decision.bypassed?.length ? { bypassed: decision.bypassed } : {}),
          }),
        )
      })
      throw harnessErr
    }
  }
}
