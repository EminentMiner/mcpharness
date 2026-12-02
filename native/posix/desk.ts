/**
 * macOS stand-in for native/desk (desk.exe): same framed protocol on stdin/stdout
 * (4-byte LE length + JSON {id, op, params}; replies {id, ok, result | error:{code,message}}).
 * Screens/windows/input/accessibility go through JavaScript for Automation (osascript), pixels
 * through `screencapture` + `sips` (+ AppKit redaction for overlapping protected windows).
 * Coordinates are global top-left points, like CGEvent.
 * Needs the app running mcph to hold Screen Recording (capture), Accessibility (input, UI
 * elements), and Automation -> System Events in System Settings > Privacy & Security.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

class DeskError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/** JXA program: run(argv) takes one JSON request, returns one JSON reply. No caller text in source. */
const JXA = String.raw`
ObjC.import('AppKit')
ObjC.import('CoreGraphics')
ObjC.import('ApplicationServices')
function fail(code, msg) { throw new Error(code + '|' + msg) }
const INTERACTIVE = { AXButton: 1, AXCheckBox: 1, AXRadioButton: 1, AXTextField: 1, AXTextArea: 1,
  AXSecureTextField: 1, AXPopUpButton: 1, AXMenuButton: 1, AXLink: 1, AXComboBox: 1, AXSlider: 1,
  AXTab: 1, AXMenuItem: 1, AXIncrementor: 1, AXDisclosureTriangle: 1, AXSearchField: 1, AXCell: 1 }
const KEYCODES = { enter: 36, return: 36, tab: 48, space: 49, backspace: 51, delete: 117,
  escape: 53, esc: 53, left: 123, right: 124, down: 125, up: 126, home: 115, end: 119,
  pageup: 116, pgup: 116, pagedown: 121, pgdn: 121, forwarddelete: 117, del: 117, f1: 122, f2: 120,
  f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111 }
const MODS = { cmd: 'command down', command: 'command down', meta: 'command down', win: 'command down',
  super: 'command down', ctrl: 'control down', control: 'control down', alt: 'option down',
  option: 'option down', opt: 'option down', shift: 'shift down' }
function procFor(pid) {
  const se = Application('System Events')
  const ps = se.processes.whose({ unixId: pid })
  if (ps.length === 0) fail('WINDOW_NOT_FOUND', 'Process ' + pid + ' has no UI')
  return ps[0]
}
function typeUnicodeChar(ch) {
  const down = $.CGEventCreateKeyboardEvent(null, 0, true)
  const up = $.CGEventCreateKeyboardEvent(null, 0, false)
  if (!down || !up) return false
  const buf = Ref('S')
  buf[0] = ch.charCodeAt(0)
  $.CGEventKeyboardSetUnicodeString(down, 1, buf)
  $.CGEventKeyboardSetUnicodeString(up, 1, buf)
  $.CGEventPost(0, down)
  $.CGEventPost(0, up)
  delay(0.01)
  return true
}
const ops = {
  state: function (req) {
    const screens = $.NSScreen.screens ? $.NSScreen.screens.js : []
    const mainH = screens.length > 0 ? screens[0].frame.size.height : 0
    const raw = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(req.all ? 0 : 17, 0))) || []
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication
    const frontPid = front ? front.processIdentifier : -1
    const frontOwner = front && front.localizedName ? ObjC.unwrap(front.localizedName) || '' : ''
    const ax = !!$.AXIsProcessTrusted()
    const screen = typeof $.CGPreflightScreenCaptureAccess === 'function' ? !!$.CGPreflightScreenCaptureAccess() : true
    let frontTitle = ''
    if (ax && !screen && frontPid > 0) {
      try {
        const p = procFor(frontPid)
        const ws = p.windows()
        if (ws.length > 0) frontTitle = String(ws[0].name() || '')
      } catch (e) {}
    }
    return {
      trust: { ax: ax, screen: screen },
      frontPid: frontPid,
      frontOwner: frontOwner,
      frontTitle: frontTitle,
      screens: screens.map(function (s, i) {
        const f = s.frame
        return { index: i, x: f.origin.x, y: mainH - f.origin.y - f.size.height,
          width: f.size.width, height: f.size.height, scale: s.backingScaleFactor, primary: i === 0 }
      }),
      windows: raw.filter(function (w) { return (w.kCGWindowLayer || 0) >= 0 }).map(function (w) {
        const b = w.kCGWindowBounds || {}
        return { id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, owner: w.kCGWindowOwnerName || '',
          title: w.kCGWindowName || '', layer: w.kCGWindowLayer || 0,
          x: b.X || 0, y: b.Y || 0, width: b.Width || 0, height: b.Height || 0,
          onscreen: !!w.kCGWindowIsOnscreen }
      }),
    }
  },
  redact: function (req) {
    const img = $.NSImage.alloc.initWithContentsOfFile(req.file)
    if (!img) fail('DESK_UNAVAILABLE', 'Failed to open screenshot for redaction')
    const reps = img.representations.js
    const rep = reps && reps.length > 0 ? reps[0] : null
    const pxW = rep ? rep.pixelsWide : Math.round(img.size.width)
    const pxH = rep ? rep.pixelsHigh : Math.round(img.size.height)
    const canvas = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null, pxW, pxH, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
    )
    const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(canvas)
    $.NSGraphicsContext.saveGraphicsState
    $.NSGraphicsContext.setCurrentContext(ctx)
    img.drawInRectFromRectOperationFraction(
      $.NSMakeRect(0, 0, pxW, pxH), $.NSZeroRect, $.NSCompositingOperationCopy, 1.0
    )
    $.NSColor.blackColor.setFill
    req.rects.forEach(function (r) {
      // AppKit coordinates are bottom-left; flip top-left rect y.
      $.NSRectFill($.NSMakeRect(r.x, pxH - r.y - r.height, r.width, r.height))
    })
    $.NSGraphicsContext.restoreGraphicsState
    const fileType = req.format === 'png' ? $.NSBitmapImageFileTypePNG : $.NSBitmapImageFileTypeJPEG
    const props = req.format === 'png' ? $({}) : $({ NSImageCompressionFactor: 0.85 })
    const out = canvas.representationUsingTypeProperties(fileType, props)
    if (!out || !out.writeToFileAtomically(req.file, true)) {
      fail('DESK_UNAVAILABLE', 'Failed to write redacted screenshot')
    }
    return { redacted: req.rects.length }
  },
  mouse: function (req) {
    req.events.forEach(function (ev) {
      const e = $.CGEventCreateMouseEvent(null, ev.type, { x: ev.x, y: ev.y }, ev.button || 0)
      if (!e) fail('DESK_UNAVAILABLE', 'Failed to create mouse event')
      if (ev.clicks) $.CGEventSetIntegerValueField(e, 1, ev.clicks)
      $.CGEventPost(0, e)
      delay(0.03)
    })
    return {}
  },
  scroll: function (req) {
    let e = null
    try {
      if (typeof $.CGEventCreateScrollWheelEvent2 === 'function') {
        e = $.CGEventCreateScrollWheelEvent2(null, 1, 2, req.dy, req.dx, 0)
      }
    } catch (err) { e = null }
    if (!e) {
      try {
        e = $.CGEventCreateScrollWheelEvent(null, 1, 2, req.dy, req.dx)
      } catch (err) { e = null }
    }
    if (!e) fail('DESK_UNAVAILABLE', 'macOS scroll event creation failed')
    $.CGEventPost(0, e)
    return {}
  },
  type: function (req) {
    const se = Application('System Events')
    const normalized = String(req.text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    normalized.split('\n').forEach(function (part, i) {
      if (i > 0) se.keyCode(36)
      if (!part) return
      if (/^[\x20-\x7e]+$/.test(part)) {
        se.keystroke(part)
        return
      }
      let asciiBuf = ''
      const flushAscii = function () {
        if (asciiBuf) { se.keystroke(asciiBuf); asciiBuf = '' }
      }
      for (let k = 0; k < part.length; k++) {
        const ch = part[k]
        const code = ch.charCodeAt(0)
        if (code >= 0x20 && code <= 0x7e) {
          asciiBuf += ch
        } else {
          flushAscii()
          let typed = false
          try { typed = typeUnicodeChar(ch) } catch (e) { typed = false }
          if (!typed) { try { se.keystroke(ch) } catch (e) {} }
        }
      }
      flushAscii()
    })
    return {}
  },
  hotkey: function (req) {
    const se = Application('System Events')
    const mods = []
    let key = null
    req.keys.forEach(function (k) {
      const n = String(k).toLowerCase()
      if (MODS[n]) { if (mods.indexOf(MODS[n]) < 0) mods.push(MODS[n]) } else key = n
    })
    if (key === null) fail('INVALID_ARGS', 'hotkey needs a non-modifier key')
    const opts = mods.length > 0 ? { using: mods } : undefined
    if (KEYCODES[key] !== undefined) {
      if (opts) se.keyCode(KEYCODES[key], opts)
      else se.keyCode(KEYCODES[key])
    } else if (key.length === 1) {
      if (opts) se.keystroke(key, opts)
      else se.keystroke(key)
    } else fail('INVALID_ARGS', 'Unknown key: ' + key)
    return {}
  },
  snapshot: function (req) {
    const p = procFor(req.pid)
    const wins = p.windows()
    let wi = 0
    let winName = ''
    for (let i = 0; i < wins.length; i++) {
      try {
        const n = String(wins[i].name() || '')
        if (req.title && n === req.title) { wi = i; winName = n; break }
        if (i === 0) winName = n
      } catch (e) {}
    }
    if (!wins[wi]) return { windowIndex: 0, windowName: '', elements: [], timedOut: false }
    const t0 = Date.now()
    const out = []
    let timedOut = false
    let visited = 0
    const queue = [{ el: wins[wi], path: [], depth: 0 }]
    while (queue.length > 0 && visited < 600 && out.length < 150) {
      if (Date.now() - t0 > req.budgetMs) { timedOut = true; break }
      const node = queue.shift()
      visited++
      if (node.depth > 0) {
        let role, pos, size
        try {
          role = node.el.role()
          if (INTERACTIVE[role]) {
            pos = node.el.position()
            size = node.el.size()
            if (size && size[0] >= 2 && size[1] >= 2) {
              let name = ''
              try { name = node.el.name() || '' } catch (e) {}
              if (!name) { try { name = node.el.description() || '' } catch (e) {} }
              if (!name) { try { name = String(node.el.value() || '') } catch (e) {} }
              out.push({
                path: node.path, role: role, name: String(name).slice(0, 100),
                x: pos[0], y: pos[1], width: size[0], height: size[1],
              })
            }
          }
        } catch (e) {}
      }
      if (node.depth >= 10) continue
      let children
      try { children = node.el.uiElements() } catch (e) { continue }
      for (let c = 0; c < children.length && queue.length + visited < 900; c++) {
        queue.push({ el: children[c], path: node.path.concat([c]), depth: node.depth + 1 })
      }
    }
    return { windowIndex: wi, windowName: winName, elements: out, timedOut: timedOut }
  },
  axAction: function (req) {
    const p = procFor(req.pid)
    const wins = p.windows()
    let w = null
    if (req.windowName) {
      for (let i = 0; i < wins.length; i++) {
        try { if (String(wins[i].name() || '') === req.windowName) { w = wins[i]; break } } catch (e) {}
      }
    }
    if (!w) w = wins[req.windowIndex] || null
    let el = w
    const path = Array.isArray(req.path) ? req.path : []
    for (let i = 0; el && i < path.length; i++) {
      try {
        const kids = el.uiElements()
        el = kids[path[i]] || null
      } catch (e) { el = null }
    }
    let role = null
    try { role = el ? el.role() : null } catch (e) {}
    if (role !== req.role) fail('REF_STALE', 'Element is no longer available.')
    if (req.name) {
      let curName = ''
      try { curName = String(el.name() || el.description() || el.value() || '') } catch (e) {}
      if (curName && curName.slice(0, 100) !== req.name) {
        fail('REF_STALE', 'Element identity changed since snapshot.')
      }
    }
    if (req.action === 'set_value') {
      try { el.value = req.value } catch (e) { fail('INVALID_ARGS', 'Element does not support set_value.') }
    } else {
      let done = false
      const tryActs = ['AXPress', 'AXConfirm', 'AXShowMenu']
      for (let i = 0; i < tryActs.length && !done; i++) {
        try { el.actions[tryActs[i]].perform(); done = true } catch (e) {}
      }
      if (!done) fail('INVALID_ARGS', 'Element does not support ' + req.action + '.')
    }
    let state
    try { state = String(el.value()) } catch (e) {}
    return { state: state }
  },
}
function run(argv) {
  const req = JSON.parse(argv[0])
  try {
    if (!ops[req.op]) fail('INVALID_ARGS', 'Unknown op ' + req.op)
    return JSON.stringify({ ok: true, result: ops[req.op](req) })
  } catch (e) {
    const m = String((e && e.message) || e)
    const i = m.indexOf('|')
    const code = i > 0 && /^[A-Z_]+$/.test(m.slice(0, i)) ? m.slice(0, i) : 'INTERNAL'
    return JSON.stringify({ ok: false, error: { code: code, message: code === 'INTERNAL' ? m : m.slice(i + 1) } })
  }
}
`

