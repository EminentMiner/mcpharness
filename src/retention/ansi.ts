/**
 * ANSI sanitization and HTML escaping utilities.
 */

const CLIXML_MARKER_RE = /#< CLIXML\r?\n?/g
const CLIXML_WRAPPER_RE = /<\/?Objs\b[^>]*>/g
const CLIXML_DROP_OPEN_RE = /<Obj\b[^>]*\bS="(?:progress|information)"[^>]*>/g
const CLIXML_OBJ_TAG_RE = /<Obj\b[^>]*?(\/?)>|<\/Obj>/g

/**
 * Remove top-level <Obj S="progress|information"> records, nesting-aware (they contain nested <Obj>).
 * Progress is noise; information records duplicate Write-Host text PowerShell already printed to stdout.
 */
function dropClixmlRecords(text: string): string {
  let out = ''
  let pos = 0
  CLIXML_DROP_OPEN_RE.lastIndex = 0
  for (let m = CLIXML_DROP_OPEN_RE.exec(text); m; m = CLIXML_DROP_OPEN_RE.exec(text)) {
    out += text.slice(pos, m.index)
    let depth = 1
    let end = text.length
    CLIXML_OBJ_TAG_RE.lastIndex = m.index + m[0].length
    for (let t = CLIXML_OBJ_TAG_RE.exec(text); t; t = CLIXML_OBJ_TAG_RE.exec(text)) {
      if (t[0].startsWith('</')) depth--
      else if (t[1] !== '/') depth++
      if (depth === 0) {
        end = CLIXML_OBJ_TAG_RE.lastIndex
        break
      }
    }
    pos = end
    CLIXML_DROP_OPEN_RE.lastIndex = end
  }
  return out + text.slice(pos)
}
const CLIXML_STREAM_RE = /<S S="(Error|Warning|Verbose|Debug|Information)">([\s\S]*?)<\/S>/g
const CLIXML_PREFIX = new Map([
  ['Error', ''],
  ['Warning', 'WARNING: '],
  ['Verbose', 'VERBOSE: '],
  ['Debug', 'DEBUG: '],
  ['Information', 'INFO: '],
])
const XML_ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
])

function decodeClixmlText(raw: string): string {
  return raw
    .replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g, (match, ent: string) => {
      const named = XML_ENTITIES.get(ent)
      if (named !== undefined) return named
      const code = ent.startsWith('#x') ? Number.parseInt(ent.slice(2), 16) : Number(ent.slice(1))
      return code <= 0x10ffff ? String.fromCodePoint(code) : match
    })
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_m, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
}

/**
 * Convert PowerShell CLIXML (`#< CLIXML` + `<Objs>`, written to the error/warning/verbose
 * streams) into plain text. Marker and wrapper tags are removed, progress and information records are dropped,
 * and each stream element becomes its text in place, so stdout interleaved between CLIXML
 * chunks keeps its position.
 * ponytail: regex-based, not a CLIXML deserializer. Ceiling: stdout landing inside a single
 * <S> element splits it and leaves raw tags; progress/information records are dropped nesting-aware; the rest is not
 * handled. Upgrade to real XML parsing if either shows up in practice.
 */
