/**
 * Shared clipboard read/write helpers with a 64 KiB cap and stdin-piped PowerShell on Windows
 * (avoids the 32,767-char CreateProcess command-line limit from base64-in-argv).
 */

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { HarnessError } from '../errors.ts'
import { IS_WIN } from '../platform.ts'
import { posixClipboardRead, posixClipboardWrite } from './host-posix.ts'

const execFileAsync = promisify(execFile)

export const MAX_CLIPBOARD_BYTES = 65_536

const WIN_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

/** Reads the system clipboard as UTF-8 text, capped at 64 KiB. */
export async function readClipboard(): Promise<string> {
  if (!IS_WIN) {
    return (await posixClipboardRead()).slice(0, MAX_CLIPBOARD_BYTES)
  }
  const { stdout } = await execFileAsync(
    WIN_POWERSHELL,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $c = Get-Clipboard -Raw -ErrorAction SilentlyContinue; if ($null -ne $c) { [Console]::Out.Write($c) }',
    ],
    { windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024 },
  )
  return stdout.slice(0, MAX_CLIPBOARD_BYTES)
}

/** Writes UTF-8 text to the system clipboard (enforcing the 64 KiB cap). */
export async function writeClipboard(text: string): Promise<void> {
  if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
    throw new HarnessError('Clipboard text exceeds 64 KiB cap', 'INVALID_ARGS', {
      hint: 'Truncate clipboard text to <= 65536 UTF-8 bytes.',
    })
  }
  if (!IS_WIN) {
    await posixClipboardWrite(text)
    return
  }
  if (text === '') {
    await execFileAsync(
      WIN_POWERSHELL,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Windows.Forms; for ($i=0; $i -lt 5; $i++) { try { [System.Windows.Forms.Clipboard]::Clear(); break } catch { if ($i -eq 4) { throw }; Start-Sleep -Milliseconds 100 } }',
      ],
      { windowsHide: true, timeout: 5000 },
    )
    return
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      WIN_POWERSHELL,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $t = [Console]::In.ReadToEnd(); for ($i=0; $i -lt 5; $i++) { try { Set-Clipboard -Value $t; break } catch { if ($i -eq 4) { throw }; Start-Sleep -Milliseconds 100 } }',
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {}
      reject(new HarnessError('Clipboard write timed out', 'INTERNAL'))
    }, 5000)

    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new HarnessError(`Clipboard write failed: ${err.message}`, 'INTERNAL', { cause: err }))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolve()
      } else {
        reject(
          new HarnessError(
            `Clipboard write failed (exit ${code}): ${stderr.trim().slice(0, 300)}`,
            'INTERNAL',
          ),
        )
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(Buffer.from(text, 'utf8'))
  })
}
