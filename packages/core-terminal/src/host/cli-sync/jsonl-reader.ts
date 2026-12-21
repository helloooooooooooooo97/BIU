import { open, stat } from 'node:fs/promises'
import type { IncrementalJsonlResult, JsonlCursor } from './types.ts'

const MAX_READ_BYTES = 32 * 1024 * 1024

export async function readIncrementalJsonl(
  path: string,
  cursor: JsonlCursor,
  opts?: { endOffset?: number },
): Promise<IncrementalJsonlResult> {
  let st
  try {
    st = await stat(path)
  } catch {
    return { lines: [], cursor: { ...cursor }, reset: false, exists: false }
  }
  let offset = Math.max(0, cursor.byteOffset)
  let reset = false
  if (st.size < offset || (cursor.ino !== undefined && st.ino !== 0 && st.ino !== cursor.ino)) {
    offset = 0
    reset = true
  }
  const ino = st.ino || cursor.ino
  const limit = typeof opts?.endOffset === 'number' ? Math.min(st.size, opts.endOffset) : st.size
  const want = Math.min(Math.max(0, limit - offset), MAX_READ_BYTES)
  if (want <= 0) {
    return { lines: [], cursor: { byteOffset: offset, ...(ino !== undefined ? { ino } : {}) }, reset, exists: true }
  }
  const buf = Buffer.alloc(want)
  const fh = await open(path, 'r')
  let got = 0
  try {
    while (got < want) {
      const { bytesRead } = await fh.read(buf, got, want - got, offset + got)
      if (bytesRead <= 0) break
      got += bytesRead
    }
  } finally {
    await fh.close()
  }
  const lastNl = buf.subarray(0, got).lastIndexOf(0x0a)
  if (lastNl < 0) {
    return { lines: [], cursor: { byteOffset: offset, ...(ino !== undefined ? { ino } : {}) }, reset, exists: true }
  }
  const text = buf.subarray(0, lastNl + 1).toString('utf8')
  const lines = text
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim().length > 0)
  return {
    lines,
    cursor: { byteOffset: offset + lastNl + 1, ...(ino !== undefined ? { ino } : {}) },
    reset,
    exists: true,
  }
}
