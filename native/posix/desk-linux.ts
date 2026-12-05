/**
 * Linux desktop backend (X11 + Wayland best-effort) for native/posix/desk.ts.
 * Uses fixed system binaries (xrandr/wlr-randr, wmctrl/xprop, maim/import/scrot/grim,
 * magick/convert/ffmpeg, xdotool/wtype/ydotool) with argv-only invocation (never shell).
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export class DeskLinuxError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface LinuxMonitor {
  readonly index: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly scale: number
  readonly dpi: number
  readonly primary: boolean
}

export interface LinuxWindow {
  readonly id: number
  readonly pid: number
  readonly owner: string
  readonly title: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly foreground: boolean
  readonly onscreen: boolean
}

interface LinuxShot {
  readonly originX: number
  readonly originY: number
  readonly w: number
  readonly h: number
  readonly pid: number
  readonly windowName: string
  readonly marks: Map<string, { readonly cx: number; readonly cy: number }>
}

const linuxShots = new Map<string, LinuxShot>()

const LINUX_SENSITIVE_MODALS = new Set([
  'polkit-gnome-authentication-agent-1',
  'polkit-kde-authentication-agent-1',
  'lxqt-policykit-agent',
  'xfce-polkit',
  'mate-polkit',
  'gcr-prompter',
  'ssh-askpass',
  'ksshaskpass',
  'gnome-screensaver',
  'xscreensaver',
  'i3lock',
  'swaylock',
  'hyprlock',
])

const LINUX_PROTECTED_OWNERS = new Set([
  ...LINUX_SENSITIVE_MODALS,
  'keepassxc',
  '1password',
  'bitwarden',
  'seahorse',
  'kwalletmanager',
  'kwalletmanager5',
  'enpass',
  'proton pass',
])

function findBin(name: string): string | undefined {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin', '/snap/bin']) {
    const p = `${dir}/${name}`
    if (existsSync(p)) return p
  }
  return undefined
}

async function runBin(file: string, args: readonly string[], timeout = 10_000): Promise<string> {
  const { stdout } = await execFileAsync(file, [...args], {
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
}

/** Pure: owner prompts, polkit agents, password managers, and mcph's admin page are protected. */
export function isLinuxProtectedWindow(owner: string, title: string): boolean {
  const o = owner.toLowerCase()
  const adminPort = process.env.MCPH_ADMIN_PORT || '7802'
  return (
    LINUX_PROTECTED_OWNERS.has(o) ||
    /polkit|askpass|screensaver|lockscreen/i.test(o) ||
    /mcph.*admin/i.test(title) ||
    /mcp harness admin/i.test(title) ||
    /mcph - approve connection/i.test(title) ||
    title.includes(`127.0.0.1:${adminPort}`) ||
    title.includes(`localhost:${adminPort}`)
  )
}

/** Pure: true for polkit/lockscreen/consent modals that must block full-screen capture entirely. */
export function isLinuxSensitiveModal(owner: string, title: string): boolean {
  const o = owner.toLowerCase()
  return (
    LINUX_SENSITIVE_MODALS.has(o) ||
    /polkit|askpass/i.test(o) ||
    /mcph - approve connection/i.test(title)
  )
}

