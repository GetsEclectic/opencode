import { inflateSync } from "node:zlib"

const MAX_INFLATE_BYTES = 8 * 1024 * 1024

/**
 * Pure-TS bounded text extractor for PDF byte buffers (uncompressed and FlateDecode streams).
 * Designed for read-only web fetches so PDF documentation/manuals return readable text instead
 * of failing with unsupported content type, with zero external binary dependencies.
 */
export function extractTextFromPDF(bytes: Uint8Array, maxOutputBytes = 5 * 1024 * 1024): string {
  if (bytes.byteLength < 5) return ""
  const headerSlice = Buffer.from(bytes.subarray(0, Math.min(1024, bytes.byteLength))).toString("latin1")
  if (!headerSlice.includes("%PDF-")) return ""

  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const raw = buf.toString("latin1")
  const chunks: string[] = []
  let emittedBytes = 0

  const append = (piece: string) => {
    if (!piece || emittedBytes >= maxOutputBytes) return
    const remaining = maxOutputBytes - emittedBytes
    const slice = Buffer.byteLength(piece) <= remaining ? piece : piece.slice(0, remaining)
    chunks.push(slice)
    emittedBytes += Buffer.byteLength(slice)
  }

  // Extract content from each stream ... endstream object.
  let pos = 0
  let foundStream = false
  while (pos < raw.length && emittedBytes < maxOutputBytes) {
    const streamIdx = raw.indexOf("stream", pos)
    if (streamIdx === -1) break
    let dataStart = streamIdx + 6
    if (raw[dataStart] === "\r" && raw[dataStart + 1] === "\n") dataStart += 2
    else if (raw[dataStart] === "\n" || raw[dataStart] === "\r") dataStart += 1
    else {
      pos = dataStart
      continue
    }
    const endIdx = raw.indexOf("endstream", dataStart)
    if (endIdx === -1) break
    foundStream = true

    const dictStart = Math.max(0, streamIdx - 512)
    const dictSlice = raw.slice(dictStart, streamIdx)
    const isFlate = /\/FlateDecode\b/.test(dictSlice)
    const isImage = /\/Subtype\s*\/Image\b/.test(dictSlice)

    if (!isImage && endIdx > dataStart) {
      let content: string | undefined
      if (isFlate) {
        let trimEnd = endIdx
        while (trimEnd > dataStart && (buf[trimEnd - 1] === 0x0a || buf[trimEnd - 1] === 0x0d)) trimEnd--
        try {
          const inflated = inflateSync(buf.subarray(dataStart, trimEnd), { maxOutputLength: MAX_INFLATE_BYTES })
          content = inflated.toString("latin1")
        } catch {
          content = undefined
        }
      } else {
        content = raw.slice(dataStart, endIdx)
      }
      if (content) {
        const text = extractTextFromContentStream(content)
        if (text) append((chunks.length > 0 ? "\n" : "") + text)
      }
    }
    pos = endIdx + 9
  }

  // Fallback for minimal uncompressed PDFs with bare BT...ET blocks outside streams.
  if (!foundStream) {
    const text = extractTextFromContentStream(raw)
    if (text) append(text)
  }

  return chunks
    .join("")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function extractTextFromContentStream(stream: string): string {
  if (!stream.includes("Tj") && !stream.includes("TJ") && !stream.includes("'") && !stream.includes('"')) return ""
  const out: string[] = []
  let i = 0
  const n = stream.length
  const tokens: Array<{ kind: "str" | "arr" | "op"; value: string }> = []

  while (i < n) {
    const ch = stream[i]!
    if (ch <= " ") {
      i++
      continue
    }
    if (ch === "%") {
      const nl = stream.indexOf("\n", i)
      i = nl === -1 ? n : nl + 1
      continue
    }
    if (ch === "(") {
      const parsed = readLiteralString(stream, i)
      tokens.push({ kind: "str", value: parsed.text })
      i = parsed.next
      continue
    }
    if (ch === "<" && stream[i + 1] !== "<") {
      const end = stream.indexOf(">", i + 1)
      if (end === -1) break
      tokens.push({ kind: "str", value: decodeHexString(stream.slice(i + 1, end)) })
      i = end + 1
      continue
    }
    if (ch === "[") {
      const parsed = readArray(stream, i)
      tokens.push({ kind: "arr", value: parsed.text })
      i = parsed.next
      continue
    }
    if (ch === "<" && stream[i + 1] === "<") {
      i += 2
      continue
    }
    if (ch === ">" && stream[i + 1] === ">") {
      i += 2
      continue
    }
    // Read word/number/operator token
    let j = i
    while (j < n && stream[j]! > " " && !"()<>[]{}/%".includes(stream[j]!)) j++
    if (j === i) {
      i++
      continue
    }
    const word = stream.slice(i, j)
    if (word === "Tj" || word === "'" || word === '"') {
      const prev = tokens.pop()
      if (prev && prev.kind === "str" && prev.value) {
        if (word === "'" || word === '"') out.push("\n")
        out.push(prev.value)
      }
      tokens.length = 0
    } else if (word === "TJ") {
      const prev = tokens.pop()
      if (prev && (prev.kind === "arr" || prev.kind === "str") && prev.value) out.push(prev.value)
      tokens.length = 0
    } else if (word === "T*" || word === "Td" || word === "TD" || word === "Tm" || word === "ET") {
      if (out.length > 0 && !out[out.length - 1]!.endsWith("\n")) out.push("\n")
      tokens.length = 0
    } else if (word === "BT") {
      tokens.length = 0
    }
    i = j
  }
  return out.join("").trim()
}

function readLiteralString(s: string, start: number): { text: string; next: number } {
  let i = start + 1
  let depth = 1
  const bytes: number[] = []
  while (i < s.length && depth > 0) {
    const ch = s[i]!
    if (ch === "\\") {
      const next = s[i + 1]
      if (next === undefined) break
      if (next === "\n") {
        i += 2
        continue
      }
      if (next === "\r") {
        i += s[i + 2] === "\n" ? 3 : 2
        continue
      }
      if (next >= "0" && next <= "7") {
        let oct = next
        let k = i + 2
        while (k < s.length && oct.length < 3 && s[k]! >= "0" && s[k]! <= "7") {
          oct += s[k]!
          k++
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff)
        i = k
        continue
      }
      const esc: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, "(": 40, ")": 41, "\\": 92 }
      bytes.push(esc[next] ?? next.charCodeAt(0))
      i += 2
      continue
    }
    if (ch === "(") {
      depth++
      bytes.push(40)
    } else if (ch === ")") {
      depth--
      if (depth > 0) bytes.push(41)
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff)
    }
    i++
  }
  return { text: decodePdfBytes(Uint8Array.from(bytes)), next: i }
}

