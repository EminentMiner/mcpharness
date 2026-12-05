/**
 * File inspection utilities: SHA-256 stream hashing, tabular text inspection, image/SVG
 * dimensions, media header inspection (WAV, FLAC, OGG, MP4/M4A/MOV, MP3), and binary formats.
 */

import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'
import { extname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inflateRawSync } from 'node:zlib'

/**
 * Compute SHA-256 hash of a file via streaming chunks (up to 256 MiB).
 */
export function computeFileSha256Stream(filePath: string, size: number): string | undefined {
  if (size > 256 * 1024 * 1024) return undefined
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(filePath, 'r')
  try {
    let bytesRead = 0
    while (bytesRead < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - bytesRead), bytesRead)
      if (n === 0) break
      hash.update(buf.subarray(0, n))
      bytesRead += n
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function readChunkAt(filePath: string, offset: number, length: number): Buffer {
  const buf = Buffer.alloc(length)
  const fd = openSync(filePath, 'r')
  try {
    const n = readSync(fd, buf, 0, length, offset)
    return n < length ? buf.subarray(0, n) : buf
  } finally {
    closeSync(fd)
  }
}

/**
 * Count non-empty trailing-newline-aware lines in a file via chunked reads.
 */
export function countFileLines(filePath: string, size: number): number {
  const fullFd = openSync(filePath, 'r')
  try {
    let count = 0
    let lastByte = 0
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    let pos = 0
    while (pos < size) {
      const n = readSync(fullFd, chunk, 0, chunk.length, pos)
      if (n === 0) break
      for (let i = 0; i < n; i++) {
        if (chunk[i] === 0x0a) count++
      }
      lastByte = chunk[n - 1] ?? 0
      pos += n
    }
    if (pos > 0 && lastByte !== 0x0a) count++
    return count
  } finally {
    closeSync(fullFd)
  }
}

/**
 * Inspect CSV, TSV, JSONL, or NDJSON text files and extract columns/keys/row counts.
 */
export function inspectTabularText(
  filePath: string,
  size: number,
  ext: string,
): Record<string, unknown> {
  const sampleLen = Math.min(size, 65536)
  const buf = readChunkAt(filePath, 0, sampleLen)
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) return {}
  }
  let text = buf.toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1)
  }

  if (ext === '.jsonl' || ext === '.ndjson') {
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
    const sampleKeysSet = new Set<string>()
    let parsedCount = 0
    for (const line of lines.slice(0, 5)) {
      try {
        const obj = JSON.parse(line) as unknown
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          for (const k of Object.keys(obj)) {
            sampleKeysSet.add(k)
          }
          parsedCount++
        }
      } catch {}
    }
    if (parsedCount === 0) return {}
    const sampleKeys = Array.from(sampleKeysSet).slice(0, 50)
    const lineCount = size <= 16 * 1024 * 1024 ? countFileLines(filePath, size) : undefined
    const avgLineLen = sampleLen / Math.max(1, lines.length)
    const estimatedLineCount = lineCount ?? Math.max(1, Math.round(size / Math.max(1, avgLineLen)))
    return {
      format: 'jsonl',
      sampleKeys,
      ...(lineCount !== undefined ? { lineCount } : { estimatedLineCount }),
    }
  }

  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  if (lines.length === 0) return {}
  const firstLine = lines[0] ?? ''
  const delimiter =
    ext === '.tsv'
      ? '\t'
      : firstLine.includes('\t')
        ? '\t'
        : firstLine.includes(';')
          ? ';'
          : firstLine.includes('|')
            ? '|'
            : ','

  const parseRow = (rowStr: string, delim: string): string[] => {
    const cols: string[] = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < rowStr.length; i++) {
      const c = rowStr[i]
      if (c === '"') {
        if (inQuotes && rowStr[i + 1] === '"') {
          cur += '"'
          i++
        } else {
          inQuotes = !inQuotes
        }
      } else if (c === delim && !inQuotes) {
        cols.push(cur.trim())
        cur = ''
      } else {
        cur += c
      }
    }
    cols.push(cur.trim())
    return cols.slice(0, 50)
  }

  const columns = parseRow(firstLine, delimiter)
  const sampleRows = lines.slice(1, 3).map((l) => parseRow(l, delimiter))
  const rowCount =
    size <= 16 * 1024 * 1024 ? Math.max(0, countFileLines(filePath, size) - 1) : undefined
  const avgRowLen = sampleLen / Math.max(1, lines.length)
  const estimatedRowCount = rowCount ?? Math.max(0, Math.round(size / Math.max(1, avgRowLen)) - 1)

  return {
    format: ext === '.tsv' ? 'tsv' : 'csv',
    delimiter,
    columns,
    columnCount: columns.length,
    ...(rowCount !== undefined ? { rowCount } : { estimatedRowCount }),
    sampleRows,
  }
}

