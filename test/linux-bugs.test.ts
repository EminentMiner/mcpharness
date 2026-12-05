import assert from 'node:assert/strict'
import test from 'node:test'

import {
  assertLinuxWindowVisibility,
  linuxWindowVisibility,
  parseWlrRandrMonitors,
} from '../native/posix/desk-linux.ts'
import { isBlockedIp, isLoopbackIp } from '../src/net/ip-guard.ts'
import { readClipboardFrom } from '../src/tools/host-posix.ts'

test('Linux capture visibility fails closed on Wayland and X11 without wmctrl', () => {
  assert.equal(linuxWindowVisibility(true, false, false), 'unavailable')
  assert.equal(linuxWindowVisibility(true, true, true), 'unavailable')
  assert.equal(linuxWindowVisibility(false, true, false), 'unavailable')
  assert.equal(linuxWindowVisibility(false, true, true), 'full')

  assert.throws(
    () => assertLinuxWindowVisibility('unavailable', 'Linux screen capture'),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes('native Linux window visibility is unavailable') &&
      err.message.toLowerCase().includes('protected windows cannot be verified'),
  )
})

test('wlr-randr monitor dimensions are converted from physical to logical pixels', () => {
  const normal = parseWlrRandrMonitors(`
DP-1 "Test"
  Modes:
    3840x2160 px, 60.000000 Hz (current)
  Position: 0,0
  Transform: normal
  Scale: 2
  Enabled: yes
`)
  assert.equal(normal.length, 1)
  assert.deepEqual(
    { x: normal[0]?.x, y: normal[0]?.y, width: normal[0]?.width, height: normal[0]?.height },
    { x: 0, y: 0, width: 1920, height: 1080 },
  )

  const rotated = parseWlrRandrMonitors(`
DP-1 "Rotated"
  Modes:
    2160x3840 px, 60.000000 Hz (current)
  Position: 1920,0
  Transform: 90
  Scale: 2
  Enabled: yes
`)
  assert.equal(rotated.length, 1)
  assert.deepEqual(
    {
      x: rotated[0]?.x,
      y: rotated[0]?.y,
      width: rotated[0]?.width,
      height: rotated[0]?.height,
    },
    { x: 1920, y: 0, width: 1920, height: 1080 },
  )
})

test('hex IPv4-compatible addresses use IPv4 block and loopback rules', () => {
  assert.equal(isBlockedIp('::7f00:1'), true)
  assert.equal(isLoopbackIp('::7f00:1'), true)
  assert.equal(isBlockedIp('::a00:1'), true)
  assert.equal(isLoopbackIp('::a00:1'), false)
  assert.equal(isBlockedIp('::c0a8:101'), true)
  assert.equal(isLoopbackIp('::c0a8:101'), false)
  assert.equal(isBlockedIp('::0808:0808'), false)
  assert.equal(isLoopbackIp('::0808:0808'), false)
  assert.equal(isBlockedIp('::'), true)
  assert.equal(isLoopbackIp('::'), false)
  assert.equal(isBlockedIp('::1'), true)
  assert.equal(isLoopbackIp('::1'), true)
  assert.equal(isBlockedIp('2001:4860:4860::8888'), false)
})

test('expanded and short IPv4-compatible spellings are classified', () => {
  for (const ip of ['0:0:0:0:0:0:7f00:1', '::0:7f00:1', '0:0:0:0:0:0:127.0.0.1']) {
    assert.equal(isBlockedIp(ip), true, ip)
    assert.equal(isLoopbackIp(ip), true, ip)
  }
  assert.equal(isBlockedIp('::808'), true)
  assert.equal(isBlockedIp('::ffff'), true)
  assert.equal(isBlockedIp('2001:db8::1'), false)
})

// Fake backends run through Node, so the real clipboard is never touched.
const fake = (script: string) => ({ file: process.execPath, args: ['-e', script] })
const broken = fake("process.stderr.write('failed to connect'); process.exit(1)")
const empty = fake("process.stderr.write('Nothing is copied'); process.exit(1)")
const working = fake("process.stdout.write('from fallback')")

test('clipboard read falls back only when a backend is broken', async () => {
  assert.equal(await readClipboardFrom([broken, working]), 'from fallback')
  assert.equal(await readClipboardFrom([empty, working]), '')
  assert.equal(await readClipboardFrom([broken]), '')
})
