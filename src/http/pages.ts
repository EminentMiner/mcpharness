/**
 * HTML rendering functions for the admin dashboard and login pages.
 */

import { escapeHtml } from '../retention/ansi.ts'
import type { PendingConsentView } from './oauth.ts'

export interface LoginPageOptions {
  readonly csrfToken: string
  readonly error?: string
  readonly bootstrapToken?: string
}

export interface DashboardPageOptions {
  readonly csrfToken: string
  readonly pendingConsents: readonly PendingConsentView[]
  readonly pendingApprovals: readonly any[]
  readonly recentCalls: readonly any[]
  readonly recentAudit: readonly any[]
  readonly sessions: readonly any[]
  readonly families: readonly any[]
  readonly jobs: readonly any[]
}

/**
 * Render the admin login HTML page.
 */
export function renderLoginPage(options: LoginPageOptions): string {
  const errorHtml = options.error
    ? `<div style="background: rgba(239, 68, 68, 0.15); border: 1px solid #ef4444; color: #fca5a5; padding: 12px 16px; border-radius: 8px; margin-bottom: 20px; font-size: 14px;">${escapeHtml(
        options.error,
      )}</div>`
    : ''

  const bootstrapValue = options.bootstrapToken ? escapeHtml(options.bootstrapToken) : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MCP Harness Admin - Login</title>
  <style>
    body {
      background-color: #0f172a;
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      display: flex;
      justify-content: center;
      align-items: center;
      height: 100vh;
      margin: 0;
    }
    .card {
      background: #1e293b;
      border: 1px solid #334155;
      padding: 32px;
      border-radius: 12px;
      width: 100%;
      max-width: 400px;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.3);
    }
    h1 {
      margin-top: 0;
      font-size: 22px;
      font-weight: 600;
      color: #f8fafc;
      margin-bottom: 24px;
      text-align: center;
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 500;
      color: #94a3b8;
      margin-bottom: 8px;
    }
    input {
      width: 100%;
      padding: 10px 14px;
      background: #0f172a;
      border: 1px solid #475569;
      border-radius: 6px;
      color: #f8fafc;
      font-size: 14px;
      margin-bottom: 16px;
      box-sizing: border-box;
    }
    input:focus {
      outline: none;
      border-color: #3b82f6;
    }
    button {
      width: 100%;
      padding: 10px 16px;
      background: #3b82f6;
      border: none;
      border-radius: 6px;
      color: #white;
      color: #ffffff;
      font-weight: 600;
      font-size: 14px;
      cursor: pointer;
      transition: background 0.2s;
    }
    button:hover {
      background: #2563eb;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>MCP Harness Admin</h1>
    ${errorHtml}
    <form method="POST" action="/login">
      <input type="hidden" name="_csrf" value="${escapeHtml(options.csrfToken)}">
      <div style="margin-bottom: 16px;">
        <label for="token">Bootstrap Token (run <code>npm run admin-link</code>)</label>
        <input type="text" id="token" name="token" value="${bootstrapValue}" placeholder="Paste bootstrap token" required>
      </div>
      <button type="submit">Sign In</button>
    </form>
  </div>
</body>
</html>`
}

/**
 * Render the admin dashboard HTML page.
 */
export function renderDashboardPage(options: DashboardPageOptions): string {
  const csrf = escapeHtml(options.csrfToken)

  const pendingHtml =
    options.pendingApprovals.length === 0
      ? '<div style="color: #64748b; font-size: 14px; padding: 12px 0;">No pending policy approvals.</div>'
      : options.pendingApprovals
          .map((app: any) => {
            const id = escapeHtml(String(app.approval_id ?? app.approvalId ?? ''))
            const toolName = escapeHtml(String(app.tool_name ?? app.toolName ?? ''))
            const tier = escapeHtml(String(app.tier ?? ''))
            const summary = escapeHtml(String(app.summary ?? ''))
            return `
          <div style="background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 16px; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center;">
            <div>
              <div style="display: flex; gap: 8px; align-items: center; margin-bottom: 6px;">
                <span style="background: #3b82f6; color: white; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 600;">${tier}</span>
                <strong style="font-size: 15px; color: #f8fafc;">${toolName}</strong>
              </div>
              <div style="font-size: 13px; color: #94a3b8; margin-bottom: 4px;">${summary}</div>
              <div style="font-size: 11px; color: #64748b;">ID: ${id}</div>
            </div>
            <div style="display: flex; gap: 8px;">
              <form method="POST" action="/api/approvals/${id}/approve" style="margin:0;">
                <input type="hidden" name="_csrf" value="${csrf}">
                <button type="submit" style="background: #10b981; color: white; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; font-size: 13px;">Approve Once</button>
              </form>
              <form method="POST" action="/api/approvals/${id}/deny" style="margin:0;">
                <input type="hidden" name="_csrf" value="${csrf}">
                <button type="submit" style="background: #ef4444; color: white; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; font-size: 13px;">Deny</button>
              </form>
            </div>
          </div>
        `
          })
          .join('')

  const familiesHtml =
    options.families.length === 0
      ? '<div style="color: #64748b; font-size: 14px; padding: 8px 0;">No active OAuth token families.</div>'
      : options.families
          .map((fam: any) => {
            const familyId = escapeHtml(String(fam.family_id ?? fam.familyId ?? ''))
            const clientId = escapeHtml(String(fam.client_id ?? fam.clientId ?? ''))
            const status = escapeHtml(String(fam.status ?? 'active'))
            return `
          <div style="background: #0f172a; border: 1px solid #334155; border-radius: 6px; padding: 12px 16px; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center;">
            <div>
              <div style="font-size: 13px; font-weight: 600; color: #f8fafc;">Family: ${familyId}</div>
              <div style="font-size: 11px; color: #94a3b8;">Client: ${clientId} | Status: ${status}</div>
            </div>
            <form method="POST" action="/api/families/${familyId}/revoke" style="margin:0;">
              <input type="hidden" name="_csrf" value="${csrf}">
              <button type="submit" style="background: #ef4444; color: white; border: none; padding: 6px 10px; border-radius: 4px; font-size: 12px; cursor: pointer;">Revoke</button>
            </form>
          </div>
        `
          })
          .join('')

  const jobsHtml =
    options.jobs.length === 0
      ? '<div style="color: #64748b; font-size: 14px; padding: 8px 0;">No running jobs.</div>'
      : options.jobs
          .map((job: any) => {
            const jobId = escapeHtml(String(job.job_id ?? job.jobId ?? ''))
            const cmd = escapeHtml(String(job.command_preview ?? job.commandPreview ?? ''))
            const status = escapeHtml(String(job.status ?? ''))
            return `
          <div style="background: #0f172a; border: 1px solid #334155; border-radius: 6px; padding: 10px 14px; margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center;">
            <div style="font-size: 13px;">
              <span style="font-family: monospace; color: #38bdf8;">${jobId}</span>: <span style="color: #f8fafc;">${cmd}</span>
            </div>
            <span style="font-size: 11px; background: #334155; padding: 2px 6px; border-radius: 4px; color: #cbd5e1;">${status}</span>
          </div>
        `
          })
          .join('')

  const callsRows =
    options.recentCalls.length === 0
      ? '<tr><td colspan="5" style="padding: 12px; text-align: center; color: #64748b;">No recent tool calls.</td></tr>'
      : options.recentCalls
          .map((c: any) => {
            const callId = escapeHtml(String(c.call_id ?? c.callId ?? ''))
            const toolName = escapeHtml(String(c.tool_name ?? c.toolName ?? ''))
            const tier = escapeHtml(String(c.tier ?? ''))
            const outcome = escapeHtml(String(c.outcome ?? ''))
            const ts = new Date(
              Number(c.started_at ?? c.startedAt ?? Date.now()),
            ).toLocaleTimeString()
            return `
          <tr style="border-bottom: 1px solid #334155;">
            <td style="padding: 10px; font-family: monospace; font-size: 12px; color: #94a3b8;">${callId}</td>
            <td style="padding: 10px; font-weight: 500;">${toolName}</td>
            <td style="padding: 10px;"><span style="background: #334155; padding: 2px 6px; border-radius: 4px; font-size: 11px;">${tier}</span></td>
            <td style="padding: 10px; color: ${outcome === 'ok' || outcome === 'running' ? '#10b981' : '#ef4444'};">${outcome}</td>
            <td style="padding: 10px; font-size: 12px; color: #94a3b8;">${ts}</td>
          </tr>
        `
          })
          .join('')

  const auditRows =
    options.recentAudit.length === 0
      ? '<tr><td colspan="4" style="padding: 12px; text-align: center; color: #64748b;">No recent audit events.</td></tr>'
      : options.recentAudit
          .map((a: any) => {
            const eventId = escapeHtml(String(a.audit_id ?? ''))
            const eventType = escapeHtml(String(a.action ?? ''))
            const details = escapeHtml(
              [a.actor, a.target, a.outcome, a.detail_json]
                .filter((v) => v != null && v !== '')
                .join(' | '),
            )
            const ts = new Date(Number(a.ts ?? Date.now())).toLocaleTimeString()
            return `
          <tr style="border-bottom: 1px solid #334155;">
            <td style="padding: 10px; font-family: monospace; font-size: 12px; color: #94a3b8;">${eventId}</td>
            <td style="padding: 10px; font-weight: 500; color: #38bdf8;">${eventType}</td>
            <td style="padding: 10px; font-size: 12px; color: #cbd5e1; max-width: 400px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${details}</td>
            <td style="padding: 10px; font-size: 12px; color: #94a3b8;">${ts}</td>
          </tr>
        `
          })
          .join('')

  const consentsHtml =
    options.pendingConsents.length === 0
      ? '<div style="color: #64748b; font-size: 14px; padding: 12px 0;">No pending OAuth connection requests.</div>'
      : options.pendingConsents
          .map((c) => {
            const txId = escapeHtml(c.txId)
            const decide = (decision: 'approve' | 'deny', label: string, bg: string) => `
              <form method="POST" action="/api/oauth/consent" style="margin:0;">
                <input type="hidden" name="_csrf" value="${csrf}">
                <input type="hidden" name="tx_id" value="${txId}">
                <input type="hidden" name="decision" value="${decision}">
                <button type="submit" style="background: ${bg}; color: white; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; font-size: 13px;">${label}</button>
              </form>`
            return `
          <div style="background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 16px; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;">
            <div>
              <div style="font-size: 15px; font-weight: 600; color: #f8fafc;">${escapeHtml(c.clientName)}</div>
              <div style="font-size: 12px; color: #94a3b8; margin: 4px 0;">Client ID: ${escapeHtml(c.clientId)} | Scope: ${escapeHtml(c.scope)}</div>
              <div style="font-size: 12px; color: ${c.selfRegistered ? '#fbbf24' : '#94a3b8'}; margin: 4px 0;">${c.selfRegistered ? 'Self-registered client (name not verified)' : 'Configured client'}</div>
              <div style="font-size: 12px; color: #94a3b8; margin: 4px 0; word-break: break-all;">Returns to: ${escapeHtml(c.redirectUri)}</div>
              <div style="font-size: 12px; color: #94a3b8;">Match code: <code style="font-size: 20px; letter-spacing: 3px; color: #38bdf8; background: #1e293b; padding: 2px 8px; border-radius: 4px;">${escapeHtml(c.matchCode)}</code> (must equal the code on the connecting page)</div>
            </div>
            <div style="display: flex; gap: 8px;">${decide('approve', 'Approve', '#10b981')}${decide('deny', 'Deny', '#ef4444')}</div>
          </div>
        `
          })
          .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MCP Harness Admin Dashboard</title>
  <style>
    body {
      background-color: #0f172a;
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      margin: 0;
      padding: 24px;
    }
    .container {
      max-width: 1200px;
      margin: 0 auto;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 32px;
      border-bottom: 1px solid #334155;
      padding-bottom: 16px;
    }
    h1 {
      margin: 0;
      font-size: 24px;
      font-weight: 600;
    }
    .section {
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 12px;
      padding: 24px;
      margin-bottom: 24px;
    }
    h2 {
      margin-top: 0;
      font-size: 18px;
      font-weight: 600;
      color: #f8fafc;
      margin-bottom: 16px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      text-align: left;
    }
    th {
      background: #0f172a;
      padding: 10px;
      font-size: 12px;
      color: #94a3b8;
      font-weight: 600;
      border-bottom: 1px solid #334155;
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>MCP Harness Admin Dashboard</h1>
      <div style="display: flex; gap: 12px; align-items: center;">
        <form method="POST" action="/api/jobs/kill-all" style="margin:0;">
          <input type="hidden" name="_csrf" value="${csrf}">
          <button type="submit" style="background: #ef4444; color: white; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; font-size: 13px;">Kill All Jobs</button>
        </form>
        <form method="POST" action="/logout" style="margin:0;">
          <button type="submit" style="background: #475569; color: white; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; font-size: 13px;">Sign Out</button>
        </form>
      </div>
    </header>

    <div class="section">
      <h2>OAuth Connection Requests</h2>
      <div id="consentsContainer">
        ${consentsHtml}
      </div>
    </div>

    <div class="section">
      <h2>Consequence-Bound Policy Approvals</h2>
      <div id="pendingApprovalsContainer">
        ${pendingHtml}
      </div>
    </div>

    <div class="section">
      <h2>OAuth Token Families</h2>
      <div id="familiesContainer">
        ${familiesHtml}
      </div>
    </div>

    <div class="section">
      <h2>Running Jobs</h2>
      <div id="jobsContainer">
        ${jobsHtml}
      </div>
    </div>

    <div class="section">
      <h2>Recent Tool Calls</h2>
      <div style="overflow-x: auto;">
        <table>
          <thead>
            <tr>
              <th>Call ID</th>
              <th>Tool</th>
              <th>Tier</th>
              <th>Outcome</th>
              <th>Time</th>
            </tr>
          </thead>
          <tbody id="callsTableBody">
            ${callsRows}
          </tbody>
        </table>
      </div>
    </div>

    <div class="section">
      <h2>Audit Trail</h2>
      <div style="overflow-x: auto;">
        <table>
          <thead>
            <tr>
              <th>Event ID</th>
              <th>Type</th>
              <th>Details</th>
              <th>Time</th>
            </tr>
          </thead>
          <tbody id="auditTableBody">
            ${auditRows}
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    const csrfToken = "${csrf}";

    const evtSource = new EventSource('/api/events');
    evtSource.onmessage = function(event) {
      fetchState();
    };
    evtSource.onerror = function() {};

    const rendered = { approvals: ${options.pendingApprovals.length}, consents: ${JSON.stringify(
      options.pendingConsents.map((c) => c.txId),
    )} };
    async function fetchState() {
      try {
        const res = await fetch('/api/state');
        if (!res.ok) return;
        const data = await res.json();
        const consents = (data.pendingConsents || []).map(function (c) { return c.txId; });
        if (data.pendingApprovals.length !== rendered.approvals ||
            consents.join() !== rendered.consents.join()) {
          window.location.reload();
        }
      } catch (err) {
        console.error('Failed to fetch state', err);
      }
    }
    setInterval(fetchState, 2000);

  </script>
</body>
</html>`
}
