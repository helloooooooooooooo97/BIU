import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, extname, join, resolve } from 'node:path'
import type { Plugin as EsbuildPlugin } from 'esbuild'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { declaredStoreShell, parseStoreShell, requireDeclaredShell, type StoreShell } from '../shell.ts'
import { verifyWebPluginContract, type WebContractReport, type WebContractSource } from './web-verify.ts'

export type StoreManifestContributes = {
  blocks?: string[]
  views?: string[]
  window?: boolean
}

export type PluginCreateInput = {
  id: string
  name: string
  blurb?: string
  version?: string
  minAppVersion?: string
  repository?: string
  license?: string
  contributes?: StoreManifestContributes
  tags?: string[]
  author?: string
  authorUrl?: string
  builtin?: boolean
  headless?: boolean
  shell?: StoreShell | Record<string, unknown>
  hostJs?: string
  webJs?: string
  files?: Record<string, string>
}

export type StoreManifestFields = {
  id: string
  name: string
  blurb: string
  version?: string
  minAppVersion?: string
  repository?: string
  license?: string
  contributes?: StoreManifestContributes
  tags: string[]
  author: string
  authorUrl: string
  builtin?: boolean
  createdAt: number
  headless?: boolean
  shell?: StoreShell
}

export function listingCreatedAt(createdAt: unknown) {
  const n = Number(createdAt)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function parseTags(value: unknown): string[] {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,，]/)
      : []
  return [...new Set(list.map((item) => String(item).trim()).filter(Boolean))]
}

function parseContributes(raw: unknown): StoreManifestContributes | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const blocks = Array.isArray(rec.blocks) ? [...new Set(rec.blocks.map((x) => String(x ?? '').trim()).filter(Boolean))] : undefined
  const views = Array.isArray(rec.views) ? [...new Set(rec.views.map((x) => String(x ?? '').trim()).filter(Boolean))] : undefined
  const window = typeof rec.window === 'boolean' ? rec.window : undefined
  if (!blocks?.length && !views?.length && window === undefined) return undefined
  return {
    ...(blocks?.length ? { blocks } : {}),
    ...(views?.length ? { views } : {}),
    ...(window !== undefined ? { window } : {}),
  }
}

export function buildStoreManifest(
  input: Pick<
    PluginCreateInput,
    'id' | 'name' | 'blurb' | 'version' | 'minAppVersion' | 'repository' | 'license' | 'contributes' | 'tags' | 'author' | 'authorUrl' | 'shell' | 'headless' | 'builtin'
  >,
  existing?: Partial<StoreManifestFields>,
  now = Date.now(),
): StoreManifestFields {
  const createdAt = Number(existing?.createdAt)
  const headless = Boolean(input.headless ?? existing?.headless)
  const version = String(input.version ?? existing?.version ?? '').trim()
  const minAppVersion = String(input.minAppVersion ?? existing?.minAppVersion ?? '').trim()
  const repository = String(input.repository ?? existing?.repository ?? '').trim()
  const license = String(input.license ?? existing?.license ?? '').trim()
  const contributes = parseContributes(input.contributes ?? existing?.contributes)
  return {
    id: String(input.id).trim(),
    name: String(input.name).trim(),
    blurb: String(input.blurb ?? existing?.blurb ?? '').trim() || String(input.name).trim(),
    ...(version ? { version } : {}),
    ...(minAppVersion ? { minAppVersion } : {}),
    ...(repository ? { repository } : {}),
    ...(license ? { license } : {}),
    ...(contributes ? { contributes } : {}),
    tags: input.tags?.length ? parseTags(input.tags) : parseTags(existing?.tags),
    author: String(input.author ?? existing?.author ?? '').trim(),
    authorUrl: String(input.authorUrl ?? existing?.authorUrl ?? '').trim(),
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : now,
    ...(input.builtin === true || existing?.builtin === true ? { builtin: true as const } : {}),
    ...(headless ? { headless: true } : {}),
    ...(!headless && declaredStoreShell(input.shell ?? existing?.shell)
      ? { shell: parseStoreShell(input.shell ?? existing?.shell) }
      : {}),
  }
}

export function parseStoreManifest(raw: unknown): StoreManifestFields {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const id = String(data.id ?? '').trim()
  const name = String(data.name ?? '').trim()
  if (!id || !name) throw new Error('invalid plugin manifest')
  const createdAt = Number(data.createdAt)
  return buildStoreManifest(
    {
      id,
      name,
      blurb: data.blurb != null ? String(data.blurb) : undefined,
      version: data.version != null ? String(data.version) : undefined,
      minAppVersion:
        data.minAppVersion != null
          ? String(data.minAppVersion)
          : data.min_app_version != null
            ? String(data.min_app_version)
            : undefined,
      repository: data.repository != null ? String(data.repository) : undefined,
      license: data.license != null ? String(data.license) : undefined,
      contributes: parseContributes(data.contributes),
      tags: parseTags(data.tags),
      author: data.author != null ? String(data.author) : undefined,
      authorUrl: data.authorUrl != null ? String(data.authorUrl) : data.author_url != null ? String(data.author_url) : undefined,
      builtin: data.builtin === true,
      headless: data.headless === true,
      shell: data.shell && typeof data.shell === 'object' && !Array.isArray(data.shell) ? (data.shell as Record<string, unknown>) : undefined,
    },
    { createdAt },
    listingCreatedAt(createdAt) || Date.now(),
  )
}