/** Pure: parses `xrandr --query` connected outputs into monitor descriptors. */
export function parseXrandrMonitors(text: string): LinuxMonitor[] {
  const monitors: LinuxMonitor[] = []
  for (const line of text.split('\n')) {
    if (!/\bconnected\b/.test(line)) continue
    const geom = /(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/.exec(line)
    if (!geom?.[1] || !geom[2] || !geom[3] || !geom[4]) continue
    const width = Number(geom[1])
    const height = Number(geom[2])
    const x = Number(geom[3])
    const y = Number(geom[4])
    const primary = /\bprimary\b/.test(line)
    const mm = /(\d+)mm\s+x\s+(\d+)mm/.exec(line)
    const mmW = mm?.[1] ? Number(mm[1]) : 0
    const dpi = mmW > 20 ? Math.max(72, Math.min(384, Math.round((width * 25.4) / mmW))) : 96
    const scale = Math.max(1, Math.round((dpi / 96) * 4) / 4)
    monitors.push({ index: monitors.length, x, y, width, height, scale, dpi, primary })
  }
  if (monitors.length > 0 && !monitors.some((m) => m.primary)) {
    const first = monitors[0] as LinuxMonitor
    monitors[0] = { ...first, primary: true }
  }
  return monitors
}

/** Pure: parses `wlr-randr` output for Wayland wlroots compositors. */
export function parseWlrRandrMonitors(text: string): LinuxMonitor[] {
  const monitors: LinuxMonitor[] = []
  const blocks = text.split(/\n(?=[^\s])/)
  for (const block of blocks) {
    if (!/Enabled:\s*yes/i.test(block)) continue
    const mode = /(\d+)x(\d+)\s+px[^\n]*\bcurrent\b/i.exec(block)
    if (!mode?.[1] || !mode[2]) continue
    const pos = /Position:\s*(-?\d+),(-?\d+)/i.exec(block)
    const sc = /Scale:\s*([\d.]+)/i.exec(block)
    const transform = /Transform:\s*(\S+)/i.exec(block)?.[1]?.toLowerCase() ?? 'normal'
    const scale = sc?.[1] && Number(sc[1]) > 0 ? Number(sc[1]) : 1
    const physicalWidth = Number(mode[1])
    const physicalHeight = Number(mode[2])
    const rotated =
      transform === '90' ||
      transform === '270' ||
      transform === 'flipped-90' ||
      transform === 'flipped-270'
    const width = Math.max(1, Math.round((rotated ? physicalHeight : physicalWidth) / scale))
    const height = Math.max(1, Math.round((rotated ? physicalWidth : physicalHeight) / scale))
    const x = pos?.[1] ? Number(pos[1]) : 0
    const y = pos?.[2] ? Number(pos[2]) : 0
    monitors.push({
      index: monitors.length,
      x,
      y,
      width,
      height,
      scale,
      dpi: Math.round(96 * scale),
      primary: monitors.length === 0,
    })
  }
  return monitors
}

/** Pure: parses `wmctrl -lpGx` output and optional active window ID into window descriptors. */
export function parseWmctrlWindows(text: string, activeWidNum?: number): LinuxWindow[] {
  const windows: LinuxWindow[] = []
  for (const line of text.split('\n')) {
    const m =
      /^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+\S+\s*(.*)$/.exec(
        line.trim(),
      )
    if (!m?.[1]) continue
    const id = Number.parseInt(m[1], 16)
    const pid = Number(m[3] ?? '0')
    const x = Number(m[4] ?? '0')
    const y = Number(m[5] ?? '0')
    const width = Number(m[6] ?? '0')
    const height = Number(m[7] ?? '0')
    const wmClass = m[8] ?? ''
    const title = (m[9] ?? '').trim()
    const owner = wmClass.split('.')[0] || wmClass || 'unknown'
    if (width <= 1 || height <= 1) continue
    windows.push({
      id,
      pid,
      owner,
      title,
      x,
      y,
      width,
      height,
      foreground: activeWidNum !== undefined && id === activeWidNum,
      onscreen: true,
    })
  }
  return windows
}

/** Pure: reads PNG (IHDR) or JPEG (SOF0/SOF2) image dimensions directly from bytes. */
export function pngOrJpegDimensions(buf: Buffer): { readonly w: number; readonly h: number } {
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break
      const marker = buf[i + 1] ?? 0
      if (marker === 0xd9 || marker === 0xda) break
      const len = buf.readUInt16BE(i + 2)
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }
      }
      if (len < 2) break
      i += 2 + len
    }
  }
  return { w: 0, h: 0 }
}