function inspectJpegDimensions(
  filePath: string,
  size: number,
  initialBuf: Buffer,
): Record<string, unknown> {
  const maxScan = Math.min(size, 512 * 1024)
  const buf = size > initialBuf.length ? readChunkAt(filePath, 0, maxScan) : initialBuf
  const len = buf.length
  let offset = 2
  while (offset < len) {
    while (offset < len && buf[offset] === 0xff) offset++
    if (offset >= len) break
    const marker = buf[offset] ?? 0
    offset++
    if (marker === 0xd9 || marker === 0xda) break
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x00 || marker === 0x01) {
      continue
    }
    if (offset + 2 > len) break
    const segLen = buf.readUInt16BE(offset)
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 7 <= len) {
        return {
          format: 'jpeg',
          height: buf.readUInt16BE(offset + 3),
          width: buf.readUInt16BE(offset + 5),
        }
      }
      break
    }
    if (segLen < 2) break
    offset += segLen
  }
  return { format: 'jpeg' }
}

function parseMoovBoxes(
  buf: Buffer,
  moovStart: number,
  moovEnd: number,
): {
  readonly durationSeconds?: number
  readonly width?: number
  readonly height?: number
} {
  let durationSeconds: number | undefined
  let width: number | undefined
  let height: number | undefined

  let mP = moovStart + 8
  while (mP + 8 <= moovEnd) {
    const subSize = buf.readUInt32BE(mP)
    const subType = buf.subarray(mP + 4, mP + 8).toString('ascii')
    const subLen = subSize === 0 ? moovEnd - mP : subSize
    if (subLen < 8 || mP + subLen > moovEnd) break

    if (subType === 'mvhd' && mP + 28 <= moovEnd) {
      const version = buf[mP + 8] ?? 0
      if (version === 1 && mP + 40 <= moovEnd) {
        const timeScale = buf.readUInt32BE(mP + 28)
        const duration = Number(buf.readBigUInt64BE(mP + 32))
        if (timeScale > 0 && duration > 0) {
          durationSeconds = Number((duration / timeScale).toFixed(3))
        }
      } else if (version === 0) {
        const timeScale = buf.readUInt32BE(mP + 20)
        const duration = buf.readUInt32BE(mP + 24)
        if (timeScale > 0 && duration > 0) {
          durationSeconds = Number((duration / timeScale).toFixed(3))
        }
      }
    } else if (subType === 'trak') {
      let tP = mP + 8
      const tEnd = mP + subLen
      while (tP + 8 <= tEnd) {
        const tSubSize = buf.readUInt32BE(tP)
        const tSubType = buf.subarray(tP + 4, tP + 8).toString('ascii')
        const tSubLen = tSubSize === 0 ? tEnd - tP : tSubSize
        if (tSubLen < 8 || tP + tSubLen > tEnd) break
        if (tSubType === 'tkhd' && tP + 12 <= tEnd) {
          const tVer = buf[tP + 8] ?? 0
          const wOff = tVer === 1 ? tP + 88 : tP + 76
          const hOff = tVer === 1 ? tP + 92 : tP + 80
          if (hOff + 4 <= tEnd) {
            const wVal = buf.readUInt32BE(wOff) >> 16
            const hVal = buf.readUInt32BE(hOff) >> 16
            if (wVal > 0 && width === undefined) width = wVal
            if (hVal > 0 && height === undefined) height = hVal
          }
        }
        tP += tSubLen
      }
    }
    mP += subLen
  }
  return { durationSeconds, width, height }
}

/**
 * Inspect audio/video container & stream headers (WAV, FLAC, OGG, MP4/M4A/MOV, MP3).
 */