/** 缺 createdAt（含 0）时写入 manifest，之后不再用目录 ctime。 */
export async function persistStoreManifestCreatedAt(dir: string, now = Date.now()): Promise<StoreManifestFields> {
  const path = join(dir, 'manifest.json')
  const raw = JSON.parse(await readFile(path, 'utf8')) as unknown
  const data = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
  const stamped = listingCreatedAt(data.createdAt)
  const manifest = parseStoreManifest({ ...data, createdAt: stamped || now })
  if (!stamped) {
    data.createdAt = manifest.createdAt
    await writeFile(path, `${JSON.stringify(data, null, 2)}\n`)
  }
  return manifest
}

const HOST_ENTRIES = ['host/index.ts', 'host/index.tsx', 'host/index.js']
const WEB_ENTRIES = ['web/index.tsx', 'web/index.ts', 'web/index.js']
const NATIVE_PLUGIN_DEPENDENCIES = new Set(['node-pty'])

export function findEntry(dir: string, names: string[]) {
  return names.map((name) => join(dir, name)).find((path) => existsSync(path)) ?? null
}

/** 入口可以在 host/ 或 web/ 里，包根目录仍是带 manifest.json 的那一层。 */
export function pluginRoot(dir: string) {
  let current = dir
  while (current && current !== dirname(current)) {
    if (existsSync(join(current, 'manifest.json'))) return current
    current = dirname(current)
  }
  return dir
}

function mimeForAsset(file: string) {
  const ext = extname(file).toLowerCase()
  if (ext === '.woff2') return 'font/woff2'
  if (ext === '.woff') return 'font/woff'
  if (ext === '.ttf') return 'font/ttf'
  if (ext === '.otf') return 'font/otf'
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.svg') return 'image/svg+xml'
  if (ext === '.css') return 'text/css'
  return 'application/octet-stream'
}