function assertDisplaySession(): { readonly wayland: boolean; readonly x11: boolean } {
  const wayland = Boolean(process.env.WAYLAND_DISPLAY)
  const x11 = Boolean(process.env.DISPLAY)
  if (!wayland && !x11) {
    throw new DeskLinuxError(
      'DESK_UNAVAILABLE',
      'No graphical display found on Linux (neither DISPLAY nor WAYLAND_DISPLAY is set).',
    )
  }
  return { wayland, x11 }
}

async function listMonitors(): Promise<LinuxMonitor[]> {
  const { wayland, x11 } = assertDisplaySession()
  if (wayland) {
    const wlr = findBin('wlr-randr')
    if (wlr) {
      try {
        const parsed = parseWlrRandrMonitors(await runBin(wlr, []))
        if (parsed.length > 0) return parsed
      } catch {}
    }
  }
  if (x11) {
    const xrandr = findBin('xrandr')
    if (xrandr) {
      const parsed = parseXrandrMonitors(await runBin(xrandr, ['--query']))
      if (parsed.length > 0) return parsed
    }
  }
  throw new DeskLinuxError(
    'DESK_UNAVAILABLE',
    'Could not query Linux monitors (install xrandr for X11 or wlr-randr for Wayland).',
  )
}

async function activeX11WindowId(): Promise<number | undefined> {
  const xprop = findBin('xprop')
  if (!xprop) return undefined
  try {
    const out = await runBin(xprop, ['-root', '_NET_ACTIVE_WINDOW'], 3000)
    const m = /window id #\s*(0x[0-9a-fA-F]+)/i.exec(out)
    return m?.[1] ? Number.parseInt(m[1], 16) : undefined
  } catch {
    return undefined
  }
}

export type LinuxWindowVisibility = 'full' | 'unavailable'

export function linuxWindowVisibility(
  wayland: boolean,
  x11: boolean,
  wmctrlAvailable: boolean,
): LinuxWindowVisibility {
  return !wayland && x11 && wmctrlAvailable ? 'full' : 'unavailable'
}

/** Fails closed when X11 window enumeration is unavailable so protected windows cannot be bypassed. */
export function assertLinuxWindowVisibility(
  visibility: LinuxWindowVisibility,
  context: string,
): void {
  if (visibility !== 'full') {
    throw new DeskLinuxError(
      'DESK_UNAVAILABLE',
      `${context} refused: native Linux window visibility is unavailable. Protected windows cannot be verified, so capture is blocked. Capture is not supported on Wayland; on X11 install wmctrl.`,
    )
  }
}

async function listWindows(): Promise<{
  readonly windows: LinuxWindow[]
  readonly visibility: LinuxWindowVisibility
}> {
  const { wayland, x11 } = assertDisplaySession()
  const wmctrl = !wayland && x11 ? findBin('wmctrl') : undefined
  const visibility = linuxWindowVisibility(wayland, x11, Boolean(wmctrl))
  if (visibility === 'full' && wmctrl) {
    try {
      const [out, activeId] = await Promise.all([
        runBin(wmctrl, ['-lpGx'], 5000),
        activeX11WindowId(),
      ])
      return { windows: parseWmctrlWindows(out, activeId), visibility: 'full' }
    } catch {}
  }
  return { windows: [], visibility: 'unavailable' }
}

function unionMonitors(monitors: readonly LinuxMonitor[]): {
  x: number
  y: number
  width: number
  height: number
} {
  if (monitors.length === 0) return { x: 0, y: 0, width: 0, height: 0 }
  const x1 = Math.min(...monitors.map((m) => m.x))
  const y1 = Math.min(...monitors.map((m) => m.y))
  const x2 = Math.max(...monitors.map((m) => m.x + m.width))
  const y2 = Math.max(...monitors.map((m) => m.y + m.height))
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }
}