const AX_HINT =
  'macOS Accessibility permission is missing: allow the app that runs mcph (Terminal, iTerm, node) in System Settings > Privacy & Security > Accessibility, then retry.'
const SCREEN_HINT =
  'macOS Screen Recording permission is missing: allow the app that runs mcph in System Settings > Privacy & Security > Screen Recording, restart mcph, then retry.'
const AUTOMATION_HINT =
  'macOS Automation permission is missing: allow the app that runs mcph to control System Events in System Settings > Privacy & Security > Automation, then retry.'

async function jxa<T>(req: Record<string, unknown>, timeout = 9000): Promise<T> {
  let stdout: string
  try {
    ;({ stdout } = await execFileAsync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', JXA, JSON.stringify(req)],
      { timeout, maxBuffer: 16 * 1024 * 1024 },
    ))
  } catch (err) {
    const msg = (err as Error).message ?? String(err)
    if (/-1743|not authorized to send apple events/i.test(msg)) {
      throw new DeskError('DESK_UNAVAILABLE', AUTOMATION_HINT)
    }
    throw new DeskError('DESK_UNAVAILABLE', `osascript failed: ${msg}`)
  }
  let reply: { ok: boolean; result?: T; error?: { code: string; message: string } }
  try {
    reply = JSON.parse(stdout) as {
      ok: boolean
      result?: T
      error?: { code: string; message: string }
    }
  } catch {
    throw new DeskError(
      'DESK_UNAVAILABLE',
      `osascript returned malformed output: ${stdout.slice(0, 200)}`,
    )
  }
  if (!reply.ok) {
    const e = reply.error ?? { code: 'INTERNAL', message: 'unknown' }
    if (/-1743|not authorized to send apple events/i.test(e.message)) {
      throw new DeskError('DESK_UNAVAILABLE', AUTOMATION_HINT)
    }
    // -1719 / -25211: the app running mcph is not allowed to use Accessibility.
    if (/-1719|-25211|assistive access/i.test(e.message)) {
      throw new DeskError('DESK_UNAVAILABLE', AX_HINT)
    }
    throw new DeskError(e.code, e.message)
  }
  return reply.result as T
}