function inlineCssUrls(css: string, cssFile: string) {
  return css.replace(/url\((['"]?)(\.[^'")]+)\1\)/g, (all, _q: string, rel: string) => {
    const cleanRel = rel.split(/[?#]/, 1)[0] ?? ''
    if (!cleanRel) return all
    const file = resolve(dirname(cssFile), cleanRel)
    if (!existsSync(file)) return all
    const buf = readFileSync(file)
    return `url(data:${mimeForAsset(file)};base64,${buf.toString('base64')})`
  })
}

function namedFrom(globalExpr: string, names: string[]) {
  return `const G = ${globalExpr}
export default G
${names.map((name) => `export const ${name} = G.${name}`).join('\n')}
`
}

function reactShim(spec: string) {
  if (spec === 'react/jsx-runtime' || spec === 'react/jsx-dev-runtime') {
    return `const R = globalThis.React
const J = globalThis.ReactJSXRuntime
export const Fragment = (J && J.Fragment) || R.Fragment
export const jsx = J && J.jsx ? J.jsx : (type, props, key) => R.createElement(type, key == null ? props : { ...props, key })
export const jsxs = J && J.jsxs ? J.jsxs : jsx
export const jsxDEV = J && (J.jsxDEV || J.jsx) ? (J.jsxDEV || J.jsx) : jsx
`
  }
  if (spec === 'react-dom' || spec.startsWith('react-dom/')) {
    return namedFrom('globalThis.ReactDOM', [
      'createPortal',
      'createRoot',
      'findDOMNode',
      'flushSync',
      'hydrate',
      'hydrateRoot',
      'render',
      'unmountComponentAtNode',
      'unstable_batchedUpdates',
      'unstable_renderSubtreeIntoContainer',
      'version',
    ])
  }
  return namedFrom('globalThis.React', [
    'Children',
    'Component',
    'Fragment',
    'Profiler',
    'PureComponent',
    'StrictMode',
    'Suspense',
    'cloneElement',
    'createContext',
    'createElement',
    'createFactory',
    'createRef',
    'forwardRef',
    'isValidElement',
    'lazy',
    'memo',
    'startTransition',
    'unstable_act',
    'use',
    'useActionState',
    'useCallback',
    'useContext',
    'useDebugValue',
    'useDeferredValue',
    'useEffect',
    'useEffectEvent',
    'useId',
    'useImperativeHandle',
    'useInsertionEffect',
    'useLayoutEffect',
    'useMemo',
    'useOptimistic',
    'useReducer',
    'useRef',
    'useState',
    'useSyncExternalStore',
    'useTransition',
    'version',
  ])
}

const BIU_UI_SPEC = /^@biu\/biu-ui(\/.*)?$/
const REUI_SPEC = /^@biu\/reui(\/.*)?$/
export const REUI_EXPORTS = [
  'ActivityRings',
  'Badge',
  'Button',
  'Card',
  'CardActions',
  'CardContent',
  'CardDescription',
  'CardHeader',
  'CardTitle',
  'Cell',
  'Checkbox',
  'Chrome',
  'ConfirmDialog',
  'Group',
  'Input',
  'Label',
  'Progress',
  'ReUI',
  'Select',
  'Separator',
  'Table',
  'TableBody',
  'TableCell',
  'TableHead',
  'TableHeader',
  'TableRow',
  'Tabs',
  'TabsTrigger',
  'TagChip',
  'Textarea',
  'Traffic',
  'Tree',
  'TreeItem',
  'TreeItemLabel',
  'installReUIStyles',
]
export const BIU_UI_EXPORTS = [
  'AnchorMenu',
  'AttachmentList',
  'AttachmentMark',
  'BoolBox',
  'Button',
  'Calendar',
  'CHAT_DOCK_STACK',
  'CHAT_OVERLAY_Z',
  'CHAT_STAGE_CENTER',
  'CHAT_STAGE_PANE',
  'ChatCount',
  'ChatDockStack',
  'ChatPane',
  'ChatStage',
  'ConfirmDialog',
  'DownloadMark',
  'EXPAND_OVERLAY_Z',
  'HEADLESS_DISMISS_IGNORE',
  'HeadlessDismiss',
  'HeadlessPopover',
  'Image',
  'ImagePreviewGroup',
  'Input',
  'OVERLAY_Z',
  'OutlineNav',
  'PaperClipMark',
  'RECORD_ICON_COLORS',
  'RECORD_ICON_DEFS',
  'RecordEmojiBoard',
  'RecordIconView',
  'RecordSvgGlyph',
  'RenderBoundary',
  'SHARE_OVERLAY_Z',
  'SidebarFilterMenu',
  'SidebarFold',
  'TAG_INK_BASE',
  'TAG_TONES',
  'TAG_TONE_BLUE',
  'TAG_TONE_GRAY',
  'TAG_TONE_GREEN',
  'TAG_TONE_ORANGE',
  'TAG_TONE_PURPLE',
  'TAG_TONE_RED',
  'TAG_TONE_ROSE',
  'TIME_BUCKET_ORDER',
  'TOOLTIP_OVERLAY_Z',
  'TagChip',
  'TagChipCloseMark',
  'TagChips',
  'actionTone',
  'buttonVariants',
  'calendarDayVariants',
  'claimOverlayOpen',
  'clampChatOverlayZ',
  'closeAllOverlays',
  'cn',
  'computeFloatingPosition',
  'copyTextToClipboard',
  'ensureAttachmentListStyle',
  'ensureButtonStyle',
  'ensureInputStyle',
  'ensureRecordIconStyle',
  'ensureTagChipStyle',
  'formatRecordImageIcon',
  'formatRecordSvgIcon',
  'hydrateWorkspaceProfile',
  'isChunkLoadError',
  'isRecordImageIcon',
  'isSafeRecordIconUrl',
  'normalizeRecordIconValue',
  'overlayPortalRoot',
  'overlayZ',
  'parseRecordIcon',
  'persistWorkspaceProfile',
  'profileDisplayName',
  'readWorkspaceProfile',
  'releaseOverlayOpen',
  'reloadForChunkError',
  'sameDay',
  'scrollOutlineTarget',
  'startOfDay',
  'subscribeWorkspaceProfile',
  'tagTextColor',
  'tagTone',
  'tagWashColor',
  'timeBucketForTimestamp',
  'useFloatingPosition',
  'useSidebarViewPrefs',
  'useWorkspaceProfile',
  'writeWorkspaceProfile',
]

function buildUiShim() {
  return namedFrom('globalThis.BiuUi', BIU_UI_EXPORTS)
}

function buildReuiShim() {
  return namedFrom('globalThis.ReUI', REUI_EXPORTS)
}

function storeBundlePlugins(kind: 'host' | 'web'): EsbuildPlugin[] {
  const plugins: EsbuildPlugin[] = [
    {
      name: 'store-no-biu',
      setup(build) {
        build.onResolve({ filter: /^@biu\// }, (args) => {
          if (kind === 'web' && BIU_UI_SPEC.test(args.path)) {
            return { path: args.path, namespace: 'host-biu-ui' }
          }
          if (kind === 'web' && REUI_SPEC.test(args.path)) {
            return { path: args.path, namespace: 'host-reui' }
          }
          return {
            errors: [{ text: `store plugins cannot import ${args.path}; inject the host service instead` }],
            path: args.path,
          }
        })
        if (kind === 'web') {
          build.onLoad({ filter: /.*/, namespace: 'host-biu-ui' }, () => ({
            contents: buildUiShim(),
            loader: 'js',
          }))
          build.onLoad({ filter: /.*/, namespace: 'host-reui' }, () => ({
            contents: buildReuiShim(),
            loader: 'js',
          }))
        }
      },
    },
  ]
  if (kind !== 'web') return plugins
  plugins.push({
    name: 'store-host-react',
    setup(build) {
      build.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: 'host-react',
      }))
      build.onLoad({ filter: /.*/, namespace: 'host-react' }, (args) => ({
        contents: reactShim(args.path),
        loader: 'js',
      }))
    },
  })
  plugins.push({
    name: 'store-css',
    setup(build) {
      build.onLoad({ filter: /\.css$/ }, (args) => {
        const css = inlineCssUrls(readFileSync(args.path, 'utf8'), args.path)
        // 必须用整路径哈希：base64 截断 24 只覆盖到 `/Users/…/Document`，
        // page-excalidraw 与 page-terminal 等会撞同一个 style id，后加载的 CSS 被跳过。
        const id = `store-css-${createHash('sha256').update(args.path).digest('base64url').slice(0, 16)}`
        return {
          contents: `if (typeof document !== "undefined") {
  let el = document.getElementById(${JSON.stringify(id)})
  if (!el) {
    el = document.createElement("style")
    el.id = ${JSON.stringify(id)}
    document.head.appendChild(el)
  }
  el.textContent = ${JSON.stringify(css)}
}
`,
          loader: 'js',
        }
      })
    },
  })
  return plugins
}

export function sandboxPackageJson(id: string) {
  return `${JSON.stringify({ name: id, private: true, dependencies: {} }, null, 2)}\n`
}

/** 每个沙箱都有 package.json，即便暂时没有 npm 依赖。已有文件不覆盖。 */
export async function ensureSandboxPackageJson(dest: string, id: string) {
  const pkgFile = join(dest, 'package.json')
  if (existsSync(pkgFile)) return
  await writeFile(pkgFile, sandboxPackageJson(id))
}

const execFileAsync = promisify(execFile)

/**
 * 插件 pack 共用一个 esbuild 服务，IPC 必须靠事件循环收。
 * 多个 pack 同时跑时，同步 npm 会堵住循环，esbuild 管道写满后两边互相等。
 * 整段 bundle（含 npm install）排成一条队列。
 */
let packTail: Promise<void> = Promise.resolve()

export function withPluginPackLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = packTail.then(fn, fn)
  packTail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

const UNSAFE_CLOUD_DEP_SPEC = /^(?:file:|link:|workspace:|git\+|git:|ssh:|https?:|github:|gitlab:|bitbucket:|portal:|patch:)/i
const DEPS_HASH_FILE = '.biu-deps-hash'

function computeDependenciesHash(deps: Record<string, string>) {
  const pairs = Object.keys(deps)
    .sort()
    .map((name) => `${name}@${String(deps[name] ?? '').trim()}`)
  return createHash('sha256').update(pairs.join('\n')).digest('hex')
}

/** 沙箱自己的 npm 依赖：pack 时装进 .plugin-dev/<id>/node_modules，再打进 bundle。不走宿主 package.json。 */
export async function ensureSandboxNpm(
  sandbox: string,
  opts?: { kind?: 'host' | 'web'; allowHostCode?: boolean },
) {
  const pkgFile = join(sandbox, 'package.json')
  if (!existsSync(pkgFile)) return
  let pkg: { dependencies?: Record<string, string> }
  try {
    pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { dependencies?: Record<string, string> }
  } catch {
    throw new Error(`invalid package.json: ${pkgFile}`)
  }
  const deps = pkg.dependencies ?? {}
  const names = Object.keys(deps)
  if (!names.length) return
  const allowHostCode = opts?.allowHostCode ?? getRuntimePolicy().allowHostPluginCode
  const hasHostEntry = Boolean(findEntry(sandbox, HOST_ENTRIES))
  const allowNativeInManifest = allowHostCode && (opts?.kind === 'host' || hasHostEntry)
  const shouldRebuildNative = allowHostCode && opts?.kind !== 'web'
  for (const [name, spec] of Object.entries(deps)) {
    if (NATIVE_PLUGIN_DEPENDENCIES.has(name) && !allowNativeInManifest) {
      throw new Error(`纯前端或云端插件禁止安装原生依赖：${name}`)
    }
    const cleanSpec = String(spec ?? '').trim()
    if (!allowHostCode && UNSAFE_CLOUD_DEP_SPEC.test(cleanSpec)) {
      throw new Error(`云端插件禁止使用非 registry 依赖协议：${name} (${cleanSpec})`)
    }
  }
  const depsHash = computeDependenciesHash(deps)
  const stampFile = join(sandbox, 'node_modules', DEPS_HASH_FILE)
  const stamped = existsSync(stampFile) ? readFileSync(stampFile, 'utf8').trim() : ''
  const dependencyReady = (name: string) =>
    existsSync(join(sandbox, 'node_modules', name, 'package.json')) &&
    (!shouldRebuildNative || !NATIVE_PLUGIN_DEPENDENCIES.has(name) || nativeModuleReady(sandbox, name))
  if (stamped === depsHash && names.every(dependencyReady)) return
  const options = {
    cwd: sandbox,
    encoding: 'utf8' as const,
    stdio: ['ignore', 'pipe', 'pipe'] as const,
    env: { ...process.env, npm_config_update_notifier: 'false' },
    shell: process.platform === 'win32',
  }
  const runNpm = (args: string[], timeout: number) =>
    execFileAsync('npm', args, { ...options, timeout })
  try {
    await runNpm(
      ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--no-package-lock'],
      120_000,
    )
    if (shouldRebuildNative) {
      for (const name of pluginExternalDependencies(sandbox)) {
        if (!nativeModuleReady(sandbox, name)) {
          await runNpm(['rebuild', name, '--no-audit', '--no-fund'], 180_000)
        }
        if (!nativeModuleReady(sandbox, name)) {
          throw new Error(`native plugin dependency is not runnable: ${name}`)
        }
      }
    }
    mkdirSync(join(sandbox, 'node_modules'), { recursive: true })
    await writeFile(stampFile, `${depsHash}\n`)
  } catch (error) {
    const detail = error instanceof Error && 'stderr' in error ? String((error as { stderr?: string }).stderr || error.message) : String(error)
    throw new Error(`plugin npm install failed in ${sandbox}: ${detail.trim()}`)
  }
}

function nativeModuleReady(sandbox: string, name: string) {
  if (name !== 'node-pty') return true
  const dir = join(sandbox, 'node_modules', name)
  return (
    existsSync(join(dir, 'prebuilds', `${process.platform}-${process.arch}`, 'pty.node')) ||
    existsSync(join(dir, 'build', 'Release', 'pty.node'))
  )
}

function sandboxDependencies(sandbox: string): Record<string, string> {
  const pkgFile = join(sandbox, 'package.json')
  if (!existsSync(pkgFile)) return {}
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { dependencies?: Record<string, string> }
  return pkg.dependencies ?? {}
}

function pluginExternalDependencies(sandbox: string) {
  return Object.keys(sandboxDependencies(sandbox)).filter((name) => NATIVE_PLUGIN_DEPENDENCIES.has(name))
}

function copyDependencyClosure(name: string, sourceModules: string, destModules: string, copied: Set<string>) {
  if (copied.has(name)) return
  const source = join(sourceModules, ...name.split('/'))
  if (!existsSync(join(source, 'package.json'))) throw new Error(`plugin runtime dependency missing: ${name}`)
  copied.add(name)
  const dest = join(destModules, ...name.split('/'))
  mkdirSync(dirname(dest), { recursive: true })
  cpSync(source, dest, { recursive: true })
  const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }
  for (const child of Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) })) {
    const nested = join(source, 'node_modules')
    copyDependencyClosure(child, existsSync(join(nested, ...child.split('/'))) ? nested : sourceModules, destModules, copied)
  }
}

