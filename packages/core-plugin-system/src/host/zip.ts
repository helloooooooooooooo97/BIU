import { inflateRaw } from 'node:zlib'
import { zip, type ZipOptions, type Zippable } from 'fflate'

export type ZipEntry = { path: string; data: Buffer }

const ZIP_OPTIONS: ZipOptions = { level: 6, mtime: new Date(1980, 0, 1, 0, 0, 0) }
const MAX_ZIP_ENTRIES = 256
const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024
const ZIP_BOMB_MIN_ENTRY_BYTES = 1024 * 1024
const MAX_ZIP_COMPRESSION_RATIO = 200

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

const toBuffer = (u8: Uint8Array) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength)

/** 异步构造标准 ZIP 归档（UTF-8 + Deflate，fflate 异步压缩）。 */
export function buildZipArchiveAsync(entries: ZipEntry[]): Promise<Buffer> {
  const files = Object.create(null) as Zippable
  for (const entry of entries) {
    const cleanPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (cleanPath) files[cleanPath] = entry.data
  }
  return new Promise<Buffer>((resolve, reject) => {
    zip(files, ZIP_OPTIONS, (err, zipped) => (err ? reject(err) : resolve(toBuffer(zipped))))
  })
}

function normalizeAndValidateZipPath(rawName: string): string | null {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/')
  if (!normalized || normalized.endsWith('/')) return null
  if (normalized.startsWith('/') || normalized.includes('\0') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`ZIP 包含非法路径：${rawName}`)
  }
  const segs = normalized.split('/')
  if (segs.some((s) => !s || s === '.' || s === '..')) {
    throw new Error(`ZIP 包含非法路径：${rawName}`)
  }
  if (segs.includes('__MACOSX') || segs[segs.length - 1] === '.DS_Store') return null
  return normalized
}

interface ParsedCdEntry {
  rawName: string
  path: string
  compression: number
  compressedSize: number
  originalSize: number
  dataStart: number
  dataEnd: number
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 22 - 65535)
  for (let off = buf.length - 22; off >= minOffset; off -= 1) {
    if (buf.readUInt32LE(off) !== EOCD_SIG) continue
    const commentLen = buf.readUInt16LE(off + 20)
    if (off + 22 + commentLen === buf.length) return off
  }
  return -1
}

function inflateRawBoundedAsync(compressed: Buffer, maxOutputLength: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    inflateRaw(compressed, { maxOutputLength: Math.max(1, maxOutputLength) }, (err, result) => {
      if (err) reject(err)
      else resolve(result)
    })
  })
}