export function inspectMediaHeader(
  buf: Buffer,
  filePath: string,
  size: number,
): Record<string, unknown> | undefined {
  const len = buf.length
  const ext = extname(filePath).toLowerCase()

  if (
    len >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    let channels: number | undefined
    let sampleRate: number | undefined
    let bitsPerSample: number | undefined
    let audioCodec: string | undefined
    let byteRate: number | undefined
    let dataSize = 0
    let p = 12
    while (p + 8 <= len) {
      const chunkId = buf.subarray(p, p + 4).toString('ascii')
      const chunkSize = buf.readUInt32LE(p + 4)
      if (chunkId === 'fmt ' && p + 8 + 16 <= len) {
        const audioFormat = buf.readUInt16LE(p + 8)
        channels = buf.readUInt16LE(p + 10)
        sampleRate = buf.readUInt32LE(p + 12)
        byteRate = buf.readUInt32LE(p + 16)
        bitsPerSample = buf.readUInt16LE(p + 22)
        audioCodec =
          audioFormat === 1
            ? 'pcm'
            : audioFormat === 3
              ? 'ieee_float'
              : `0x${audioFormat.toString(16)}`
      } else if (chunkId === 'data') {
        dataSize = chunkSize
      }
      p += 8 + chunkSize + (chunkSize % 2)
    }
    const durationSeconds =
      byteRate && byteRate > 0 && dataSize > 0
        ? Number((dataSize / byteRate).toFixed(3))
        : undefined
    return {
      format: 'wav',
      container: 'riff',
      ...(audioCodec ? { audioCodec } : {}),
      ...(channels !== undefined ? { channels } : {}),
      ...(sampleRate !== undefined ? { sampleRate } : {}),
      ...(bitsPerSample !== undefined ? { bitsPerSample } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    }
  }

  if (len >= 8 && buf.subarray(0, 4).toString('ascii') === 'fLaC') {
    let sampleRate: number | undefined
    let channels: number | undefined
    let bitsPerSample: number | undefined
    let totalSamples: number | undefined
    let p = 4
    while (p + 4 <= len) {
      const headerByte = buf[p] ?? 0
      const isLast = Boolean(headerByte & 0x80)
      const blockType = headerByte & 0x7f
      const blockSize = ((buf[p + 1] ?? 0) << 16) | ((buf[p + 2] ?? 0) << 8) | (buf[p + 3] ?? 0)
      p += 4
      if (blockType === 0 && p + 18 <= len) {
        sampleRate =
          ((buf[p + 10] ?? 0) << 12) | ((buf[p + 11] ?? 0) << 4) | ((buf[p + 12] ?? 0) >> 4)
        channels = (((buf[p + 12] ?? 0) >> 1) & 0x07) + 1
        bitsPerSample = ((((buf[p + 12] ?? 0) & 0x01) << 4) | ((buf[p + 13] ?? 0) >> 4)) + 1
        totalSamples = ((buf[p + 13] ?? 0) & 0x0f) * 0x100000000 + buf.readUInt32BE(p + 14)
        break
      }
      p += blockSize
      if (isLast) break
    }
    const durationSeconds =
      sampleRate && sampleRate > 0 && totalSamples !== undefined && totalSamples > 0
        ? Number((totalSamples / sampleRate).toFixed(3))
        : undefined
    return {
      format: 'flac',
      ...(sampleRate !== undefined ? { sampleRate } : {}),
      ...(channels !== undefined ? { channels } : {}),
      ...(bitsPerSample !== undefined ? { bitsPerSample } : {}),
      ...(totalSamples !== undefined ? { totalSamples } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    }
  }

  if (len >= 28 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    const payloadStart = 27 + (buf[26] ?? 0)
    if (payloadStart < len) {
      const payload = buf.subarray(payloadStart)
      if (payload.length >= 30 && payload.subarray(1, 7).toString('ascii') === 'vorbis') {
        return {
          format: 'ogg',
          codec: 'vorbis',
          channels: payload[11] ?? 0,
          sampleRate: payload.readUInt32LE(12),
        }
      }
      if (payload.length >= 19 && payload.subarray(0, 8).toString('ascii') === 'OpusHead') {
        return {
          format: 'ogg',
          codec: 'opus',
          channels: payload[9] ?? 0,
          sampleRate: 48000,
          inputSampleRate: payload.readUInt32LE(12),
        }
      }
      if (payload.length >= 5 && payload.subarray(1, 5).toString('ascii') === 'FLAC') {
        return { format: 'ogg', codec: 'flac' }
      }
    }
    return { format: 'ogg' }
  }

  if (len >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const majorBrand = buf.subarray(8, 12).toString('ascii')
    const boxSize = buf.readUInt32BE(0)
    const endFtyp = Math.min(boxSize > 0 ? boxSize : 64, len)
    const compatibleBrands: string[] = []
    for (let p = 16; p + 4 <= endFtyp; p += 4) {
      compatibleBrands.push(buf.subarray(p, p + 4).toString('ascii'))
    }
    const format =
      majorBrand.startsWith('M4A') || ext === '.m4a' ? 'm4a' : majorBrand === 'qt  ' ? 'mov' : 'mp4'

    let moovMeta: { durationSeconds?: number; width?: number; height?: number } = {}
    const scanMoov = (scanBuf: Buffer, startOff: number): boolean => {
      let boxP = startOff
      while (boxP + 8 <= scanBuf.length) {
        const bSize32 = scanBuf.readUInt32BE(boxP)
        const bType = scanBuf.subarray(boxP + 4, boxP + 8).toString('ascii')
        const bLen = bSize32 === 0 ? scanBuf.length - boxP : bSize32
        if (bLen < 8 || boxP + bLen > scanBuf.length) break
        if (bType === 'moov') {
          moovMeta = parseMoovBoxes(scanBuf, boxP, boxP + bLen)
          return true
        }
        boxP += bLen
      }
      return false
    }

    const foundHeadMoov = scanMoov(buf, boxSize >= 8 ? boxSize : 8)
    if (!foundHeadMoov && size > len) {
      const tailLen = Math.min(size, 256 * 1024)
      const tailBuf = readChunkAt(filePath, size - tailLen, tailLen)
      const moovIdx = tailBuf.indexOf('moov', 4, 'ascii')
      if (moovIdx >= 4) {
        const moovStart = moovIdx - 4
        const moovSize = tailBuf.readUInt32BE(moovStart)
        if (moovSize >= 8 && moovStart + moovSize <= tailBuf.length) {
          moovMeta = parseMoovBoxes(tailBuf, moovStart, moovStart + moovSize)
        }
      }
    }

    return {
      format,
      majorBrand,
      compatibleBrands: compatibleBrands.slice(0, 8),
      ...(moovMeta.durationSeconds !== undefined
        ? { durationSeconds: moovMeta.durationSeconds }
        : {}),
      ...(moovMeta.width !== undefined ? { width: moovMeta.width } : {}),
      ...(moovMeta.height !== undefined ? { height: moovMeta.height } : {}),
    }
  }

  let id3Version: string | undefined
  let mp3Offset = 0
  if (len >= 10 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
    id3Version = `2.${buf[3] ?? 0}.${buf[4] ?? 0}`
    const tagSize =
      (((buf[6] ?? 0) & 0x7f) << 21) |
      (((buf[7] ?? 0) & 0x7f) << 14) |
      (((buf[8] ?? 0) & 0x7f) << 7) |
      ((buf[9] ?? 0) & 0x7f)
    mp3Offset = 10 + tagSize
  }

  const scanBuf =
    mp3Offset > 0 && mp3Offset >= len && mp3Offset < size
      ? readChunkAt(filePath, mp3Offset, Math.min(4096, size - mp3Offset))
      : buf.subarray(Math.min(mp3Offset, len))

  if (id3Version !== undefined || ext === '.mp3' || scanBuf === buf) {
    const maxLoop =
      id3Version !== undefined || ext === '.mp3'
        ? scanBuf.length - 4
        : Math.min(scanBuf.length - 4, 1)
    for (let i = 0; i <= maxLoop; i++) {
      const b0 = scanBuf[i] ?? 0
      const b1 = scanBuf[i + 1] ?? 0
      const b2 = scanBuf[i + 2] ?? 0
      const b3 = scanBuf[i + 3] ?? 0
      if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) continue
      const versionBits = (b1 >> 3) & 0x03
      const layerBits = (b1 >> 1) & 0x03
      const bitrateIndex = b2 >> 4
      const sampleRateIndex = (b2 >> 2) & 0x03
      if (
        versionBits === 1 ||
        layerBits === 0 ||
        bitrateIndex === 0 ||
        bitrateIndex === 15 ||
        sampleRateIndex === 3
      ) {
        continue
      }
      if (id3Version === undefined && ext !== '.mp3' && layerBits !== 1) continue

      const mpegVersions = ['2.5', 'reserved', '2', '1']
      const layers = ['reserved', '3', '2', '1']
      const bitratesV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
      const bitratesV2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
      const sampleRates = [[11025, 12000, 8000], [], [22050, 24000, 16000], [44100, 48000, 32000]]
      const channelModes = ['stereo', 'joint_stereo', 'dual_channel', 'mono']
      const mpegVersion = mpegVersions[versionBits]
      const layer = layers[layerBits]
      const sampleRate = sampleRates[versionBits]?.[sampleRateIndex]
      const bitrateKbps =
        layer === '3'
          ? mpegVersion === '1'
            ? bitratesV1L3[bitrateIndex]
            : bitratesV2L3[bitrateIndex]
          : undefined
      const channelMode = channelModes[b3 >> 6]
      return {
        format: 'mp3',
        ...(id3Version ? { id3Version } : {}),
        ...(mpegVersion ? { mpegVersion } : {}),
        ...(layer ? { layer } : {}),
        ...(bitrateKbps ? { bitrateKbps } : {}),
        ...(sampleRate ? { sampleRate } : {}),
        ...(channelMode ? { channelMode } : {}),
      }
    }
  }

  if (id3Version) return { format: 'mp3', id3Version }
  return undefined
}

function inspectSvgHeader(filePath: string, size: number): Record<string, unknown> {
  const svgText = readChunkAt(filePath, 0, Math.min(size, 16384)).toString('utf8')
  const svgMatch = svgText.match(/<svg\b([^>]*?)>/i)
  if (!svgMatch?.[1]) return { format: 'svg' }
  const attrs = svgMatch[1]
  const parseVal = (rawVal: string): string | number => {
    const cleaned = rawVal.trim().replace(/['"]/g, '')
    const numMatch = cleaned.match(/^([+-]?\d+(?:\.\d+)?)(px)?$/i)
    if (numMatch?.[1]) {
      const n = Number(numMatch[1])
      return Number.isFinite(n) ? n : cleaned
    }
    return cleaned
  }
  const wMatch = attrs.match(/\bwidth\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
  const hMatch = attrs.match(/\bheight\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
  const vbMatch = attrs.match(/\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
  const wVal = wMatch ? (wMatch[1] ?? wMatch[2] ?? wMatch[3]) : undefined
  const hVal = hMatch ? (hMatch[1] ?? hMatch[2] ?? hMatch[3]) : undefined
  const vbVal = vbMatch ? (vbMatch[1] ?? vbMatch[2] ?? vbMatch[3]) : undefined
  return {
    format: 'svg',
    ...(wVal !== undefined ? { width: parseVal(wVal) } : {}),
    ...(hVal !== undefined ? { height: parseVal(hVal) } : {}),
    ...(vbVal !== undefined ? { viewBox: vbVal.trim().replace(/['"]/g, '') } : {}),
  }
}

/**
 * Inspect binary, image, media, PDF, PE, SQLite3, ZIP/XLSX/APK, or SVG file headers.
 */
export function inspectBinaryHeader(filePath: string, size: number): Record<string, unknown> {
  const readLen = Math.min(size, 65536)
  const buf = readChunkAt(filePath, 0, readLen)
  const ext = extname(filePath).toLowerCase()

  if (readLen >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }
  if (readLen >= 10 && buf.subarray(0, 4).toString('ascii') === 'GIF8') {
    return { format: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
  }
  if (readLen >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    return inspectJpegDimensions(filePath, size, buf)
  }
  if (
    readLen >= 30 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X') {
      const w = 1 + ((buf[24] ?? 0) | ((buf[25] ?? 0) << 8) | ((buf[26] ?? 0) << 16))
      const h = 1 + ((buf[27] ?? 0) | ((buf[28] ?? 0) << 8) | ((buf[29] ?? 0) << 16))
      const flags = buf[20] ?? 0
      return {
        format: 'webp',
        width: w,
        height: h,
        variant: 'VP8X',
        hasAlpha: Boolean(flags & 0x10),
        animated: Boolean(flags & 0x02),
      }
    }
    if (chunk === 'VP8 ') {
      return {
        format: 'webp',
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
        variant: 'VP8 ',
      }
    }
    if (chunk === 'VP8L') {
      const b0 = buf[21] ?? 0
      const b1 = buf[22] ?? 0
      const b2 = buf[23] ?? 0
      const b3 = buf[24] ?? 0
      return {
        format: 'webp',
        width: 1 + (b0 | ((b1 & 0x3f) << 8)),
        height: 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)),
        variant: 'VP8L',
      }
    }
    return { format: 'webp' }
  }

  const mediaMeta = inspectMediaHeader(buf, filePath, size)
  if (mediaMeta) return mediaMeta

  if (readLen >= 22 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x05 && buf[3] === 0x06) {
    return { format: 'zip', totalEntries: 0, sampleEntries: [], sampleEntriesTruncated: false }
  }

  if (readLen >= 8 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    const nl = buf.indexOf(0x0a, 5)
    const ver = buf
      .subarray(5, nl > 5 && nl < 16 ? nl : 10)
      .toString('ascii')
      .trim()
    let encrypted = false
    let pageCount: number | undefined
    const checkPdfBuf = (targetBuf: Buffer) => {
      const latin = targetBuf.toString('latin1')
      if (!encrypted && /\/Encrypt\b/.test(latin)) encrypted = true
      if (pageCount === undefined) {
        const pageMatch = latin.match(/\/Type\s*\/Pages\b[\s\S]{0,160}?\/Count\s+(\d+)/)
        if (pageMatch?.[1]) {
          const n = Number(pageMatch[1])
          if (Number.isFinite(n)) pageCount = n
        }
      }
    }
    checkPdfBuf(buf)
    if (size > readLen) {
      try {
        const tailLen = Math.min(size, 65536)
        checkPdfBuf(readChunkAt(filePath, Math.max(0, size - tailLen), tailLen))
      } catch {}
    }
    return {
      format: 'pdf',
      version: ver,
      encrypted,
      ...(pageCount !== undefined ? { pageCount } : {}),
    }
  }

  if (readLen >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOff = buf.readUInt32LE(60)
    if (peOff + 6 <= readLen && buf.subarray(peOff, peOff + 4).toString('ascii') === 'PE\0\0') {
      const machine = buf.readUInt16LE(peOff + 4)
      const arch =
        machine === 0x8664
          ? 'x64'
          : machine === 0x014c
            ? 'x86'
            : machine === 0xaa64
              ? 'arm64'
              : `0x${machine.toString(16)}`
      const coffOff = peOff + 4
      const sectionCount = peOff + 8 <= readLen ? buf.readUInt16LE(coffOff + 2) : 0
      const timeStamp = peOff + 12 <= readLen ? buf.readUInt32LE(coffOff + 4) : 0
      const sizeOfOpt = peOff + 22 <= readLen ? buf.readUInt16LE(coffOff + 16) : 0
      const characteristics = peOff + 24 <= readLen ? buf.readUInt16LE(coffOff + 18) : 0
      const isDll = Boolean(characteristics & 0x2000)
      const timestampIso = timeStamp > 0 ? new Date(timeStamp * 1000).toISOString() : undefined
      const optOff = peOff + 24
      const optMagic = optOff + 2 <= readLen ? buf.readUInt16LE(optOff) : 0
      const peType = optMagic === 0x20b ? 'PE32+' : optMagic === 0x10b ? 'PE32' : undefined
      let subsystem: string | undefined
      if (optOff + 70 <= readLen) {
        const subVal = buf.readUInt16LE(optOff + 68)
        subsystem =
          subVal === 1
            ? 'Native'
            : subVal === 2
              ? 'GUI'
              : subVal === 3
                ? 'Console'
                : subVal === 9
                  ? 'WindowsCE'
                  : subVal === 10
                    ? 'EFIApplication'
                    : `0x${subVal.toString(16)}`
      }
      let hasAuthenticode = false
      if (
        peType === 'PE32+' &&
        optOff + 112 <= readLen &&
        buf.readUInt32LE(optOff + 108) > 4 &&
        optOff + 152 <= readLen
      ) {
        hasAuthenticode = buf.readUInt32LE(optOff + 148) > 0
      } else if (
        peType === 'PE32' &&
        optOff + 96 <= readLen &&
        buf.readUInt32LE(optOff + 92) > 4 &&
        optOff + 136 <= readLen
      ) {
        hasAuthenticode = buf.readUInt32LE(optOff + 132) > 0
      }
      const sections: string[] = []
      let secOff = optOff + sizeOfOpt
      for (let i = 0; i < Math.min(sectionCount, 16); i++) {
        if (secOff + 40 <= readLen) {
          const sName = buf
            .subarray(secOff, secOff + 8)
            .toString('ascii')
            .replace(/\0+$/, '')
          if (sName) sections.push(sName)
        }
        secOff += 40
      }
      return {
        format: 'pe',
        arch,
        peType,
        isDll,
        ...(timestampIso ? { timestampIso } : {}),
        ...(subsystem ? { subsystem } : {}),
        hasAuthenticode,
        sectionCount,
        sections,
      }
    }
  }

  if (readLen >= 16 && buf.subarray(0, 16).toString('ascii') === 'SQLite format 3\0') {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(filePath, { readOnly: true })
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
      const viewCountRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='view'")
        .get() as { cnt: number }
      const indexCountRow = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .get() as { cnt: number }
      const jmRow = db.prepare('PRAGMA journal_mode').get() as Record<string, unknown>
      const psRow = db.prepare('PRAGMA page_size').get() as Record<string, unknown>
      const schema = tables.slice(0, 25).map((t) => {
        const safeName = t.name.replace(/"/g, '""')
        const cols = db?.prepare(`PRAGMA table_info("${safeName}")`).all() as Array<{
          name: string
          type: string
        }>
        const cntRow = db?.prepare(`SELECT COUNT(*) AS cnt FROM "${safeName}"`).get() as {
          cnt: number
        }
        return {
          table: t.name,
          rows: cntRow?.cnt ?? 0,
          columns: cols?.map((c) => `${c.name}:${c.type || 'ANY'}`) ?? [],
        }
      })
      return {
        format: 'sqlite3',
        tableCount: tables.length,
        tablesTruncated: tables.length > 25,
        viewCount: viewCountRow.cnt,
        indexCount: indexCountRow.cnt,
        journalMode: Object.values(jmRow)[0] ?? 'unknown',
        pageSize: Object.values(psRow)[0] ?? 0,
        tables: schema,
      }
    } catch (err) {
      return { format: 'sqlite3', error: err instanceof Error ? err.message : String(err) }
    } finally {
      db?.close()
    }
  }

  if (readLen >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const tailLen = Math.min(size, 65536)
    const tail = readChunkAt(filePath, size - tailLen, tailLen)
    let eocdOffset = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (
        tail[i] === 0x50 &&
        tail[i + 1] === 0x4b &&
        tail[i + 2] === 0x05 &&
        tail[i + 3] === 0x06 &&
        i + 22 + tail.readUInt16LE(i + 20) === tail.length
      ) {
        eocdOffset = i
        break
      }
    }
    if (eocdOffset >= 0) {
      const cdSize = tail.readUInt32LE(eocdOffset + 12)
      const cdOffset = tail.readUInt32LE(eocdOffset + 16)
      const totalEntries = tail.readUInt16LE(eocdOffset + 10)
      if (cdOffset < size) {
        const entries: string[] = []
        const cdBuf = readChunkAt(
          filePath,
          cdOffset,
          Math.min(cdSize, size - cdOffset, 1024 * 1024),
        )
        let p = 0
        let workbookFound = false
        let wbMethod = 0
        let wbCompSize = 0
        let wbUncompSize = 0
        let wbLocalOff = 0
        let encryptedEntries = 0
        let hasManifest = false
        let dexCount = 0
        const nativeAbis = new Set<string>()
        let hasResourcesArsc = false
        let resourcesStoredUncompressed = false
        let hasSf = false
        let hasSigBlock = false

        while (p + 46 <= cdBuf.length) {
          if (
            cdBuf[p] !== 0x50 ||
            cdBuf[p + 1] !== 0x4b ||
            cdBuf[p + 2] !== 0x01 ||
            cdBuf[p + 3] !== 0x02
          ) {
            break
          }
          const method = cdBuf.readUInt16LE(p + 10)
          encryptedEntries += cdBuf.readUInt16LE(p + 8) & 1 ? 1 : 0
          const compSize = cdBuf.readUInt32LE(p + 20)
          const uncompSize = cdBuf.readUInt32LE(p + 24)
          const nameLen = cdBuf.readUInt16LE(p + 28)
          const extraLen = cdBuf.readUInt16LE(p + 30)
          const commentLen = cdBuf.readUInt16LE(p + 32)
          const localOff = cdBuf.readUInt32LE(p + 42)
          if (p + 46 + nameLen <= cdBuf.length) {
            const entryName = cdBuf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
            if (entries.length < 30) entries.push(entryName)
            if (entryName === 'xl/workbook.xml') {
              workbookFound = true
              wbMethod = method
              wbCompSize = compSize
              wbUncompSize = uncompSize
              wbLocalOff = localOff
            }
            if (entryName === 'AndroidManifest.xml') hasManifest = true
            if (/^(?:classes\d*\.dex)$/i.test(entryName)) dexCount++
            const abiMatch = entryName.match(/^lib\/([^/]+)\/[^/]+$/)
            if (abiMatch?.[1]) nativeAbis.add(abiMatch[1])
            if (entryName === 'resources.arsc') {
              hasResourcesArsc = true
              resourcesStoredUncompressed = method === 0
            }
            if (/^META-INF\/[^/]+\.SF$/i.test(entryName)) hasSf = true
            if (/^META-INF\/[^/]+\.(?:RSA|DSA|EC)$/i.test(entryName)) hasSigBlock = true
          }
          p += 46 + nameLen + extraLen + commentLen
        }

        const sheets: string[] = []
        if (
          workbookFound &&
          wbCompSize > 0 &&
          wbCompSize <= 2 * 1024 * 1024 &&
          wbUncompSize <= 4 * 1024 * 1024 &&
          wbLocalOff + 30 <= size
        ) {
          try {
            const lhHead = readChunkAt(filePath, wbLocalOff, 30)
            if (
              lhHead.length === 30 &&
              lhHead[0] === 0x50 &&
              lhHead[1] === 0x4b &&
              lhHead[2] === 0x03 &&
              lhHead[3] === 0x04
            ) {
              const dataStart = wbLocalOff + 30 + lhHead.readUInt16LE(26) + lhHead.readUInt16LE(28)
              if (dataStart + wbCompSize <= size) {
                const dataBuf = readChunkAt(filePath, dataStart, wbCompSize)
                const xmlStr = (
                  wbMethod === 8
                    ? inflateRawSync(dataBuf, { maxOutputLength: 4 * 1024 * 1024 })
                    : dataBuf
                ).toString('utf8')
                const sheetRegex = /<sheet\b[^>]*\bname="([^"]+)"/g
                let match = sheetRegex.exec(xmlStr)
                while (match !== null) {
                  if (match[1]) {
                    sheets.push(
                      match[1]
                        .replace(/&amp;/g, '&')
                        .replace(/&lt;/g, '<')
                        .replace(/&gt;/g, '>')
                        .replace(/&quot;/g, '"')
                        .replace(/&apos;/g, "'"),
                    )
                  }
                  match = sheetRegex.exec(xmlStr)
                }
              }
            }
          } catch {}
        }

        const isXlsx = sheets.length > 0 || workbookFound
        if (!isXlsx && (hasManifest || (ext === '.apk' && (dexCount > 0 || hasResourcesArsc)))) {
          return {
            format: 'apk',
            container: 'zip',
            hasManifest,
            dexCount,
            nativeAbis: [...nativeAbis].sort(),
            hasResourcesArsc,
            ...(hasResourcesArsc ? { resourcesStoredUncompressed } : {}),
            v1Signed: hasSf && hasSigBlock,
            ...(encryptedEntries > 0 ? { encryptedEntries } : {}),
            totalEntries,
            sampleEntries: entries,
            sampleEntriesTruncated: totalEntries > entries.length,
          }
        }
        return {
          format: isXlsx ? 'xlsx' : 'zip',
          ...(isXlsx ? { container: 'zip', sheetCount: sheets.length, sheets } : {}),
          totalEntries,
          sampleEntries: entries,
          sampleEntriesTruncated: totalEntries > entries.length,
          ...(encryptedEntries > 0 ? { encryptedEntries } : {}),
        }
      }
    }
    return { format: 'zip' }
  }

  if (ext === '.svg') {
    return inspectSvgHeader(filePath, size)
  }

  return {}
}