function prunePluginRuntime(dir: string) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) {
      if (['test', 'tests', '__tests__'].includes(name)) {
        rmSync(path, { recursive: true, force: true })
      } else {
        prunePluginRuntime(path)
      }
    } else if (/\.(?:d\.ts|map|md|pdb)$/i.test(name)) {
      rmSync(path, { force: true })
    }
  }
}

/** 原生 external 由插件自己携带；不再要求桌面宿主提供。 */
export function copyPluginRuntimeDependencies(sandbox: string, dest: string) {
  const external = pluginExternalDependencies(sandbox)
  const destModules = join(dest, 'node_modules')
  rmSync(destModules, { recursive: true, force: true })
  if (!external.length) return []
  const sourceModules = join(sandbox, 'node_modules')
  for (const name of external) copyDependencyClosure(name, sourceModules, destModules, new Set())
  prunePluginRuntime(destModules)

  const pty = join(destModules, 'node-pty')
  for (const name of ['binding.gyp', 'deps', 'scripts', 'src', 'third_party', 'typings']) {
    rmSync(join(pty, name), { recursive: true, force: true })
  }
  const prebuilds = join(pty, 'prebuilds')
  if (existsSync(prebuilds)) {
    const keep = `${process.platform}-${process.arch}`
    for (const name of readdirSync(prebuilds)) {
      if (name !== keep) rmSync(join(prebuilds, name), { recursive: true, force: true })
    }
    const helper = join(prebuilds, keep, 'spawn-helper')
    if (process.platform !== 'win32' && existsSync(helper)) chmodSync(helper, 0o755)
    if (!readdirSync(prebuilds).length) rmSync(prebuilds, { recursive: true, force: true })
  }
  rmSync(join(pty, 'build', 'Debug'), { recursive: true, force: true })
  const builtHelper = join(pty, 'build', 'Release', 'spawn-helper')
  if (process.platform !== 'win32' && existsSync(builtHelper)) chmodSync(builtHelper, 0o755)
  return external
}