interface Win {
  id: number
  pid: number
  owner: string
  title: string
  layer: number
  x: number
  y: number
  width: number
  height: number
  onscreen: boolean
}
interface Screen {
  index: number
  x: number
  y: number
  width: number
  height: number
  scale: number
  primary: boolean
}
interface State {
  trust: { ax: boolean; screen: boolean }
  frontPid: number
  frontOwner: string
  frontTitle: string
  screens: Screen[]
  windows: Win[]
}

const SENSITIVE_MODAL_OWNERS = new Set(['securityagent', 'loginwindow', 'osascript', 'coreautha'])

const PROTECTED_OWNERS = new Set([
  ...SENSITIVE_MODAL_OWNERS,
  'keychain access',
  'passwords',
  '1password',
  '1password 7',
  'keepassxc',
  'bitwarden',
])

/** Owner prompts, password managers and mcph's own admin page are never captured or driven. */
export function isProtectedWindow(owner: string, title: string): boolean {
  return (
    PROTECTED_OWNERS.has(owner.toLowerCase()) ||
    /mcph.*admin/i.test(title) ||
    /mcp harness admin/i.test(title) ||
    /mcph - approve connection/i.test(title) ||
    /(?:127\.0\.0\.1|localhost):7802/.test(title)
  )
}

