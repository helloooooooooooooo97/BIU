import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { deflateRaw, deflateRawSync, inflateRaw, inflateRawSync } from 'node:zlib'

const deflateRawAsync = promisify(deflateRaw) as (buf: Buffer) => Promise<Buffer>
const inflateRawAsync = promisify(inflateRaw) as (
  buf: Buffer,
  options?: { maxOutputLength?: number },
) => Promise<Buffer>
const nativeCrc32 = (zlib as unknown as { crc32?: (data: Buffer | Uint8Array) => number }).crc32

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  if (typeof nativeCrc32 === 'function') return nativeCrc32(buf) >>> 0
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

export type ZipEntry = {
  path: string
  data: Buffer
}

/** 构造标准无第三方依赖的 ZIP 归档（UTF-8 文件名 + Deflate 压缩）。 */
export function buildZipArchive(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const cleanPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanPath) continue
    const nameBuf = Buffer.from(cleanPath, 'utf8')
    const raw = entry.data
    const deflated = deflateRawSync(raw)
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    const crc = crc32(raw)

    // Local file header (30 bytes + name)
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10) // mod time
    local.writeUInt16LE(0x21, 12) // mod date (1980-01-01)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28) // extra length
    nameBuf.copy(local, 30)

    locals.push(local, body)

    // Central directory header (46 bytes + name)
    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(0x0800, 8) // UTF-8 flag
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra length
    central.writeUInt16LE(0, 32) // comment length
    central.writeUInt16LE(0, 34) // disk number
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0, 38) // external attrs
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)

    centrals.push(central)
    offset += local.length + body.length
  }

  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(centrals.length, 8)
  eocd.writeUInt16LE(centrals.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, centralBuf, eocd])
}

/** 异步构造 ZIP 归档：把 Deflate 压缩卸载到 libuv 线程池，避免打包插件阻塞事件循环。 */
export async function buildZipArchiveAsync(entries: ZipEntry[]): Promise<Buffer> {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const cleanPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanPath) continue
    const nameBuf = Buffer.from(cleanPath, 'utf8')
    const raw = entry.data
    const deflated = await deflateRawAsync(raw)
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    const crc = crc32(raw)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)

    locals.push(local, body)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)

    centrals.push(central)
    offset += local.length + body.length
  }

  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(centrals.length, 8)
  eocd.writeUInt16LE(centrals.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, centralBuf, eocd])
}

const MAX_ZIP_ENTRIES = 256
const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024

/** 解析标准 ZIP 归档（支持 Store=0 与 Deflate=8，带路径遍历与解压炸弹防护）。 */
export function parseZipArchive(buf: Buffer): ZipEntry[] {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('无效的 ZIP 文件')
  }
  // 从末尾向前查找 End of Central Directory (0x06054b50)
  const minPos = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 文件（缺少目录尾）')

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const centralSize = buf.readUInt32LE(eocdOffset + 12)
  const centralOffset = buf.readUInt32LE(eocdOffset + 16)
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 文件过多（上限 ${MAX_ZIP_ENTRIES} 个）`)
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('无效的 ZIP 中央目录')
  }

  const out: ZipEntry[] = []
  let pos = centralOffset
  let totalUncompressed = 0

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > centralOffset + centralSize) throw new Error('ZIP 中央目录损坏')
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP 中央目录头无效')

    const method = buf.readUInt16LE(pos + 10)
    const expectedCrc = buf.readUInt32LE(pos + 16)
    const compSize = buf.readUInt32LE(pos + 20)
    const uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    const normalized = rawName.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/')
    if (!normalized || normalized.endsWith('/')) continue // 跳过目录项
    if (normalized.startsWith('/') || normalized.includes('\0') || /^[a-zA-Z]:/.test(normalized)) {
      throw new Error(`ZIP 包含非法路径：${rawName}`)
    }
    const segs = normalized.split('/')
    if (segs.some((s) => !s || s === '.' || s === '..')) {
      throw new Error(`ZIP 包含非法路径：${rawName}`)
    }
    if (segs.includes('__MACOSX') || segs[segs.length - 1] === '.DS_Store') continue

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 文件头损坏：${normalized}`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) throw new Error(`ZIP 数据越界：${normalized}`)

    totalUncompressed += uncompSize
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
    }

    const compressed = buf.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === 0) {
      data = Buffer.from(compressed)
    } else if (method === 8) {
      data = inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_TOTAL_BYTES })
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method})：${normalized}`)
    }
    if (data.length !== uncompSize) {
      throw new Error(`ZIP 解压长度校验失败：${normalized}`)
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC 校验失败：${normalized}`)
    }
    out.push({ path: normalized, data })
  }
  return out
}

/** 异步解析 ZIP 归档：把 Inflate 解压卸载到 libuv 线程池，防止上传插件包阻塞事件循环。 */
export async function parseZipArchiveAsync(buf: Buffer): Promise<ZipEntry[]> {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('无效的 ZIP 文件')
  }
  const minPos = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 文件（缺少目录尾）')

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const centralSize = buf.readUInt32LE(eocdOffset + 12)
  const centralOffset = buf.readUInt32LE(eocdOffset + 16)
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 文件过多（上限 ${MAX_ZIP_ENTRIES} 个）`)
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('无效的 ZIP 中央目录')
  }

  const out: ZipEntry[] = []
  let pos = centralOffset
  let totalUncompressed = 0

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > centralOffset + centralSize) throw new Error('ZIP 中央目录损坏')
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP 中央目录头无效')

    const method = buf.readUInt16LE(pos + 10)
    const expectedCrc = buf.readUInt32LE(pos + 16)
    const compSize = buf.readUInt32LE(pos + 20)
    const uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    const normalized = rawName.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/')
    if (!normalized || normalized.endsWith('/')) continue
    if (normalized.startsWith('/') || normalized.includes('\0') || /^[a-zA-Z]:/.test(normalized)) {
      throw new Error(`ZIP 包含非法路径：${rawName}`)
    }
    const segs = normalized.split('/')
    if (segs.some((s) => !s || s === '.' || s === '..')) {
      throw new Error(`ZIP 包含非法路径：${rawName}`)
    }
    if (segs.includes('__MACOSX') || segs[segs.length - 1] === '.DS_Store') continue

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 文件头损坏：${normalized}`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) throw new Error(`ZIP 数据越界：${normalized}`)

    totalUncompressed += uncompSize
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
    }

    const compressed = buf.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === 0) {
      data = Buffer.from(compressed)
    } else if (method === 8) {
      data = await inflateRawAsync(compressed, { maxOutputLength: MAX_ZIP_TOTAL_BYTES })
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method})：${normalized}`)
    }
    if (data.length !== uncompSize) {
      throw new Error(`ZIP 解压长度校验失败：${normalized}`)
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC 校验失败：${normalized}`)
    }
    out.push({ path: normalized, data })
  }
  return out
}