/** 沙箱入口打包：相对 import + 沙箱 npm（react / @biu/* 除外；web 的 @biu/biu-ui 与 @biu/reui 映射到宿主）。 */
export async function bundleStoreEntry(entryFile: string, kind: 'host' | 'web') {
  return withPluginPackLock(async () => (await bundleStoreEntryDetailed(entryFile, kind)).code)
}

/** 打包 web 入口并执行静态契约校验（不执行租户代码，拦截缺 inject、registerBlock 误写 type/render、误写 View props）。 */
export async function bundleAndVerifyWebEntry(
  entryFile: string,
  opts: { id: string; headless?: boolean },
): Promise<{ code: string; report: WebContractReport }> {
  return withPluginPackLock(async () => {
    const built = await bundleStoreEntryDetailed(entryFile, 'web')
    const report = verifyWebPluginContract({
      id: opts.id,
      headless: opts.headless,
      exports: built.exports,
      sources: built.sources,
    })
    return { code: built.code, report }
  })
}

async function bundleStoreEntryDetailed(entryFile: string, kind: 'host' | 'web') {
  const sandbox = pluginRoot(dirname(entryFile))
  await ensureSandboxNpm(sandbox, { kind })
  const { build } = await import('esbuild')
  const result = await build({
    absWorkingDir: sandbox,
    entryPoints: [entryFile],
    bundle: true,
    minify: true,
    metafile: true,
    legalComments: 'none',
    write: false,
    format: 'esm',
    platform: kind === 'host' ? 'node' : 'browser',
    target: 'es2022',
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    tsconfigRaw: '{"compilerOptions":{"jsx":"react"}}',
    logLevel: 'silent',
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
      'process.env.IS_PREACT': 'false',
    },
    conditions: ['production', 'import', 'module', 'browser', 'default'],
    plugins: storeBundlePlugins(kind),
    // 原生模块不能打进 host.js，由插件 pack 到自己的 node_modules。
    external: kind === 'host' ? pluginExternalDependencies(sandbox) : [],
  })
  const text = result.outputFiles?.[0]?.text
  if (!text?.trim()) throw new Error(`${kind} bundle is empty`)
  const outputs = Object.values(result.metafile?.outputs ?? {})
  const exports = outputs[0]?.exports ?? []
  const sources: WebContractSource[] = []
  if (kind === 'web') {
    const rootResolved = resolve(sandbox)
    for (const inputPath of Object.keys(result.metafile?.inputs ?? {})) {
      if (inputPath.includes(':') || inputPath.includes('node_modules')) continue
      const abs = resolve(sandbox, inputPath)
      if (!abs.startsWith(`${rootResolved}/`) && abs !== rootResolved) continue
      if (!/\.(?:tsx?|jsx?|mjs|cjs)$/i.test(abs)) continue
      if (!existsSync(abs)) continue
      sources.push({ path: inputPath, code: readFileSync(abs, 'utf8') })
    }
    if (sources.length === 0 && existsSync(entryFile)) {
      sources.push({ path: entryFile, code: readFileSync(entryFile, 'utf8') })
    }
  }
  return { code: finishBundle(text, kind), exports, sources }
}

