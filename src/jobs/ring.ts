/**
 * Bounded output ring for jobs: chunks at absolute byte offsets,
 * head eviction that never moves an assigned offset, and non-consuming reads
 * from any offset.
 * @module mcph/jobs/ring
 */

export type JobChannel = 'stdout' | 'stderr'

export interface JobChunk {
  readonly at: number
  readonly text: string
  readonly channel?: JobChannel
  readonly gapBefore?: true
}

export interface JobAppendOptions {
  readonly channel?: JobChannel
  readonly gapBefore?: true
}

export interface JobOutputRead {
  readonly chunks: readonly JobChunk[]
  readonly next: number
  readonly lossy: boolean
}

interface RingChunk {
  at: number
  text: string
  bytes: number
  channel?: JobChannel
  gapBefore?: true
}

/**
 * The UTF-8-safe tail of `text` no longer than `maxBytes`.
 */
function utf8Tail(text: string, maxBytes: number): { text: string; bytes: number } {
  const raw = Buffer.from(text, 'utf8')
  let start = raw.length - maxBytes
  while (start < raw.length && ((raw[start] as number) & 0xc0) === 0x80) {
    start += 1
  }
  const tail = raw.subarray(start)
  return { text: tail.toString('utf8'), bytes: tail.length }
}

export class OutputRing {
  private readonly chunks: RingChunk[] = []
  retainedBytes = 0
  total = 0
  earliest = 0

  append(text: string, options: JobAppendOptions | undefined, cap: number): boolean {
    if (text.length === 0) return false
    const bytes = Buffer.byteLength(text, 'utf8')
    this.chunks.push({
      at: this.total,
      text,
      bytes,
      ...(options?.channel !== undefined ? { channel: options.channel } : {}),
      ...(options?.gapBefore !== undefined ? { gapBefore: options.gapBefore } : {}),
    })
    this.total += bytes
    this.retainedBytes += bytes
    this.trim(cap)
    return true
  }

  trim(cap: number): void {
    while (this.retainedBytes > cap && this.chunks.length > 1) {
      const dropped = this.chunks.shift()
      if (dropped === undefined) break
      this.retainedBytes -= dropped.bytes
    }
    const single = this.chunks.length === 1 ? this.chunks[0] : undefined
    if (single !== undefined && single.bytes > cap) {
      const tail = utf8Tail(single.text, cap)
      single.at += single.bytes - tail.bytes
      single.text = tail.text
      single.bytes = tail.bytes
      single.gapBefore = true
      this.retainedBytes = tail.bytes
    }
    this.earliest = this.chunks[0]?.at ?? this.total
  }

  readFrom(from: number): JobOutputRead {
    const chunks: JobChunk[] = []
    for (const chunk of this.chunks) {
      if (chunk.at + chunk.bytes <= from) continue
      chunks.push({
        at: chunk.at,
        text: chunk.text,
        ...(chunk.channel !== undefined ? { channel: chunk.channel } : {}),
        ...(chunk.gapBefore !== undefined ? { gapBefore: chunk.gapBefore } : {}),
      })
    }
    return { chunks, next: this.total, lossy: from < this.earliest }
  }
}