export function stripClixml(text: string): string {
  if (!text.includes('#< CLIXML') && !/<Objs? (?:Version|S)="/.test(text)) return text
  return dropClixmlRecords(text.replace(CLIXML_MARKER_RE, ''))
    .replace(CLIXML_WRAPPER_RE, '')
    .replace(CLIXML_STREAM_RE, (_m, stream: string, body: string) => {
      const line = `${CLIXML_PREFIX.get(stream) ?? ''}${decodeClixmlText(body)}`
      return line.endsWith('\n') ? line : `${line}\n`
    })
}

/**
 * Strip dangerous ANSI escape sequences, C1 controls, and non-printable control characters,
 * while preserving harmless SGR styling (\x1b[...m), newlines, tabs, and carriage returns.
 * Also converts PowerShell CLIXML error streams to plain text first (see stripClixml), so every
 * model-facing job output path gets both fixes.
 */
export function stripDangerousAnsi(input: string): string {
  const text = stripClixml(input)
  let cleaned = ''
  let i = 0
  while (i < text.length) {
    const code = text.charCodeAt(i)

    if (code === 27 || (code >= 128 && code <= 159)) {
      const isC1 = code >= 128 && code <= 159
      i++
      let nextChar = ''
      if (!isC1 && i < text.length) {
        nextChar = text.charAt(i)
        i++
      }

      if (nextChar === ']' || (isC1 && code === 157)) {
        while (i < text.length) {
          const c = text.charCodeAt(i)
          if (c === 7) {
            i++
            break
          }
          if (c === 27 && i + 1 < text.length && text.charCodeAt(i + 1) === 92) {
            i += 2
            break
          }
          if (c === 156) {
            i++
            break
          }
          i++
        }
        continue
      }

      if (
        nextChar === 'P' ||
        nextChar === '_' ||
        nextChar === '^' ||
        nextChar === 'X' ||
        (isC1 && (code === 144 || code === 158 || code === 159 || code === 152))
      ) {
        while (i < text.length) {
          const c = text.charCodeAt(i)
          if (c === 7) {
            i++
            break
          }
          if (c === 27 && i + 1 < text.length && text.charCodeAt(i + 1) === 92) {
            i += 2
            break
          }
          if (c === 156) {
            i++
            break
          }
          i++
        }
        continue
      }

      if (nextChar === '[' || (isC1 && code === 155)) {
        const startCsi = i
        let finalChar = ''
        while (i < text.length) {
          const c = text.charCodeAt(i)
          if (c >= 64 && c <= 126) {
            finalChar = text.charAt(i)
            i++
            break
          }
          i++
        }
        if (finalChar === 'm') {
          cleaned += `\x1b[${text.slice(startCsi, i)}`
        }
        continue
      }

      if (
        nextChar === '(' ||
        nextChar === ')' ||
        nextChar === '#' ||
        nextChar === '%' ||
        nextChar === "'"
      ) {
        if (i < text.length) i++
        continue
      }
      if (nextChar === 'c') {
        continue
      }

      continue
    }

    if (code === 9 || code === 10 || code === 13) {
      cleaned += text[i]
      i++
      continue
    }

    if (code >= 32 && code !== 127) {
      cleaned += text[i]
      i++
      continue
    }

    i++
  }

  return cleaned
}

/**
 * Escape special HTML characters to prevent injection.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Consume a chunk of text while collapsing standalone `\r` frames per line and carrying any
 * incomplete trailing line to the next chunk.
 */
export function consumeCrText(
  pendingLine: string,
  rawText: string,
): { readonly processed: string; readonly pendingLine: string } {
  const combined = pendingLine + rawText
  let processed = ''
  let i = 0
  let currentLine = ''

  while (i < combined.length) {
    const code = combined.charCodeAt(i)
    if (code === 13) {
      if (i + 1 < combined.length && combined.charCodeAt(i + 1) === 10) {
        processed += `${collapseLineCarriageReturns(currentLine)}\r\n`
        currentLine = ''
        i += 2
      } else {
        currentLine += '\r'
        i++
      }
    } else if (code === 10) {
      processed += `${collapseLineCarriageReturns(currentLine)}\n`
      currentLine = ''
      i++
    } else {
      currentLine += combined[i]
      i++
    }
  }

  return { processed, pendingLine: currentLine }
}

/**
 * Collapse standalone carriage returns (\r not followed by \n) line by line,
 * keeping \r\n line breaks intact.
 */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes('\r')) return text
  const { processed, pendingLine } = consumeCrText('', text)
  return pendingLine.length > 0 ? processed + collapseLineCarriageReturns(pendingLine) : processed
}

export function collapseLineCarriageReturns(line: string): string {
  if (!line.includes('\r')) return line
  const segments = line.split('\r')
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]
    if (seg !== undefined && seg.length > 0) return seg
  }
  return ''
}