function finishBundle(code: string, kind: 'host' | 'web') {
  let out = code.trim()
  if (kind === 'web' && /React\.createElement/.test(out) && !out.includes('globalThis.React')) {
    out = `const React = globalThis.React\n${out}`
  }
  return out.endsWith('\n') ? out : `${out}\n`
}

const CONTRACT = [
  '契约：id 与 export const name 相同。每个沙箱都有自己的 package.json（没有第三方依赖也写一份，dependencies 可以为空）。可以 import npm；依赖写在这份 package.json，pack 会在沙箱 npm install 再打进 host.js/web.js，不要写进宿主 package.json。不要 import react / react-dom：Web 用宿主 globalThis.React、ReactDOM 与 ReactJSXRuntime。不要 import @biu/*（@biu/biu-ui 与 @biu/reui 除外）。页面块 UI 用 import { ReUI, Button } from \'@biu/reui\'，打包映射到 globalThis.ReUI，不要拷 web/reui.tsx。',
  '服务依赖必须顶层导出 inject：凡在 apply(ctx) 中使用 ctx.blockEditor / ctx.databaseUi / ctx.slots，必须在模块顶层写 export const inject = [\'blockEditor\']（或对应服务名数组），否则 Cordis 不会等待服务就绪导致静默跳过！',
  '安装与热更新路径：db_action /plugins/<id> action=sandbox 建 .plugin-dev/<id>/，首次安装用 action=pack，已安装插件改完源码后直接用 action=repack 热更新覆盖（无需先 uninstall）。sandbox 时 args.scope 与 db_create 相同：personal 私人（默认）、workspace 空间、shared 公开链接、local 本机；不要 db_create。不要直写 .plugin。不要改 packages/ 或 cordis.plugins.json。',
  '有窗口的 Web：顶层写 export const inject = [\'slots\']，apply 里调 ctx.slots.place("plugin-store-extras", Comp, { key, props: () => ({ Icon }) })。Icon 可选。运行窗口会给 extras 套操纵栏（关/缩；resizable 才有全屏），key 尽量用插件 id。',
  '无头插件：manifest 写 headless: true。有 web 也不要 shell，不要 place plugin-store-extras，不要操纵栏。只在 apply 里登记服务（如 blockEditor、databaseUi）。',
  '页面块插件精确签名（严格按此写法，pack 会自动校验）：export const name = "<插件id>"; export const inject = ["blockEditor"]; export function apply(ctx) { ctx.blockEditor.registerBlock({ kind: "<块kind>", plugin: name, label: "<中文名>", blockType: "basic", hint: "<简介>", aliases: ["..."], defaults: { ... }, assets: [], View: MyCard }) }。注意：① manifest.tags 请包含 "page"（确保斜杠菜单直接发现）；② 字段名是 kind（不是 type）、大写 View（不是 render），plugin 必须等于本插件 id；③ blockType 写 "basic" 进斜杠「基础模块」，其它值各自成组；④ View 组件收到的 props 固定为 { data, update, writable, selected }——围栏 JSON 里的所有字段都在 props.data 里，写回块数据调用 props.update(patch)（不存在 props.block / props.config / props.updateData）；⑤ 无附件引用时写 assets: []。页面块插件的 README（介绍）必须含「示例写法」和完整 :::editorBlock 围栏（含 kind、plugin、体），让 agent 读 /plugins/<id> 介绍就知道语法。',
  '集合自定义整页模式用 export const inject = ["databaseUi"] + databaseUi.registerView(path, { id, label, plugin, View })。只换每一行的样子用 databaseUi.registerRowView(path 或 "*", { id, label, plugin, Row })，plugin 填本插件 id，宿主会打 data-biu-plugin，选取内部元素也能改这个插件。外壳和可见列由 File System 绑；Row 收到 record、fields、onOpen。',
  '有窗口的 web 必须在 manifest / 本动作 shell 参数里写 width 与 height。无头插件不要写 shell。',
  '/plugins 列表没有 listing.shell 对象，只有扁平字段 shellWidth、shellHeight、shellMinWidth、shellMinHeight、shellResizable、headless。有窗口时用 storeShellFromRecord 读尺寸。',
].join(' ')