/** 异步解析标准 ZIP 归档（Store=0 / Deflate=8，含路径遍历、条目上限、重叠检测与有界流式防炸弹解压）。 */
export async function parseZipArchiveAsync(buf: Buffer): Promise<ZipEntry[]> {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('无效的 ZIP 文件')

  const eocdOff = findEocdOffset(buf)
  if (eocdOff < 0) throw new Error('无效的 ZIP 文件')

  const diskNum = buf.readUInt16LE(eocdOff + 4)
  const cdDiskNum = buf.readUInt16LE(eocdOff + 6)
  const diskEntries = buf.readUInt16LE(eocdOff + 8)
  const totalEntries = buf.readUInt16LE(eocdOff + 10)
  const cdSize = buf.readUInt32LE(eocdOff + 12)
  const cdOffset = buf.readUInt32LE(eocdOff + 16)

  if (
    diskNum !== 0 ||
    cdDiskNum !== 0 ||
    diskEntries !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > eocdOff
  ) {
    throw new Error('无效的 ZIP 文件')
  }

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 文件过多（上限 ${MAX_ZIP_ENTRIES} 个）`)
  }

  const parsedEntries: ParsedCdEntry[] = []
  const seenNames = new Set<string>()
  let pos = cdOffset
  const cdEnd = cdOffset + cdSize
  let seenEntries = 0
  let totalDeclaredUncompressed = 0

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== CD_SIG) {
      throw new Error('无效的 ZIP 文件')
    }
    const flags = buf.readUInt16LE(pos + 8)
    const compression = buf.readUInt16LE(pos + 10)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const originalSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)
    const nextPos = pos + 46 + nameLen + extraLen + commentLen
    if (nextPos > cdEnd) {
      throw new Error('无效的 ZIP 文件')
    }

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos = nextPos

    if (++seenEntries > MAX_ZIP_ENTRIES) {
      throw new Error(`ZIP 文件过多（上限 ${MAX_ZIP_ENTRIES} 个）`)
    }
    const path = normalizeAndValidateZipPath(rawName)
    if (!path) continue

    if ((flags & 1) !== 0) {
      throw new Error(`不支持加密的 ZIP 文件：${path}`)
    }
    if (compression !== 0 && compression !== 8) {
      throw new Error(`不支持的 ZIP 压缩方式 (${compression})：${path}`)
    }
    if (originalSize > 0 && compressedSize === 0) {
      throw new Error(`ZIP 压缩比异常（疑似解压炸弹）：${path}`)
    }
    if (
      originalSize >= ZIP_BOMB_MIN_ENTRY_BYTES &&
      compressedSize > 0 &&
      originalSize / compressedSize > MAX_ZIP_COMPRESSION_RATIO
    ) {
      throw new Error(`ZIP 压缩比超限（上限 ${MAX_ZIP_COMPRESSION_RATIO}x）：${path}`)
    }
    totalDeclaredUncompressed += originalSize
    if (totalDeclaredUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
    }

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new Error('无效的 ZIP 文件')
    }
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new Error('无效的 ZIP 文件')
    }

    if (seenNames.has(rawName)) {
      throw new Error(`ZIP 包含重复条目：${path}`)
    }
    seenNames.add(rawName)
    parsedEntries.push({
      rawName,
      path,
      compression,
      compressedSize,
      originalSize,
      dataStart,
      dataEnd,
    })
  }

  // Reject overlapping compressed payload ranges (blocks overlap-style zip bombs before inflating).
  const nonEmptyByOffset = parsedEntries
    .filter((entry) => entry.compressedSize > 0)
    .sort((a, b) => a.dataStart - b.dataStart)
  for (let i = 1; i < nonEmptyByOffset.length; i += 1) {
    const prev = nonEmptyByOffset[i - 1]!
    const cur = nonEmptyByOffset[i]!
    if (prev.dataEnd > cur.dataStart) {
      throw new Error(`ZIP 包含重叠条目（疑似解压炸弹）：${cur.path}`)
    }
  }

  if (parsedEntries.length === 0) return []

  const out: ZipEntry[] = []
  let actualTotalBytes = 0

  for (const entry of parsedEntries) {
    const remainingBudget = MAX_ZIP_TOTAL_BYTES - actualTotalBytes
    if (entry.originalSize > remainingBudget) {
      throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
    }

    const slice = buf.subarray(entry.dataStart, entry.dataEnd)
    let raw: Buffer
    if (entry.compression === 0) {
      if (slice.byteLength !== entry.originalSize) {
        throw new Error(`ZIP 解压长度校验失败：${entry.path}`)
      }
      raw = Buffer.from(slice)
    } else {
      const ratioMaxBytes =
        entry.compressedSize === 0
          ? 0
          : Math.max(ZIP_BOMB_MIN_ENTRY_BYTES - 1, Math.floor(entry.compressedSize * MAX_ZIP_COMPRESSION_RATIO))
      const hardCap = Math.min(remainingBudget, ratioMaxBytes, entry.originalSize)
      try {
        // Off-main-thread libuv inflateRaw with strict C++ maxOutputLength: immediately aborts
        // spoofed-header zip bombs without decompressing unbounded zero streams.
        raw = await inflateRawBoundedAsync(slice, Math.max(1, hardCap))
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          if (hardCap === ratioMaxBytes && ratioMaxBytes < entry.originalSize) {
            throw new Error(`ZIP 压缩比超限（上限 ${MAX_ZIP_COMPRESSION_RATIO}x）：${entry.path}`)
          }
          if (hardCap === remainingBudget && remainingBudget < entry.originalSize) {
            throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
          }
          throw new Error(`ZIP 解压长度校验失败：${entry.path}`)
        }
        throw new Error('无效的 ZIP 文件', { cause: err })
      }
    }

    if (raw.byteLength !== entry.originalSize) {
      throw new Error(`ZIP 解压长度校验失败：${entry.path}`)
    }
    if (
      raw.byteLength >= ZIP_BOMB_MIN_ENTRY_BYTES &&
      entry.compressedSize > 0 &&
      raw.byteLength / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO
    ) {
      throw new Error(`ZIP 压缩比超限（上限 ${MAX_ZIP_COMPRESSION_RATIO}x）：${entry.path}`)
    }
    actualTotalBytes += raw.byteLength
    if (actualTotalBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
    }
    out.push({ path: entry.path, data: raw })
  }

  return out
}