function overlapRect(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } | undefined {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  if (x2 <= x1 || y2 <= y1) return undefined
  return { x: x1 - b.x, y: y1 - b.y, width: x2 - x1, height: y2 - y1 }
}

function inspectLinuxOverlays(
  windows: readonly LinuxWindow[],
  bounds: { x: number; y: number; width: number; height: number },
): {
  readonly blocked: boolean
  readonly redactRects: readonly { x: number; y: number; width: number; height: number }[]
} {
  const redactRects: { x: number; y: number; width: number; height: number }[] = []
  for (const w of windows) {
    if (!w.onscreen || w.width <= 1 || w.height <= 1) continue
    if (!isLinuxProtectedWindow(w.owner, w.title)) continue
    const hit = overlapRect(w, bounds)
    if (!hit) continue
    if (w.foreground || isLinuxSensitiveModal(w.owner, w.title)) {
      return { blocked: true, redactRects: [] }
    }
    redactRects.push(hit)
  }
  return { blocked: false, redactRects }
}

async function captureRawPng(
  outPng: string,
  bounds: { x: number; y: number; width: number; height: number },
  target?: LinuxWindow,
): Promise<void> {
  const { wayland, x11 } = assertDisplaySession()
  if (wayland) {
    const grim = findBin('grim')
    if (grim) {
      const geom = `${Math.round(bounds.x)},${Math.round(bounds.y)} ${Math.round(bounds.width)}x${Math.round(bounds.height)}`
      await runBin(grim, ['-g', geom, outPng], 10_000)
      return
    }
  }
  if (x11) {
    const maim = findBin('maim')
    if (maim) {
      const args = target
        ? ['-u', '-i', String(target.id), outPng]
        : [
            '-u',
            '-g',
            `${Math.round(bounds.width)}x${Math.round(bounds.height)}+${Math.round(bounds.x)}+${Math.round(bounds.y)}`,
            outPng,
          ]
      await runBin(maim, args, 10_000)
      return
    }
    const importBin = findBin('import')
    if (importBin) {
      const args = target
        ? ['-silent', '-window', String(target.id), outPng]
        : [
            '-silent',
            '-window',
            'root',
            '-crop',
            `${Math.round(bounds.width)}x${Math.round(bounds.height)}+${Math.round(bounds.x)}+${Math.round(bounds.y)}`,
            '+repage',
            outPng,
          ]
      await runBin(importBin, args, 10_000)
      return
    }
    const scrot = findBin('scrot')
    if (scrot) {
      await runBin(
        scrot,
        [
          '-o',
          '-a',
          `${Math.round(bounds.x)},${Math.round(bounds.y)},${Math.round(bounds.width)},${Math.round(bounds.height)}`,
          outPng,
        ],
        10_000,
      )
      return
    }
  }
  throw new DeskLinuxError(
    'DESK_UNAVAILABLE',
    'No Linux screenshot tool found. Install maim, imagemagick (import), or scrot for X11, or grim for Wayland.',
  )
}