export const PLUGIN_SANDBOX_DESCRIPTION = [
  '这是安装插件的第一步，不是新建代理。用户说「再开一个 agent」请 db_create /agents。',
  '开沙箱：只建/更新 .plugin-dev/<id>/（manifest.json、package.json，可选起点 host/index.ts / web/index.tsx 及任意多文件 files），不进已安装目录。',
  '云端空间仅支持纯前端插件（webJs / web/index.tsx 及 web/ 下任意子模块），禁止非内置插件包含 host 服务端代码（后端能力请用远程 MCP）；本机桌面空间支持完整 host + web 全栈插件。',
  '写沙箱源码：云端会话没有 bash/fs_write 时，严禁要求用户开 bash 或挂宿主机文件系统 MCP，也不要用 db_file（db_file 仅管正文引用附件）；直接传 args.webJs 或 args.files 写入，之后可用 db_action 的 sandbox_files / read_file / write_file 读写修改沙箱内文件（支持相对 import 与 package.json）。本机桌面空间也可以直接用文件工具编辑 sandboxPath。首次安装调 action=pack，已安装后改代码调 action=repack 热更新。',
  '卸载删 .plugin/<id>/，沙箱还在。',
  CONTRACT,
].join(' ')

export const PLUGIN_SANDBOX_FILES_DESCRIPTION =
  '列出插件沙箱 .plugin-dev/<id>/ 内所有可读写源码文件（自动跳过 node_modules 与 .git）。云端无 bash/fs_read 时用此动作查看沙箱目录结构。'

export const PLUGIN_READ_FILE_DESCRIPTION =
  '读取插件沙箱 .plugin-dev/<id>/ 内指定相对路径文件的内容（如 web/index.tsx、web/PollCard.tsx、manifest.json、package.json）。云端无 fs_read 时用此动作读源码。'

export const PLUGIN_WRITE_FILE_DESCRIPTION =
  '写入、更新或删除插件沙箱 .plugin-dev/<id>/ 内指定相对路径文件（如 web/index.tsx、web/PollCard.tsx、web/style.css、package.json、manifest.json）。云端无 bash/fs_write 时必须用此动作（或 sandbox 的 webJs/files）写代码，不要用 db_file。云端禁止写入 host/ 服务端目录；写完后未安装调 action=pack，已安装调 action=repack 打包并热更新。'

