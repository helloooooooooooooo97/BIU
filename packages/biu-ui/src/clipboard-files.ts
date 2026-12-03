export const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export type UniqueFileOptions = {
  accept?: (file: File) => boolean
  fingerprint?: (file: File) => string
}

export function imageFileFingerprint(file: File): string {
  return `${file.type}\0${file.size}`
}

export function exactFileFingerprint(file: File): string {
  return `${file.name}\0${file.size}\0${file.lastModified}\0${file.type}`
}

export function uniqueFiles(
  files: Array<File | null | undefined>,
  options: UniqueFileOptions = {},
): File[] {
  const accept = options.accept
  const fingerprint = options.fingerprint ?? exactFileFingerprint
  const seen = new Set<string>()
  const out: File[] = []
  for (const file of files) {
    if (!file) continue
    if (accept && !accept(file)) continue
    const key = fingerprint(file)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(file)
  }
  return out
}

/**
 * Paste often exposes the same screenshot via both `clipboardData.files`
 * and `clipboardData.items`, as two File objects with different names/mtime.
 * By default filters by `IMAGE_MIMES` and deduplicates twins by type+size.
 */
export function uniqueImageFiles(
  files: Array<File | null | undefined>,
  options?: UniqueFileOptions,
): File[] {
  return uniqueFiles(files, {
    accept: options?.accept ?? ((file) => IMAGE_MIMES.has(file.type)),
    fingerprint: options?.fingerprint ?? imageFileFingerprint,
  })
}

/** Drop / file-input: keep unique image files only. */
export function collectImageFiles(
  list: FileList | File[] | null | undefined,
  options?: UniqueFileOptions,
): File[] {
  if (!list) return []
  return uniqueImageFiles(Array.from(list), options)
}

export function collectClipboardFiles(
  clipboard: DataTransfer | null | undefined,
  options?: UniqueFileOptions,
): File[] {
  if (!clipboard) return []
  const fromFiles = uniqueFiles(Array.from(clipboard.files ?? []), options)
  if (fromFiles.length) return fromFiles
  return uniqueFiles(
    Array.from(clipboard.items ?? []).map((item) => (item.kind === 'file' ? item.getAsFile() : null)),
    options,
  )
}

export function collectClipboardImages(
  clipboard: DataTransfer | null | undefined,
  options?: UniqueFileOptions,
): File[] {
  return collectClipboardFiles(clipboard, {
    accept: options?.accept ?? ((file) => IMAGE_MIMES.has(file.type)),
    fingerprint: options?.fingerprint ?? imageFileFingerprint,
  })
}