async function processCapturedImage(
  rawPng: string,
  outFile: string,
  format: 'png' | 'jpeg',
  rawW: number,
  rawH: number,
  boundsW: number,
  boundsH: number,
  maxDim: number,
  redactRects: readonly { x: number; y: number; width: number; height: number }[],
): Promise<{ readonly file: string; readonly format: 'png' | 'jpeg' }> {
  const needsResize = Math.max(rawW, rawH) > maxDim
  const needsRedact = redactRects.length > 0
  const needsConvert = format === 'jpeg'
  if (!needsResize && !needsRedact && !needsConvert) {
    return { file: rawPng, format: 'png' }
  }

  const scale = needsResize ? maxDim / Math.max(rawW, rawH) : 1
  const targetW = Math.max(1, Math.round(rawW * scale))
  const targetH = Math.max(1, Math.round(rawH * scale))
  const sx = boundsW > 0 ? targetW / boundsW : 1
  const sy = boundsH > 0 ? targetH / boundsH : 1
  const scaledRects = redactRects.map((r) => ({
    x: Math.max(0, Math.floor(r.x * sx)),
    y: Math.max(0, Math.floor(r.y * sy)),
    w: Math.max(1, Math.ceil(r.width * sx)),
    h: Math.max(1, Math.ceil(r.height * sy)),
  }))

  const magick = findBin('magick') ?? findBin('convert')
  if (magick) {
    const args: string[] = [rawPng]
    if (needsResize) args.push('-resize', `${maxDim}x${maxDim}>`)
    if (needsRedact) {
      args.push('-fill', 'black')
      for (const r of scaledRects) {
        args.push('-draw', `rectangle ${r.x},${r.y} ${r.x + r.w},${r.y + r.h}`)
      }
    }
    if (format === 'jpeg') args.push('-quality', '85')
    args.push(outFile)
    await runBin(magick, args, 15_000)
    return { file: outFile, format }
  }

  const ffmpeg = findBin('ffmpeg')
  if (ffmpeg) {
    const filters: string[] = []
    if (needsResize) filters.push(`scale=${targetW}:${targetH}`)
    for (const r of scaledRects) {
      filters.push(`drawbox=x=${r.x}:y=${r.y}:w=${r.w}:h=${r.h}:color=black:t=fill`)
    }
    const args = [
      '-y',
      '-loglevel',
      'error',
      '-i',
      rawPng,
      ...(filters.length > 0 ? ['-vf', filters.join(',')] : []),
      '-frames:v',
      '1',
      ...(format === 'jpeg' ? ['-q:v', '4'] : []),
      outFile,
    ]
    await runBin(ffmpeg, args, 15_000)
    return { file: outFile, format }
  }

  if (needsRedact) {
    throw new DeskLinuxError(
      'DESK_UNAVAILABLE',
      'Refused capture: overlapping protected window requires redaction, but neither ImageMagick (magick/convert) nor ffmpeg is installed.',
    )
  }
  return { file: rawPng, format: 'png' }
}

