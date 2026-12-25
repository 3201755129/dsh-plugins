/**
 * S4 append-only target encoding handling.
 *
 * Existing target bytes are always preserved exactly; only the proposed
 * append is encoded. UTF-8 (with/without BOM) and UTF-16LE/BE are supported.
 * For other encodings (for example legacy GBK), pure-ASCII appends are safe
 * because those encodings are ASCII-compatible; non-ASCII appends fail closed
 * rather than risk mojibake. No shell/transcoding subprocess is used.
 */

function utf8DecodeFatal(bytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

/**
 * @param {Buffer} bytes
 * @returns {{name: string, label: string, bomLength: number, text?: string}}
 */
export function detectEncoding(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    try {
      return { name: 'utf-8-bom', label: 'UTF-8 (BOM)', bomLength: 3, text: utf8DecodeFatal(buf.subarray(3)) }
    } catch {
      return { name: 'unknown', label: '无效 UTF-8 BOM/内容', bomLength: 0 }
    }
  }
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    try {
      return { name: 'utf-16le', label: 'UTF-16LE', bomLength: 2, text: new TextDecoder('utf-16le', { fatal: true }).decode(buf.subarray(2)) }
    } catch {
      return { name: 'unknown', label: '无效 UTF-16LE', bomLength: 0 }
    }
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    try {
      return { name: 'utf-16be', label: 'UTF-16BE', bomLength: 2, text: new TextDecoder('utf-16be', { fatal: true }).decode(buf.subarray(2)) }
    } catch {
      return { name: 'unknown', label: '无效 UTF-16BE', bomLength: 0 }
    }
  }
  try {
    return { name: 'utf-8', label: 'UTF-8', bomLength: 0, text: utf8DecodeFatal(buf) }
  } catch {
    return { name: 'unknown', label: '非 UTF-8/UTF-16（可能是 GBK/ANSI 等）', bomLength: 0 }
  }
}

function isAscii(text) {
  return /^[\x00-\x7F]*$/.test(text)
}

function encodeText(text, name) {
  if (name === 'utf-16le') return Buffer.from(text, 'utf16le')
  if (name === 'utf-16be') {
    const bytes = Buffer.from(text, 'utf16le')
    if (bytes.length % 2 !== 0) throw new Error('odd UTF-16 length')
    return bytes.swap16()
  }
  return Buffer.from(text, 'utf8')
}

function chooseEol(text) {
  const hasCrlf = text.includes('\r\n')
  const bareLf = text.replace(/\r\n/g, '').includes('\n')
  return hasCrlf && !bareLf ? '\r\n' : '\n'
}

/**
 * Build the new target bytes by appending `content` (append-only, no replace).
 * @returns {{ok: true, newBytes: Buffer, encoding: string, encodingLabel: string, eol: string, addedLeadingNewline: boolean, appendedBytes: number} | {ok: false, code: string, message: string}}
 */
export function buildAppendBytes(oldBytes, content) {
  const oldBuf = Buffer.isBuffer(oldBytes) ? oldBytes : Buffer.from(oldBytes ?? '')
  if (typeof content !== 'string' || content.trim() === '') {
    return { ok: false, code: 'EMPTY_CONTENT', message: '提案变更内容为空，拒绝应用。' }
  }
  if (content.length > 500000) {
    return { ok: false, code: 'CONTENT_TOO_LARGE', message: '提案变更内容超过 500,000 字符上限，拒绝应用。' }
  }
  const normalizedBase = content.replace(/\u0000/g, '').replace(/\r\n?/g, '\n')
  const detected = detectEncoding(oldBuf)

  let eol
  let text
  if (detected.name === 'unknown') {
    if (!isAscii(normalizedBase)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_ENCODING',
        message: `目标文件为${detected.label}；为避免乱码，未自动改写。请先转换为 UTF-8（保留备份），或人工应用该提案。`,
      }
    }
    const sourceText = oldBuf.toString('latin1')
    eol = sourceText.includes('\r\n') ? '\r\n' : '\n'
    text = null
  } else {
    text = detected.text
    eol = chooseEol(text)
  }

  let normalized = normalizedBase
  if (!normalized.endsWith('\n')) normalized += '\n'
  normalized = normalized.replace(/\n/g, eol)

  let addedLeadingNewline = false
  let piece = normalized
  if (text !== null) {
    if (text.length > 0 && !text.endsWith('\n') && !text.endsWith('\r')) {
      addedLeadingNewline = true
      piece = eol + piece
    }
  } else {
    const endsLf = oldBuf.length > 0 && oldBuf[oldBuf.length - 1] === 0x0A
    if (oldBuf.length > 0 && !endsLf) {
      addedLeadingNewline = true
      piece = eol + piece
    }
  }

  let appended
  if (detected.name === 'unknown') appended = Buffer.from(piece, 'ascii')
  else appended = encodeText(piece, detected.name)
  const newBytes = Buffer.concat([oldBuf, appended])
  return {
    ok: true,
    newBytes,
    encoding: detected.name,
    encodingLabel: detected.label,
    eol: eol === '\r\n' ? 'CRLF' : 'LF',
    addedLeadingNewline,
    appendedBytes: appended.length,
  }
}
