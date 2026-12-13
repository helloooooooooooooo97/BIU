import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

const MAX_SYMLINK_DEPTH = 40

function isInsideRoot(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Resolve the deepest existing ancestor via realpathSync and re-attach any non-existent suffix. */
function resolveWithExistingAncestor(targetPath: string): string {
  const abs = resolve(targetPath)
  const tail: string[] = []
  let cursor = abs
  while (true) {
    try {
      const real = realpathSync(cursor)
      return tail.length ? resolve(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) return abs
      tail.push(basename(cursor))
      cursor = parent
    }
  }
}

function assertPathPrefixInsideRoot(
  rootReal: string,
  targetPath: string,
  depth: number,
  errorMessage: string,
): void {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(errorMessage)
  }
  const normalizedTarget = resolveWithExistingAncestor(targetPath)
  if (!isInsideRoot(rootReal, normalizedTarget)) {
    throw new Error(errorMessage)
  }
  const rel = relative(rootReal, normalizedTarget)
  if (!rel) return
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  let current = rootReal
  for (let i = 0; i < segments.length; i += 1) {
    const candidate = join(current, segments[i]!)
    let st
    try {
      st = lstatSync(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // Remaining components do not exist yet; current ancestor is verified inside rootReal.
        return
      }
      throw new Error(errorMessage)
    }
    if (st.isSymbolicLink()) {
      let linkTarget: string
      try {
        linkTarget = readlinkSync(candidate)
      } catch {
        throw new Error(errorMessage)
      }
      const resolvedLink = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(candidate), linkTarget)
      const rest = segments.slice(i + 1)
      const nextPath = rest.length ? resolve(resolvedLink, ...rest) : resolvedLink
      assertPathPrefixInsideRoot(rootReal, nextPath, depth + 1, errorMessage)
      return
    }
    current = candidate
  }
}

export function assertPathInsideRoot(
  root: string,
  target: string,
  errorMessage: string,
  opts?: { verifyExistingRealpath?: boolean },
): void {
  if (!existsSync(root)) return
  const rootReal = realpathSync(root)
  const rel = relative(root, target)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(errorMessage)
  }
  const targetUnderRealRoot = rel ? resolve(rootReal, rel) : rootReal
  assertPathPrefixInsideRoot(rootReal, targetUnderRealRoot, 0, errorMessage)
  if (opts?.verifyExistingRealpath && existsSync(target)) {
    const mappedReal = realpathSync(target)
    if (!isInsideRoot(rootReal, mappedReal)) {
      throw new Error(errorMessage)
    }
  }
}
