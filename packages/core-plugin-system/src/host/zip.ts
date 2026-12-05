import { unzip, unzipSync, zip, type UnzipFileInfo, type ZipOptions, type Zippable } from 'fflate'

export type ZipEntry = { path: string; data: Buffer }

const ZIP_OPTIONS: ZipOptions = { level: 6, mtime: new Date(1980, 0, 1, 0, 0, 0) }
const MAX_ZIP_ENTRIES = 256
const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024
const ZIP_BOMB_MIN_ENTRY_BYTES = 1024 * 1024
const MAX_ZIP_COMPRESSION_RATIO = 200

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

/** 异步解析标准 ZIP 归档（Store=0 / Deflate=8，含路径遍历、条目上限与解压炸弹防护）。 */
export async function parseZipArchiveAsync(buf: Buffer): Promise<ZipEntry[]> {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('无效的 ZIP 文件')

  const validated = new Map<string, { path: string; originalSize: number }>()
  let seenEntries = 0
  let totalUncompressed = 0

  try {
    // 零分配预扫中央目录：安全校验全部通过后再异步解压，避免恶意包触发解压或泄漏工作线程
    unzipSync(buf, {
      filter(info: UnzipFileInfo) {
        if (++seenEntries > MAX_ZIP_ENTRIES) {
          throw new Error(`ZIP 文件过多（上限 ${MAX_ZIP_ENTRIES} 个）`)
        }
        const path = normalizeAndValidateZipPath(info.name)
        if (!path) return false
        if (info.compression !== 0 && info.compression !== 8) {
          throw new Error(`不支持的 ZIP 压缩方式 (${info.compression})：${path}`)
        }
        if (info.originalSize > 0 && info.size === 0) {
          throw new Error(`ZIP 压缩比异常（疑似解压炸弹）：${path}`)
        }
        if (
          info.originalSize >= ZIP_BOMB_MIN_ENTRY_BYTES &&
          info.size > 0 &&
          info.originalSize / info.size > MAX_ZIP_COMPRESSION_RATIO
        ) {
          throw new Error(`ZIP 压缩比超限（上限 ${MAX_ZIP_COMPRESSION_RATIO}x）：${path}`)
        }
        totalUncompressed += info.originalSize
        if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
          throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
        }
        validated.set(info.name, { path, originalSize: info.originalSize })
        return false
      },
    })
  } catch (err) {
    if (err instanceof Error && (err.message.startsWith('ZIP ') || err.message.startsWith('不支持的 ZIP'))) {
      throw err
    }
    throw new Error('无效的 ZIP 文件', { cause: err })
  }

  if (validated.size === 0) return []

  const unzipped = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(buf, { filter: (info) => validated.has(info.name) }, (err, files) =>
      err ? reject(err) : resolve(files),
    )
  })

  const out: ZipEntry[] = []
  let actualTotalBytes = 0
  for (const [rawName, entry] of validated) {
    const raw = Object.prototype.hasOwnProperty.call(unzipped, rawName) ? unzipped[rawName] : undefined
    if (!raw || raw.byteLength !== entry.originalSize) {
      throw new Error(`ZIP 解压长度校验失败：${entry.path}`)
    }
    actualTotalBytes += raw.byteLength
    if (actualTotalBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
    }
    out.push({ path: entry.path, data: toBuffer(raw) })
  }
  return out
}