function isSensitiveModal(w: Pick<Win, 'owner' | 'title'>): boolean {
  return (
    SENSITIVE_MODAL_OWNERS.has(w.owner.toLowerCase()) || /mcph - approve connection/i.test(w.title)
  )
}

function frontWindow(st: State): Win | undefined {
  return st.windows.find(
    (w) => w.layer === 0 && w.pid === st.frontPid && w.onscreen && w.width > 1 && w.height > 1,
  )
}

function overlaps(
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

/** Pure helper exported for tests: classifies overlapping protected windows into block vs redact rects. */
export function inspectProtectedOverlays(
  windows: readonly Pick<
    Win,
    'owner' | 'title' | 'layer' | 'x' | 'y' | 'width' | 'height' | 'onscreen'
  >[],
  bounds: { x: number; y: number; width: number; height: number },
  frontOwner = '',
  frontTitle = '',
): {
  readonly blocked: boolean
  readonly redactRects: readonly { x: number; y: number; width: number; height: number }[]
} {
  if (isSensitiveModal({ owner: frontOwner, title: frontTitle })) {
    return { blocked: true, redactRects: [] }
  }
  const redactRects: { x: number; y: number; width: number; height: number }[] = []
  for (const w of windows) {
    if (!w.onscreen || w.width <= 1 || w.height <= 1) continue
    if (!isProtectedWindow(w.owner, w.title)) continue
    const hit = overlaps(w, bounds)
    if (!hit) continue
    if (isSensitiveModal(w)) {
      return { blocked: true, redactRects: [] }
    }
    redactRects.push(hit)
  }
  return { blocked: false, redactRects }
}

interface Mark {
  cx: number
  cy: number
  role: string
  name: string
  path: number[]
}
interface Shot {
  originX: number
  originY: number
  w: number
  h: number
  pid: number
  windowIndex: number
  windowName: string
  marks: Map<string, Mark>
}
const shots = new Map<string, Shot>()

function union(screens: readonly Screen[]): {
  x: number
  y: number
  width: number
  height: number
} {
  if (screens.length === 0) {
    throw new DeskError('DESK_UNAVAILABLE', 'No active display surface available.')
  }
  const x = Math.min(...screens.map((s) => s.x))
  const y = Math.min(...screens.map((s) => s.y))
  const r = Math.max(...screens.map((s) => s.x + s.width))
  const b = Math.max(...screens.map((s) => s.y + s.height))
  return { x, y, width: r - x, height: b - y }
}

function patternsForRole(role: string): string[] {
  if (
    role === 'AXTextField' ||
    role === 'AXTextArea' ||
    role === 'AXSearchField' ||
    role === 'AXComboBox' ||
    role === 'AXSecureTextField'
  ) {
    return ['value']
  }
  if (role === 'AXCheckBox' || role === 'AXRadioButton' || role === 'AXDisclosureTriangle') {
    return ['toggle']
  }
  return ['invoke']
}

async function imageSize(file: string): Promise<{ w: number; h: number }> {
  const { stdout } = await execFileAsync('/usr/bin/sips', [
    '-g',
    'pixelWidth',
    '-g',
    'pixelHeight',
    file,
  ])
  return {
    w: Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1] ?? 0),
    h: Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1] ?? 0),
  }
}

