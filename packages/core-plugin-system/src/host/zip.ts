import {
  unzip,
  unzipSync,
  zip,
  zipSync,
  type UnzipFileInfo,
  type ZipOptions,
  type Zippable,
} from 'fflate'

export type ZipEntry = {
  path: string
  data: Buffer
}

const DETERMINISTIC_ZIP_MTIME = new Date(1980, 0, 1, 0, 0, 0)
const ZIP_OPTIONS: ZipOptions = {
  level: 6,
  mtime: DETERMINISTIC_ZIP_MTIME,
}

const MAX_ZIP_ENTRIES = 256
const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024
const ZIP_BOMB_MIN_ENTRY_BYTES = 1024 * 1024
const MAX_ZIP_COMPRESSION_RATIO = 200

function prepareZipInput(entries: ZipEntry[]): Zippable {
  const files = Object.create(null) as Zippable
  for (const entry of entries) {
    const cleanPath = entry.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanPath) continue
    files[cleanPath] = entry.data
  }
  return files
}

/** 构造标准 ZIP 归档（UTF-8 文件名 + Deflate 压缩，底层由 fflate 实现）。 */
export function buildZipArchive(entries: ZipEntry[]): Buffer {
  const zipped = zipSync(prepareZipInput(entries), ZIP_OPTIONS)
  return Buffer.from(zipped.buffer, zipped.byteOffset, zipped.byteLength)
}

/** 异步构造 ZIP 归档：利用 fflate 异步工作线程压缩，避免打包插件阻塞事件循环。 */
export function buildZipArchiveAsync(entries: ZipEntry[]): Promise<Buffer> {
  const files = prepareZipInput(entries)
  return new Promise<Buffer>((resolve, reject) => {
    zip(files, ZIP_OPTIONS, (err, zipped) => {
      if (err) {
        reject(err)
        return
      }
      resolve(Buffer.from(zipped.buffer, zipped.byteOffset, zipped.byteLength))
    })
  })
}

type ValidatedEntry = {
  rawName: string
  path: string
  originalSize: number
}

function normalizeAndValidateZipPath(rawName: string): string | null {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/')
  if (!normalized || normalized.endsWith('/')) return null // 跳过目录项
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

function inspectZipEntries(buf: Buffer): { entries: ValidatedEntry[]; acceptedRawNames: Set<string> } {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('无效的 ZIP 文件')
  }

  let seenEntries = 0
  let totalUncompressed = 0
  const entries: ValidatedEntry[] = []
  const acceptedRawNames = new Set<string>()
  const indexByRawName = new Map<string, number>()

  try {
    unzipSync(buf, {
      filter(info: UnzipFileInfo) {
        seenEntries += 1
        if (seenEntries > MAX_ZIP_ENTRIES) {
          throw new Error(`ZIP 文件过多（上限 ${MAX_ZIP_ENTRIES} 个）`)
        }

        const normalized = normalizeAndValidateZipPath(info.name)
        if (!normalized) return false

        if (info.compression !== 0 && info.compression !== 8) {
          throw new Error(`不支持的 ZIP 压缩方式 (${info.compression})：${normalized}`)
        }
        if (info.originalSize > 0 && info.size === 0) {
          throw new Error(`ZIP 压缩比异常（疑似解压炸弹）：${normalized}`)
        }
        if (
          info.originalSize >= ZIP_BOMB_MIN_ENTRY_BYTES &&
          info.size > 0 &&
          info.originalSize / info.size > MAX_ZIP_COMPRESSION_RATIO
        ) {
          throw new Error(`ZIP 压缩比超限（上限 ${MAX_ZIP_COMPRESSION_RATIO}x）：${normalized}`)
        }

        totalUncompressed += info.originalSize
        if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
          throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
        }

        const existingIdx = indexByRawName.get(info.name)
        const validated: ValidatedEntry = {
          rawName: info.name,
          path: normalized,
          originalSize: info.originalSize,
        }
        if (existingIdx !== undefined) {
          entries[existingIdx] = validated
        } else {
          indexByRawName.set(info.name, entries.length)
          entries.push(validated)
        }
        acceptedRawNames.add(info.name)
        return false
      },
    })
  } catch (err) {
    if (err instanceof Error && (err.message.startsWith('ZIP ') || err.message.startsWith('不支持的 ZIP'))) {
      throw err
    }
    throw new Error('无效的 ZIP 文件', { cause: err })
  }

  return { entries, acceptedRawNames }
}

function materializeZipEntries(
  entries: ValidatedEntry[],
  unzipped: Record<string, Uint8Array>,
): ZipEntry[] {
  const out: ZipEntry[] = []
  let actualTotalBytes = 0
  for (const entry of entries) {
    const raw = Object.prototype.hasOwnProperty.call(unzipped, entry.rawName)
      ? unzipped[entry.rawName]
      : undefined
    if (!raw || raw.byteLength !== entry.originalSize) {
      throw new Error(`ZIP 解压长度校验失败：${entry.path}`)
    }
    actualTotalBytes += raw.byteLength
    if (actualTotalBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`ZIP 解压后体积超限（上限 ${MAX_ZIP_TOTAL_BYTES / (1024 * 1024)} MB）`)
    }
    out.push({
      path: entry.path,
      data: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength),
    })
  }
  return out
}

/** 解析标准 ZIP 归档（支持 Store=0 与 Deflate=8，带路径遍历、条目上限与解压炸弹防护）。 */
export function parseZipArchive(buf: Buffer): ZipEntry[] {
  const { entries, acceptedRawNames } = inspectZipEntries(buf)
  if (entries.length === 0) return []
  const unzipped = unzipSync(buf, {
    filter: (info) => acceptedRawNames.has(info.name),
  })
  return materializeZipEntries(entries, unzipped)
}

/** 异步解析 ZIP 归档：校验中央目录后由 fflate 异步解压，防止上传插件包阻塞事件循环。 */
export async function parseZipArchiveAsync(buf: Buffer): Promise<ZipEntry[]> {
  const { entries, acceptedRawNames } = inspectZipEntries(buf)
  if (entries.length === 0) return []
  const unzipped = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(
      buf,
      {
        filter: (info) => acceptedRawNames.has(info.name),
      },
      (err, files) => {
        if (err) {
          reject(err)
          return
        }
        resolve(files)
      },
    )
  })
  return materializeZipEntries(entries, unzipped)
}