function decodeHexString(hexRaw: string): string {
  const clean = hexRaw.replace(/\s+/g, "")
  if (!clean) return ""
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean
  const bytes = new Uint8Array(padded.length / 2)
  for (let i = 0; i < padded.length; i += 2) {
    const val = Number.parseInt(padded.slice(i, i + 2), 16)
    bytes[i / 2] = Number.isNaN(val) ? 32 : val
  }
  return decodePdfBytes(bytes)
}

function decodePdfBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let text = ""
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      text += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!)
    }
    return text
  }
  return Buffer.from(bytes).toString("latin1")
}

function readArray(s: string, start: number): { text: string; next: number } {
  let i = start + 1
  const parts: string[] = []
  while (i < s.length && s[i] !== "]") {
    const ch = s[i]!
    if (ch <= " ") {
      i++
      continue
    }
    if (ch === "(") {
      const parsed = readLiteralString(s, i)
      parts.push(parsed.text)
      i = parsed.next
      continue
    }
    if (ch === "<" && s[i + 1] !== "<") {
      const end = s.indexOf(">", i + 1)
      if (end === -1) break
      parts.push(decodeHexString(s.slice(i + 1, end)))
      i = end + 1
      continue
    }
    let j = i
    while (j < s.length && s[j]! > " " && !"()<>[]".includes(s[j]!)) j++
    if (j === i) {
      i++
      continue
    }
    const num = Number.parseFloat(s.slice(i, j))
    if (!Number.isNaN(num) && num <= -120 && parts.length > 0 && !parts[parts.length - 1]!.endsWith(" ")) {
      parts.push(" ")
    }
    i = j
  }
  return { text: parts.join(""), next: i < s.length ? i + 1 : i }
}