async function captureLinux(p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const [monitors, winResult] = await Promise.all([listMonitors(), listWindows()])
  const { windows, visibility } = winResult
  assertLinuxWindowVisibility(visibility, 'Linux screen and window capture')
  const mode = String(p.action ?? 'screen')
  const requestedFormat: 'png' | 'jpeg' = p.format === 'png' ? 'png' : 'jpeg'
  const rawMaxDim = typeof p.maxDim === 'number' && Number.isFinite(p.maxDim) ? p.maxDim : 1280
  const maxDim = Math.max(128, Math.min(2560, Math.round(rawMaxDim)))

  let bounds: { x: number; y: number; width: number; height: number }
  let target: LinuxWindow | undefined
  let selectedMonitor = 0
  let redactRects: readonly { x: number; y: number; width: number; height: number }[] = []

  if (mode === 'window') {
    assertLinuxWindowVisibility(visibility, 'Linux window capture')
    const hwndStr = typeof p.hwnd === 'string' ? p.hwnd.trim() : ''
    const parsedHwnd =
      hwndStr !== ''
        ? hwndStr.startsWith('0x')
          ? Number.parseInt(hwndStr, 16)
          : Number(hwndStr)
        : Number.NaN
    const want = Number.isInteger(parsedHwnd) ? parsedHwnd : undefined
    const needle = typeof p.titleContains === 'string' ? p.titleContains.toLowerCase() : ''
    if (want !== undefined) target = windows.find((w) => w.id === want)
    if (!target && needle !== '') {
      target = windows.find((w) => `${w.title} ${w.owner}`.toLowerCase().includes(needle))
    }
    if (!target) throw new DeskLinuxError('WINDOW_NOT_FOUND', 'Target window not found or invalid.')
    if (isLinuxProtectedWindow(target.owner, target.title)) {
      throw new DeskLinuxError(
        'DESK_UNAVAILABLE',
        `Refused capture of protected window: ${target.owner}`,
      )
    }
    bounds = target
  } else {
    const idx = typeof p.monitor === 'number' ? p.monitor : -1
    if (idx !== -1 && (!Number.isInteger(idx) || idx < 0 || idx >= monitors.length)) {
      throw new DeskLinuxError('INVALID_ARGS', `Monitor index out of range: ${idx}`)
    }
    const sel =
      idx >= 0
        ? (monitors[idx] as LinuxMonitor)
        : (monitors.find((m) => m.primary) ?? (monitors[0] as LinuxMonitor))
    selectedMonitor = sel.index
    bounds = sel
    const overlay = inspectLinuxOverlays(windows, bounds)
    if (overlay.blocked) {
      throw new DeskLinuxError(
        'DESK_UNAVAILABLE',
        'Refused capture: sensitive foreground window active.',
      )
    }
    redactRects = overlay.redactRects
  }

  const dir = mkdtempSync(join(tmpdir(), 'mcph-shot-'))
  const rawPng = join(dir, 'raw.png')
  const outFile = join(dir, `shot.${requestedFormat === 'png' ? 'png' : 'jpg'}`)
  try {
    await captureRawPng(rawPng, bounds, target)
    const rawBuf = readFileSync(rawPng)
    const rawDim = pngOrJpegDimensions(rawBuf)
    const rawW = rawDim.w || bounds.width
    const rawH = rawDim.h || bounds.height
    const processed = await processCapturedImage(
      rawPng,
      outFile,
      requestedFormat,
      rawW,
      rawH,
      bounds.width,
      bounds.height,
      maxDim,
      redactRects,
    )
    const data = readFileSync(processed.file)
    if (data.length > 10 * 1024 * 1024) {
      throw new DeskLinuxError('IMAGE_TOO_LARGE', 'Captured image exceeds 10MB limit.')
    }
    const finalDim = pngOrJpegDimensions(data)
    const finalW = finalDim.w || rawW
    const finalH = finalDim.h || rawH
    const shotId = `s_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const b64 = data.toString('base64')
    return {
      shotId,
      originX: bounds.x,
      originY: bounds.y,
      width: finalW,
      height: finalH,
      rawWidth: rawW,
      rawHeight: rawH,
      scale: bounds.width > 0 ? finalW / bounds.width : 1,
      monitor: selectedMonitor,
      windowTitle: target?.title ?? '',
      hwnd: target ? String(target.id) : '',
      format: processed.format,
      mimeType: processed.format === 'png' ? 'image/png' : 'image/jpeg',
      imageBase64: b64,
      redactedCount: redactRects.length,
      uiaTimedOut: false,
      elements: [],
      ...(visibility !== 'full' ? { windowVisibility: visibility } : {}),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function handleLinuxDesk(
  op: string,
  p: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (op === 'monitors') {
    const monitors = await listMonitors()
    return { monitors, virtualBounds: unionMonitors(monitors) }
  }
  if (op === 'windows') {
    const { windows } = await listWindows()
    return {
      windows: windows.map((w) => ({
        hwnd: String(w.id),
        title: w.title,
        processName: w.owner,
        pid: w.pid,
        bounds: { x: w.x, y: w.y, width: w.width, height: w.height },
        foreground: w.foreground,
        protected: isLinuxProtectedWindow(w.owner, w.title),
        minimized: !w.onscreen,
      })),
    }
  }
  if (op === 'capture') return await captureLinux(p)
  if (op === 'input' || op === 'uia_action') {
    throw new DeskLinuxError(
      'DESK_UNAVAILABLE',
      'Desktop input is supported on Windows only; Linux/macOS desktop support is capture-only.',
    )
  }
  throw new DeskLinuxError('INVALID_ARGS', `Unknown operation: ${op}`)
}