async function capture(p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const st = await jxa<State>({ op: 'state' })
  if (!st.trust.screen) throw new DeskError('DESK_UNAVAILABLE', SCREEN_HINT)
  if (st.screens.length === 0) {
    throw new DeskError('DESK_UNAVAILABLE', 'No active display surface available.')
  }
  const mode = String(p.action ?? 'screen')
  const format = p.format === 'png' ? 'png' : 'jpeg'
  const rawMaxDim = typeof p.maxDim === 'number' && Number.isFinite(p.maxDim) ? p.maxDim : 1280
  const maxDim = Math.max(128, Math.min(2560, Math.round(rawMaxDim)))
  let bounds: { x: number; y: number; width: number; height: number }
  let target: Win | undefined
  let selectedMonitor = 0
  let redactRects: readonly { x: number; y: number; width: number; height: number }[] = []

  if (mode === 'window') {
    const hwndStr = typeof p.hwnd === 'string' ? p.hwnd.trim() : ''
    const parsedHwnd = hwndStr !== '' ? Number(hwndStr) : Number.NaN
    const want = Number.isInteger(parsedHwnd) ? parsedHwnd : undefined
    const needle = typeof p.titleContains === 'string' ? p.titleContains.toLowerCase() : ''
    const layer0 = st.windows.filter((w) => w.layer === 0 && w.width > 1 && w.height > 1)
    if (want !== undefined) {
      target = layer0.find((w) => w.id === want)
    }
    if (!target && needle !== '') {
      target = layer0.find((w) => `${w.title} ${w.owner}`.toLowerCase().includes(needle))
    }
    if (!target) throw new DeskError('WINDOW_NOT_FOUND', 'Target window not found or invalid.')
    if (!target.onscreen) throw new DeskError('WINDOW_NOT_FOUND', 'Target window is minimized.')
    if (isProtectedWindow(target.owner, target.title)) {
      throw new DeskError(
        'DESK_UNAVAILABLE',
        `Refused capture of protected window: ${target.owner}`,
      )
    }
    if (target.width <= 0 || target.height <= 0) {
      throw new DeskError('WINDOW_NOT_FOUND', 'Target window has zero size.')
    }
    bounds = target
  } else {
    const idx = typeof p.monitor === 'number' ? p.monitor : -1
    if (idx !== -1 && (!Number.isInteger(idx) || idx < 0 || idx >= st.screens.length)) {
      throw new DeskError('INVALID_ARGS', `Monitor index out of range: ${idx}`)
    }
    const sel =
      idx >= 0
        ? (st.screens[idx] as Screen)
        : (st.screens.find((s) => s.primary) ?? (st.screens[0] as Screen))
    selectedMonitor = sel.index
    bounds = sel

    const front = frontWindow(st)
    if (
      (front && isProtectedWindow(front.owner, front.title)) ||
      isProtectedWindow(st.frontOwner, st.frontTitle)
    ) {
      throw new DeskError(
        'DESK_UNAVAILABLE',
        'Refused capture: sensitive foreground window active.',
      )
    }
    const overlay = inspectProtectedOverlays(st.windows, bounds, st.frontOwner, st.frontTitle)
    if (overlay.blocked) {
      throw new DeskError(
        'DESK_UNAVAILABLE',
        'Refused capture: sensitive foreground window active.',
      )
    }
    redactRects = overlay.redactRects
  }

  if (bounds.width <= 0 || bounds.height <= 0) {
    throw new DeskError('DESK_UNAVAILABLE', 'No active display surface available.')
  }

  const dir = mkdtempSync(join(tmpdir(), 'mcph-shot-'))
  const file = join(dir, `shot.${format === 'png' ? 'png' : 'jpg'}`)
  try {
    const where = target
      ? ['-o', '-l', String(target.id)]
      : [
          '-R',
          `${Math.round(bounds.x)},${Math.round(bounds.y)},${Math.round(bounds.width)},${Math.round(bounds.height)}`,
        ]
    await execFileAsync('/usr/sbin/screencapture', [
      '-x',
      '-t',
      format === 'png' ? 'png' : 'jpg',
      ...where,
      file,
    ])
    const raw = await imageSize(file)
    if (Math.max(raw.w, raw.h) > maxDim) {
      await execFileAsync('/usr/bin/sips', ['-Z', String(maxDim), file])
    }
    const size = await imageSize(file)
    if (redactRects.length > 0 && size.w > 0 && size.h > 0) {
      const sx = size.w / bounds.width
      const sy = size.h / bounds.height
      await jxa({
        op: 'redact',
        file,
        format,
        rects: redactRects.map((r) => ({
          x: Math.max(0, Math.floor(r.x * sx)),
          y: Math.max(0, Math.floor(r.y * sy)),
          width: Math.max(1, Math.ceil(r.width * sx)),
          height: Math.max(1, Math.ceil(r.height * sy)),
        })),
      })
    }
    const data = readFileSync(file)
    if (data.length > 10 * 1024 * 1024) {
      throw new DeskError('IMAGE_TOO_LARGE', 'Captured image exceeds 10MB limit.')
    }
    const shotId = `s_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const shot: Shot = {
      originX: bounds.x,
      originY: bounds.y,
      w: bounds.width,
      h: bounds.height,
      pid: target?.pid ?? st.frontPid,
      windowIndex: 0,
      windowName: target?.title ?? '',
      marks: new Map(),
    }
    const elements: Record<string, unknown>[] = []
    let uiaTimedOut = false
    const axWindow = target ?? frontWindow(st)
    if (p.includeUia !== false && st.trust.ax && axWindow) {
      try {
        const snap = await jxa<{
          windowIndex: number
          windowName: string
          timedOut: boolean
          elements: {
            path: number[]
            role: string
            name: string
            x: number
            y: number
            width: number
            height: number
          }[]
        }>({ op: 'snapshot', pid: axWindow.pid, title: axWindow.title, budgetMs: 3000 }, 8000)
        shot.pid = axWindow.pid
        shot.windowIndex = snap.windowIndex
        shot.windowName = snap.windowName || axWindow.title
        uiaTimedOut = snap.timedOut
        const clampNorm = (v: number) => Math.max(0, Math.min(1000, Math.round(v)))
        for (const el of snap.elements) {
          if (
            el.width < 2 ||
            el.height < 2 ||
            el.x + el.width <= bounds.x ||
            el.x >= bounds.x + bounds.width ||
            el.y + el.height <= bounds.y ||
            el.y >= bounds.y + bounds.height
          ) {
            continue
          }
          const ref = `d${elements.length + 1}`
          shot.marks.set(ref, {
            cx: el.x + el.width / 2,
            cy: el.y + el.height / 2,
            role: el.role,
            name: el.name,
            path: el.path,
          })
          elements.push({
            ref,
            role: el.role.replace(/^AX/, ''),
            name: el.name,
            x: clampNorm(((el.x - bounds.x) * 1000) / bounds.width),
            y: clampNorm(((el.y - bounds.y) * 1000) / bounds.height),
            width: clampNorm((el.width * 1000) / bounds.width),
            height: clampNorm((el.height * 1000) / bounds.height),
            patterns: patternsForRole(el.role),
          })
        }
      } catch {
        uiaTimedOut = true
      }
    }
    shots.set(shotId, shot)
    if (shots.size > 20) shots.delete(shots.keys().next().value as string)
    const b64 = data.toString('base64')
    return {
      shotId,
      originX: bounds.x,
      originY: bounds.y,
      width: size.w,
      height: size.h,
      rawWidth: raw.w,
      rawHeight: raw.h,
      scale: bounds.width > 0 ? size.w / bounds.width : 1,
      monitor: selectedMonitor,
      windowTitle: target?.title ?? '',
      hwnd: target ? String(target.id) : '',
      format,
      mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
      imageBase64: b64,
      data: b64,
      redactedCount: redactRects.length,
      uiaTimedOut,
      elements,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Validate ref/shotId lookup early (before hitting Accessibility) so stale refs always return REF_STALE. */
function lookupShotMark(p: Record<string, unknown>, refKey = 'ref'): Mark | undefined {
  const ref = typeof p[refKey] === 'string' ? (p[refKey] as string) : ''
  if (!ref) return undefined
  if (typeof p.shotId !== 'string' || !p.shotId) {
    throw new DeskError('INVALID_ARGS', 'shotId required when using ref.')
  }
  const shot = shots.get(p.shotId)
  if (!shot) throw new DeskError('REF_STALE', `Unknown or expired shot_id: ${p.shotId}`)
  const m = shot.marks.get(ref)
  if (!m) throw new DeskError('REF_STALE', `Unknown ref '${ref}' in shot ${p.shotId}`)
  return m
}

/** Shot coordinates 0-1000 (or a ref's center) to global screen points. */
function resolvePoint(
  p: Record<string, unknown>,
  st: State,
  xKey = 'x',
  yKey = 'y',
  refKey = 'ref',
): { x: number; y: number } {
  const mark = lookupShotMark(p, refKey)
  if (mark && typeof p[xKey] !== 'number') return { x: mark.cx, y: mark.cy }
  const shot = typeof p.shotId === 'string' ? shots.get(p.shotId) : undefined
  const nx = p[xKey]
  const ny = p[yKey]
  const area = shot
    ? { x: shot.originX, y: shot.originY, width: shot.w, height: shot.h }
    : union(st.screens)
  if (typeof nx === 'number' && typeof ny === 'number' && nx >= 0 && ny >= 0) {
    if (shot || (nx <= 1000 && ny <= 1000)) {
      return { x: area.x + (nx * area.width) / 1000, y: area.y + (ny * area.height) / 1000 }
    }
    return { x: nx, y: ny }
  }
  return { x: area.x + area.width / 2, y: area.y + area.height / 2 }
}

async function guardedState(p: Record<string, unknown>): Promise<State> {
  const st = await jxa<State>({ op: 'state' })
  if (!st.trust.ax) throw new DeskError('DESK_UNAVAILABLE', AX_HINT)
  const front = frontWindow(st)
  const hasSensitiveOverlay = st.windows.some(
    (w) => w.onscreen && w.width > 1 && w.height > 1 && isSensitiveModal(w),
  )
  if (
    hasSensitiveOverlay ||
    isProtectedWindow(st.frontOwner, st.frontTitle) ||
    (front && isProtectedWindow(front.owner, front.title))
  ) {
    throw new DeskError('DESK_UNAVAILABLE', 'Input refused: a protected window is in front.')
  }
  if (
    typeof p.expectedHwnd === 'string' &&
    p.expectedHwnd &&
    String(front?.id) !== p.expectedHwnd
  ) {
    throw new DeskError('FOCUS_STOLEN', 'Foreground window has changed.')
  }
  return st
}

const DOWN = { left: 1, right: 3 }
const UP = { left: 2, right: 4 }

async function input(p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = String(p.action ?? '')
  if (
    action !== 'type' &&
    action !== 'hotkey' &&
    action !== 'scroll' &&
    action !== 'move' &&
    action !== 'click' &&
    action !== 'right_click' &&
    action !== 'double_click' &&
    action !== 'drag'
  ) {
    throw new DeskError('INVALID_ARGS', `Unknown input action: ${action}`)
  }
  if (typeof p.ref === 'string' && p.ref) lookupShotMark(p, 'ref')
  if (action === 'drag' && typeof p.toRef === 'string' && p.toRef) lookupShotMark(p, 'toRef')

  const st = await guardedState(p)
  if (action === 'type') {
    await jxa({ op: 'type', text: typeof p.text === 'string' ? p.text : '' })
    return { success: true, ok: true, action }
  }
  if (action === 'hotkey') {
    const keys = Array.isArray(p.keys)
      ? p.keys.map(String)
      : String(p.keys ?? '')
          .split(/[+-]/)
          .filter(Boolean)
    await jxa({ op: 'hotkey', keys })
    return { success: true, ok: true, action }
  }
  if (action === 'scroll') {
    const hasExplicitPoint =
      (typeof p.x === 'number' && typeof p.y === 'number') ||
      (typeof p.ref === 'string' && p.ref !== '')
    let pt: { x: number; y: number } | undefined
    if (hasExplicitPoint) {
      pt = resolvePoint(p, st)
      await jxa({ op: 'mouse', events: [{ type: 5, ...pt }] })
    }
    await jxa({
      op: 'scroll',
      dy: Math.round(Number(p.deltaY ?? 0) * 3),
      dx: Math.round(Number(p.deltaX ?? 0) * 3),
    })
    return {
      success: true,
      ok: true,
      action,
      ...(pt ? { screenX: Math.round(pt.x), screenY: Math.round(pt.y) } : {}),
    }
  }
  const pt = resolvePoint(p, st)
  if (action === 'move') {
    await jxa({ op: 'mouse', events: [{ type: 5, ...pt }] })
  } else if (action === 'click' || action === 'right_click' || action === 'double_click') {
    const side = action === 'right_click' ? 'right' : 'left'
    const button = side === 'right' ? 1 : 0
    const events: Record<string, unknown>[] = [{ type: 5, ...pt }]
    for (let n = 1; n <= (action === 'double_click' ? 2 : 1); n++) {
      events.push(
        { type: DOWN[side], button, clicks: n, ...pt },
        { type: UP[side], button, clicks: n, ...pt },
      )
    }
    await jxa({ op: 'mouse', events })
  } else if (action === 'drag') {
    const to = resolvePoint(p, st, 'toX', 'toY', 'toRef')
    const steps = 10
    const events: Record<string, unknown>[] = [
      { type: 5, ...pt },
      { type: 1, ...pt },
    ]
    for (let i = 1; i <= steps; i++) {
      events.push({
        type: 6,
        x: pt.x + ((to.x - pt.x) * i) / steps,
        y: pt.y + ((to.y - pt.y) * i) / steps,
      })
    }
    events.push({ type: 2, ...to })
    await jxa({ op: 'mouse', events })
  }
  return { success: true, ok: true, action, screenX: Math.round(pt.x), screenY: Math.round(pt.y) }
}

async function uiaAction(p: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = String(p.action ?? '')
  if (!['invoke', 'set_value', 'toggle'].includes(action)) {
    throw new DeskError('INVALID_ARGS', `Unknown UIA action: ${action}`)
  }
  const shot = typeof p.shotId === 'string' ? shots.get(p.shotId) : undefined
  if (!shot) throw new DeskError('REF_STALE', `Unknown or expired shot_id: ${String(p.shotId)}`)
  const mark = shot.marks.get(String(p.ref ?? ''))
  if (!mark) throw new DeskError('REF_STALE', `Unknown ref '${String(p.ref)}' in shot ${p.shotId}`)
  await guardedState(p)
  const res = await jxa<{ state?: string }>({
    op: 'axAction',
    action,
    pid: shot.pid,
    windowIndex: shot.windowIndex,
    windowName: shot.windowName,
    path: mark.path,
    role: mark.role,
    name: mark.name,
    value: typeof p.value === 'string' ? p.value : '',
  })
  return { ok: true, action, ref: p.ref, actionResult: 'ok', state: res.state }
}

async function handle(op: string, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (op === 'ping') {
    return {
      status: 'ok',
      pong: true,
      pid: process.pid,
      dpiAware: true,
      time: new Date().toISOString(),
    }
  }
  if (process.platform !== 'darwin') {
    throw new DeskError(
      'DESK_UNAVAILABLE',
      'Desktop control is supported on Windows and macOS only.',
    )
  }
  if (op === 'monitors') {
    const st = await jxa<State>({ op: 'state' })
    if (st.screens.length === 0) {
      throw new DeskError('DESK_UNAVAILABLE', 'No active display surface available.')
    }
    return {
      monitors: st.screens.map((s) => ({ ...s, dpi: Math.round(96 * s.scale) })),
      virtualBounds: union(st.screens),
    }
  }
  if (op === 'windows') {
    const st = await jxa<State>({ op: 'state', all: p.includeMinimized === true })
    const front = frontWindow(st)
    return {
      windows: st.windows
        .filter(
          (w) =>
            w.width > 1 && w.height > 1 && (w.layer === 0 || isProtectedWindow(w.owner, w.title)),
        )
        .map((w) => ({
          hwnd: String(w.id),
          title: w.title,
          processName: w.owner,
          pid: w.pid,
          bounds: { x: w.x, y: w.y, width: w.width, height: w.height },
          foreground: w.id === front?.id || (w.layer > 0 && w.onscreen && isSensitiveModal(w)),
          protected: isProtectedWindow(w.owner, w.title),
          minimized: !w.onscreen,
        })),
    }
  }
  if (op === 'capture') return await capture(p)
  if (op === 'input') return await input(p)
  if (op === 'uia_action') return await uiaAction(p)
  throw new DeskError('INVALID_ARGS', `Unknown operation: ${op}`)
}

function writeFrame(obj: unknown, done?: () => void): void {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32LE(body.length, 0)
  process.stdout.write(Buffer.concat([len, body]), done)
}

if (import.meta.main) {
  let buf = Buffer.alloc(0)
  let chain: Promise<void> = Promise.resolve()
  process.stdin.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0)
      if (len > 16 * 1024 * 1024) process.exit(1)
      if (buf.length < 4 + len) break
      const rawFrame = buf.subarray(4, 4 + len).toString('utf8')
      buf = buf.subarray(4 + len)
      let req: { id?: number; op?: string; params?: Record<string, unknown> }
      try {
        req = JSON.parse(rawFrame) as {
          id?: number
          op?: string
          params?: Record<string, unknown>
        }
      } catch {
        writeFrame({
          id: 0,
          ok: false,
          error: { code: 'DESK_PROTOCOL', message: 'Malformed JSON request' },
        })
        continue
      }
      // One request at a time, like desk.exe: input must not interleave.
      chain = chain.then(async () => {
        const op = String(req.op ?? '').toLowerCase()
        if (op === 'quit') {
          writeFrame({ id: req.id ?? 0, ok: true, result: { quitting: true } }, () =>
            process.exit(0),
          )
          return
        }
        try {
          writeFrame({ id: req.id ?? 0, ok: true, result: await handle(op, req.params ?? {}) })
        } catch (err) {
          const e = err instanceof DeskError ? err : new DeskError('INTERNAL', String(err))
          writeFrame({ id: req.id ?? 0, ok: false, error: { code: e.code, message: e.message } })
        }
      })
    }
  })
  process.stdin.on('end', () => {
    void chain.then(() => process.exit(0))
  })
}
