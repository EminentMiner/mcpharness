/**
 * Windows WinRT Toast Notification helper.
 */

import { spawn } from 'node:child_process'

export interface ApprovalToastOptions {
  readonly summary: string
  readonly toolName: string
  readonly tier: string
  readonly adminUrl: string
}

/** Escapes XML text and drops control chars (XML 1.0 forbids them, and they can break layout). */
function escapeXml(str: string): string {
  return str
    .replace(/\p{Cc}/gu, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Static script: contains no caller text. The toast XML arrives in MCPH_TOAST_XML.
 * String.raw keeps the backslashes in the AppId literal.
 */
const APPROVAL_TOAST_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $AppId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  $ToastXml = New-Object -TypeName Windows.Data.Xml.Dom.XmlDocument
  $ToastXml.LoadXml($env:MCPH_TOAST_XML)
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AppId).Show($ToastXml)
} catch {
}
`

/** Pure: builds the powershell invocation for an approval toast. All dynamic text is XML-escaped into env. */
export function buildApprovalToastInvocation(options: ApprovalToastOptions): {
  readonly file: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
} {
  const xml =
    '<toast><visual><binding template="ToastGeneric">' +
    `<text>Policy Approval Required [${escapeXml(options.tier)}]</text>` +
    `<text>Tool: ${escapeXml(options.toolName)}</text>` +
    `<text>${escapeXml(options.summary)}</text>` +
    `<text>Admin: ${escapeXml(options.adminUrl)}</text>` +
    '</binding></visual></toast>'
  return {
    file: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(APPROVAL_TOAST_PS_SCRIPT, 'utf16le').toString('base64'),
    ],
    env: { MCPH_TOAST_XML: xml },
  }
}

/**
 * Send a non-blocking Windows WinRT toast notification for a pending policy approval.
 */
export function sendApprovalToast(options: ApprovalToastOptions): void {
  if (process.env.MCPH_DISABLE_TOAST === '1') {
    return
  }

  const inv = buildApprovalToastInvocation(options)
  try {
    const child = spawn(inv.file, [...inv.args], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...inv.env },
    })
    child.on('error', () => {})
    child.unref()
  } catch {}
}

export interface ConsentDialogInfo {
  readonly clientName: string
  readonly clientId: string
  readonly redirectHost: string
  /** Full redirect URI; shown instead of the bare host when present. */
  readonly redirectUri?: string
  /** True for DCR/CIMD clients that anyone could have registered under any name. */
  readonly selfRegistered?: boolean
  readonly scope: string
  readonly matchCode: string
}

export type ConsentDialogResult = 'approve' | 'deny' | 'timeout' | 'unavailable'

/** Reads the dialog text from env vars so untrusted strings never touch the script source. */
const CONSENT_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class McphConsentDialog
{
    private const uint YesNo = 0x00000004;
    private const uint InformationIcon = 0x00000040;
    private const uint DefaultSecondButton = 0x00000100;
    private const uint SetForeground = 0x00010000;
    private const uint TopMost = 0x00040000;
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int MessageBoxW(IntPtr owner, string text, string caption, uint style);
    public static int Show(string text, string caption)
    {
        return MessageBoxW(IntPtr.Zero, text, caption,
            YesNo | InformationIcon | DefaultSecondButton | SetForeground | TopMost);
    }
}
'@
  $r = [McphConsentDialog]::Show($env:MCPH_CONSENT_TEXT, $env:MCPH_CONSENT_TITLE)
  if ($r -eq 6) { [Console]::Out.Write('approve') }
  elseif ($r -eq 7) { [Console]::Out.Write('deny') }
  else { exit 2 }
} catch {
  exit 2
}
`

/**
 * Strip format chars (BiDi overrides, zero-width) and control/line-separator chars, then cap length,
 * so a hostile client name cannot spoof the dialog layout.
 */
export function dialogSafe(value: string, max: number): string {
  const clean = value
    .replace(/\p{Cf}/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim()
  return clean.length > max ? `${clean.slice(0, max)}...` : clean
}

/** Pure: the MessageBox body text for a consent request. */
export function buildConsentDialogText(info: ConsentDialogInfo): string {
  return [
    `A remote client wants access to this PC through mcph.`,
    ``,
    `Client: ${dialogSafe(info.clientName, 80)}`,
    `Client ID: ${dialogSafe(info.clientId, 80)}`,
    ...(info.selfRegistered === undefined
      ? []
      : [
          info.selfRegistered
            ? 'Registration: SELF-REGISTERED client (name is not verified)'
            : 'Registration: configured client',
        ]),
    `Redirects to: ${dialogSafe(info.redirectUri ?? info.redirectHost, 300)}`,
    `Scope: ${dialogSafe(info.scope, 80)}`,
    `Match code: ${dialogSafe(info.matchCode, 16)}`,
    ``,
    `Approve only if the match code is shown on the page you just opened. Approve this connection?`,
  ].join('\n')
}

/**
 * Show a blocking native Approve/Deny MessageBox on the owner's desktop. "No" is the default
 * button so a stray Enter never approves. Resolves 'timeout' when timeoutMs elapses or the
 * optional signal aborts (the dialog process is killed in both cases).
 */
export function showConsentDialog(
  info: ConsentDialogInfo,
  opts: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<ConsentDialogResult> {
  if (process.env.MCPH_DISABLE_TOAST === '1' || process.platform !== 'win32') {
    return Promise.resolve('unavailable')
  }

  const text = buildConsentDialogText(info)

  return new Promise<ConsentDialogResult>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (result: ConsentDialogResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      try {
        child?.kill()
      } catch {}
      resolve(result)
    }
    const onAbort = () => finish('timeout')

    let child: ReturnType<typeof spawn> | undefined
    try {
      child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(CONSENT_PS_SCRIPT, 'utf16le').toString('base64'),
        ],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
          env: {
            ...process.env,
            MCPH_CONSENT_TITLE: 'mcph - approve connection',
            MCPH_CONSENT_TEXT: text,
          },
        },
      )
    } catch {
      resolve('unavailable')
      return
    }

    let out = ''
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8')
    })
    child.on('error', () => finish('unavailable'))
    child.on('close', () => {
      const answer = out.trim()
      finish(answer === 'approve' ? 'approve' : answer === 'deny' ? 'deny' : 'unavailable')
    })

    if (opts.signal?.aborted) return finish('timeout')
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => finish('timeout'), Math.max(1, opts.timeoutMs))
  })
}
