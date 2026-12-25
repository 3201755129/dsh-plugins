import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

/**
 * Write one file atomically inside an existing directory: temp file in the same
 * directory, fsync, then rename. A failed rename removes the temp file and
 * leaves the previous target untouched.
 */
export function atomicWriteFile(target, data, { encoding = 'utf8', mode = 0o600 } = {}) {
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  let fd
  try {
    fd = openSync(temp, 'wx', mode)
    if (typeof data === 'string') writeSync(fd, data, null, encoding)
    else writeSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, target)
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* best effort */ }
    }
    try { unlinkSync(temp) } catch { /* temp may not exist */ }
    throw error
  }
}

/** Append one complete line to an audit-style file, with a best-effort fsync. */
export function appendLineDurable(target, line, { encoding = 'utf8' } = {}) {
  mkdirSync(dirname(target), { recursive: true })
  const fd = openSync(target, 'a', 0o600)
  try {
    writeSync(fd, line.endsWith('\n') ? line : `${line}\n`, null, encoding)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