export const PLUGIN_PACK_DESCRIPTION = [
  '首次打包安装：把 .plugin-dev/<id>/ 沙箱打包进 .plugin/<id>/（manifest.json + bundle 后的 host.js / web.js），并自动执行 web 插件契约校验（检查 inject、registerBlock 的 kind/plugin/View、View props 写法）。若插件已安装（installed=true），请改用 action=repack 热更新。',
  '入口：本机空间支持 host/index.ts|tsx|js 与 web/index.tsx|ts|js（至少一个）；云端空间非内置插件仅允许纯前端 web/index.tsx|ts|js，禁止包含 host/ 服务端代码。宿主只在 Node 跑，页面只在浏览器跑，两边分开放。有窗口的 web 必须已写 shell.width/height；无头插件写 headless: true 即可。已打开的插件会重新挂上。',
  '每个沙箱都有 package.json。npm 依赖写在里面，pack 会在该目录 install，打进 bundle；没有第三方包时 dependencies 为空对象。不要把插件依赖加到宿主 package.json。',
].join(' ')

export const PLUGIN_REPACK_DESCRIPTION = [
  '热更新已安装插件：把已修改的 .plugin-dev/<id>/ 沙箱重新打包并原子覆盖 .plugin/<id>/，刷新 codeVersion 并自动重挂运行中插件（无需先 uninstall）。',
  '打包前自动执行 web 插件契约校验（检查 export const inject、registerBlock 的 kind/plugin/View 字段以及 View({ data, update, writable }) props 用法）；若存在错误会直接返回全部错误原因且不破坏现有已安装版本。',
].join(' ')

function parseSandboxFiles(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') continue
    const key = k.trim()
    if (key) out[key] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function createArgs(args: Record<string, unknown>): PluginCreateInput {
  return {
    id: String(args.id ?? ''),
    name: String(args.name ?? ''),
    blurb: args.blurb != null ? String(args.blurb) : undefined,
    tags: parseTags(args.tags),
    author: args.author != null ? String(args.author) : undefined,
    authorUrl: args.authorUrl != null ? String(args.authorUrl) : undefined,
    ...(args.builtin === true ? { builtin: true } : {}),
    headless: args.headless === true,
    shell: args.shell && typeof args.shell === 'object' ? (args.shell as Record<string, unknown>) : undefined,
    hostJs: args.hostJs != null ? String(args.hostJs) : undefined,
    webJs: args.webJs != null ? String(args.webJs) : undefined,
    files: parseSandboxFiles(args.files),
  }
}

const ID_NAME_BLURB = {
  id: {
    type: 'string',
    description: '插件 id：小写字母开头，仅 [a-z0-9-]，最长 41。',
  },
  name: { type: 'string', description: '商店卡片标题' },
  blurb: {
    type: 'string',
    description:
      '给后续 Agent 和用户看的说明书：插件做什么、怎么打开或调用（窗口 / 无头 / HTTP）、关键文件或 API、不要踩的坑。写两三句，不要只写四个字。',
  },
  tags: {
    type: 'array',
    items: { type: 'string' },
    description: '标签，如 game、tool。也可写成逗号分隔字符串。',
  },
  author: { type: 'string', description: '作者名' },
  authorUrl: { type: 'string', description: '作者主页 / 仓库链接' },
  headless: {
    type: 'boolean',
    description: '无头插件：有 web 也不弹窗口、不要操纵栏。true 时不要写 shell。',
  },
  shell: {
    type: 'object',
      description: '有窗口的 web 必填。无头插件不要传。运行窗口内容区像素，对应 manifest.shell。必须给 width 和 height。',
    properties: {
      width: { type: 'number', description: '内容区宽，必填' },
      height: { type: 'number', description: '内容区高，必填' },
      minWidth: { type: 'number' },
      minHeight: { type: 'number' },
      resizable: { type: 'boolean', description: 'false 则锁死尺寸，适合固定画布' },
    },
    required: ['width', 'height'],
  },
}

export const PLUGIN_SANDBOX_PROPERTIES = {
  ...ID_NAME_BLURB,
  builtin: {
    type: 'boolean',
    description:
      '可选，仅超级管理员可用（本机模式默认放行）：设为 true 将插件标记为全局内置插件；普通成员传入会被拒绝。',
  },
  scope: {
    type: 'string',
    enum: ['personal', 'workspace', 'shared', 'local'],
    description:
      '新插件归属，与 db_create.scope 相同：personal 私人（默认，仅自己可见）；workspace 空间（成员可编辑）；shared 公开链接，所有人可查看；local 存在本机，仍属于当前账号。只在第一次 sandbox、记录还没有归属时生效。',
  },
  hostJs: {
    type: 'string',
    description: '可选（仅本机空间可用，云端空间禁止非内置插件写 host 代码）。写入沙箱 host/index.ts 的起点，大逻辑请在 host 目录里改。',
  },
  webJs: {
    type: 'string',
    description: '可选。写入或覆盖沙箱 web/index.tsx。云端无 bash/fs_write 时可直接传完整源码，再 action=pack。',
  },
  files: {
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      '可选。一次批量写入沙箱内的多个相对路径文件（如 {"web/index.tsx":"...","web/PollCard.tsx":"...","package.json":"..."}）。云端禁止写入 host/ 目录。',
  },
}

export { HOST_ENTRIES, WEB_ENTRIES, requireDeclaredShell, declaredStoreShell }
