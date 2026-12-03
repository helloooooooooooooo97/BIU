#!/usr/bin/env node
/**
 * CI 前端构建体积与分包隔离门禁（Bundle Budget Guardrail）
 * 校验项：
 * 1. dist/index.html 入口脚本体积与 modulepreload 白名单（禁止首屏预加载重型按需包）
 * 2. 核心常规路径 chunk（入口、browser、tiptap、channel-view、page-blocks-chrome）不得静态 import
 *    codemirror / sandbox-compiler / sandbox-compile / katex / highlight
 * 3. fsdb.css 与 editor.css 必须静态抽离至 dist/assets/*.css，禁止回退内联进 JS chunk
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const DIST_DIR = resolve(process.cwd(), 'dist')
const ASSETS_DIR = resolve(DIST_DIR, 'assets')
const INDEX_HTML = resolve(DIST_DIR, 'index.html')

const ENTRY_RAW_LIMIT_KB = 90
const ENTRY_GZIP_LIMIT_KB = 30
const ENTRY_CSS_RAW_LIMIT_KB = 185
const ENTRY_CSS_GZIP_LIMIT_KB = 32
const MAX_NON_EDITOR_JS_CHUNK_KB = 350
const EXEMPT_LARGE_CHUNKS = ['codemirror-', 'tiptap-']
const HEAVY_LAZY_PREFIXES = ['tiptap-', 'codemirror-', 'sandbox-compiler-', 'sandbox-compile-', 'katex-', 'highlight-']
const PROTECTED_EAGER_PREFIXES = [
  'browser-',
  'channel-view-',
  'page-blocks-chrome-',
  'thread-',
  'plugin-',
  'composer-lazy-shell-',
]

const failures = []
const notes = []

function kb(bytes) {
  return `${(bytes / 1024).toFixed(2)} kB`
}

if (!existsSync(INDEX_HTML) || !existsSync(ASSETS_DIR)) {
  console.error('❌ dist/index.html or dist/assets/ not found. Run `npm run build` first.')
  process.exit(1)
}

const html = readFileSync(INDEX_HTML, 'utf8')
const entryMatch = html.match(/<script[^>]+type="module"[^>]+src="\/assets\/([^"]+\.js)"/)
if (!entryMatch) {
  failures.push('Could not locate entry <script type="module"> in dist/index.html')
} else {
  const entryFile = entryMatch[1]
  const buf = readFileSync(resolve(ASSETS_DIR, entryFile))
  const gz = gzipSync(buf)
  const rawKb = buf.length / 1024
  const gzKb = gz.length / 1024
  notes.push(`Entry JS (${entryFile}): ${kb(buf.length)} raw / ${kb(gz.length)} gzip (limit: ${ENTRY_RAW_LIMIT_KB} / ${ENTRY_GZIP_LIMIT_KB} kB)`)
  if (rawKb > ENTRY_RAW_LIMIT_KB) {
    failures.push(`Entry JS raw size ${rawKb.toFixed(2)} kB exceeds ${ENTRY_RAW_LIMIT_KB} kB`)
  }
  if (gzKb > ENTRY_GZIP_LIMIT_KB) {
    failures.push(`Entry JS gzip size ${gzKb.toFixed(2)} kB exceeds ${ENTRY_GZIP_LIMIT_KB} kB`)
  }
}

const preloadRegex = /<link[^>]+rel="modulepreload"[^>]+href="\/assets\/([^"]+)"/g
const preloads = []
for (const match of html.matchAll(preloadRegex)) {
  preloads.push(match[1])
}

const entryCssMatch = html.match(/<link[^>]+rel="stylesheet"[^>]+href="\/assets\/([^"]+\.css)"/)
if (entryCssMatch) {
  const entryCssFile = entryCssMatch[1]
  const cssBuf = readFileSync(resolve(ASSETS_DIR, entryCssFile))
  const cssGz = gzipSync(cssBuf)
  const cssRawKb = cssBuf.length / 1024
  const cssGzKb = cssGz.length / 1024
  notes.push(`Entry CSS (${entryCssFile}): ${kb(cssBuf.length)} raw / ${kb(cssGz.length)} gzip (limit: ${ENTRY_CSS_RAW_LIMIT_KB} / ${ENTRY_CSS_GZIP_LIMIT_KB} kB)`)
  if (cssRawKb > ENTRY_CSS_RAW_LIMIT_KB) {
    failures.push(`Entry CSS raw size ${cssRawKb.toFixed(2)} kB exceeds ${ENTRY_CSS_RAW_LIMIT_KB} kB`)
  }
  if (cssGzKb > ENTRY_CSS_GZIP_LIMIT_KB) {
    failures.push(`Entry CSS gzip size ${cssGzKb.toFixed(2)} kB exceeds ${ENTRY_CSS_GZIP_LIMIT_KB} kB`)
  }
  const entryCssText = cssBuf.toString('utf8')
  for (const layerName of ['@layer tokens', '@layer components', '@layer utilities']) {
    if (!entryCssText.includes(layerName)) {
      failures.push(`Entry CSS "${entryCssFile}" is missing expected cascade layer "${layerName}"`)
    }
  }
  const lazyEntryCssGuards = [
    ['.site-hero-copy', 'Marketing site CSS'],
    ['.settings-studio-stage', 'Appearance studio CSS'],
    ['.settings-float', 'Settings modal shell CSS'],
    ['.settings-perm-section', 'Settings permissions/share modal CSS'],
    ['.mascot-dance-stage', 'Mascot dance stage CSS'],
    ['.inspector-split-leaf', 'Workbench / session inspector CSS'],
    ['.scfg-float', 'Session config dialog CSS'],
    ['.composer-slash', 'Chat composer CSS'],
    ['.tool-zoom-overlay', 'Chat thread / tool-card CSS'],
    ['.usage-panel', 'Trajectory / usage-panel CSS'],
    ['.shell-search-dialog', 'Global search modal CSS'],
    ['.shell-notify-pop', 'Notices popover CSS'],
    ['.auth-gate', 'Auth gate CSS'],
    ['.shell-workspace-create-overlay', 'Workspace create dialog CSS'],
    ['.shell-workspace-menu', 'Workspace switcher CSS'],
    ['.chat-overlay-panel', 'Floating overlay chat CSS'],
    ['.brand-corner-cluster', 'Brand corner mascot CSS'],
    ['.chat-outline-rail', 'Outline rail CSS'],
    ['.fsdb-emoji-picker', 'Emoji board CSS'],
    ['.biu-confirm-overlay', 'Confirm dialog CSS'],
    ['.chat-dock-toolbar', 'Chat dock & HUD CSS'],
    ['.pick-overlay-box', 'Pick overlay & chips CSS'],
  ]
  for (const [selector, label] of lazyEntryCssGuards) {
    if (entryCssText.includes(selector)) {
      failures.push(`${label} (${selector}) leaked back into workspace entry CSS "${entryCssFile}"`)
    }
  }
}
notes.push(`HTML modulepreload chunks (${preloads.length}): ${preloads.join(', ') || '(none)'}`)
for (const file of preloads) {
  if (HEAVY_LAZY_PREFIXES.some((prefix) => file.startsWith(prefix))) {
    failures.push(`Heavy lazy chunk "${file}" is eagerly modulepreloaded in dist/index.html`)
  }
  if (PROTECTED_EAGER_PREFIXES.some((prefix) => file.startsWith(prefix))) {
    failures.push(`Feature chunk "${file}" should not be eagerly modulepreloaded in dist/index.html`)
  }
}

const files = readdirSync(ASSETS_DIR)
const jsFiles = files.filter((f) => f.endsWith('.js'))
const cssFiles = files.filter((f) => f.endsWith('.css'))

// Check heavy lazy chunk static import isolation (including transitive static imports)
const staticImportRe = /import(?:\s+[^'"]*?\s+from\s*|\s*)['"]\.\/([^'"]+\.js)['"]/g
const staticImportsByFile = new Map()
for (const file of jsFiles) {
  const fullPath = resolve(ASSETS_DIR, file)
  if (!existsSync(fullPath)) continue
  const src = readFileSync(fullPath, 'utf8')
  const imports = []
  for (const m of src.matchAll(staticImportRe)) {
    imports.push(m[1])
  }
  staticImportsByFile.set(file, [...new Set(imports)])
}

const protectedFiles = new Set(preloads)
if (entryMatch) protectedFiles.add(entryMatch[1])
for (const f of jsFiles) {
  if (PROTECTED_EAGER_PREFIXES.some((prefix) => f.startsWith(prefix))) {
    protectedFiles.add(f)
  }
}

for (const file of protectedFiles) {
  const visited = new Set([file])
  const queue = [{ chunk: file, chain: [file] }]
  const reportedHeavy = new Set()
  while (queue.length > 0) {
    const current = queue.shift()
    const imports = staticImportsByFile.get(current.chunk) ?? []
    for (const imported of imports) {
      if (HEAVY_LAZY_PREFIXES.some((prefix) => imported.startsWith(prefix))) {
        if (!reportedHeavy.has(imported)) {
          reportedHeavy.add(imported)
          const via = current.chain.length > 1 ? ` (via ${current.chain.slice(1).join(' -> ')})` : ''
          failures.push(`Protected chunk "${file}" statically imports heavy lazy chunk "${imported}"${via}`)
        }
        continue
      }
      if (!visited.has(imported)) {
        visited.add(imported)
        queue.push({ chunk: imported, chain: [...current.chain, imported] })
      }
    }
  }
}

// Check Tiptap core vs heavy document-editor extension split
const hasTiptapCore = jsFiles.some((f) => f.startsWith('tiptap-core-'))
const hasTiptapEditorExt = jsFiles.some((f) => f.startsWith('tiptap-editor-ext-'))
if (!hasTiptapCore || !hasTiptapEditorExt) {
  failures.push('Expected separate tiptap-core-* and tiptap-editor-ext-* chunks in dist/assets')
}
const COMPOSER_PREFIXES = ['composer-', 'composer-tiptap-', 'channel-composer-', 'mention-']
for (const file of jsFiles) {
  if (!COMPOSER_PREFIXES.some((prefix) => file.startsWith(prefix))) continue
  const visited = new Set([file])
  const queue = [file]
  while (queue.length > 0) {
    const chunk = queue.shift()
    for (const imported of staticImportsByFile.get(chunk) ?? []) {
      if (imported.startsWith('tiptap-editor-ext-')) {
        failures.push(`Chat composer chunk "${file}" statically imports heavy "${imported}"`)
        continue
      }
      if (!visited.has(imported)) {
        visited.add(imported)
        queue.push(imported)
      }
    }
  }
}

// Check static CSS extraction (no regression back to JS-inlined styles)
const staticCssChecks = [
  { key: 'fsdb', label: 'fsdb CSS', jsMarker: '.fsdb-data-overview{', cssMarker: '.fsdb-data-overview' },
  { key: 'editor', label: 'core-editor CSS', jsMarker: '.page-editor-loading-icon', cssMarker: '.page-editor-loading-icon' },
  { key: 'settings-panes', label: 'settings panes CSS', jsMarker: '.settings-perm-section{', cssMarker: '.settings-perm-section' },
  { key: 'mascot-dance', label: 'mascot dance CSS', jsMarker: '.mascot-dance-stage{', cssMarker: '.mascot-dance-stage' },
  { key: 'workbench', label: 'workbench CSS', jsMarker: '.inspector-split-leaf{', cssMarker: '.inspector-split-leaf' },
  { key: 'chat-thread', label: 'chat thread CSS', jsMarker: '.tool-zoom-overlay{', cssMarker: '.tool-zoom-overlay' },
  { key: 'composer', label: 'composer CSS', jsMarker: '.composer-slash{', cssMarker: '.composer-slash' },
  { key: 'shell-search', label: 'shell search CSS', jsMarker: '.shell-search-dialog{', cssMarker: '.shell-search-dialog' },
  { key: 'shell-auth', label: 'shell auth CSS', jsMarker: '.auth-gate{', cssMarker: '.auth-gate' },
  { key: 'shell-notices', label: 'shell notices CSS', jsMarker: '.shell-notify-pop{', cssMarker: '.shell-notify-pop' },
  { key: 'shell-workspace', label: 'shell workspace CSS', jsMarker: '.shell-workspace-menu{', cssMarker: '.shell-workspace-menu' },
  { key: 'shell-workspace-create', label: 'shell workspace create CSS', jsMarker: '.shell-workspace-create-overlay{', cssMarker: '.shell-workspace-create-overlay' },
  { key: 'overlay-chat', label: 'overlay chat CSS', jsMarker: '.chat-overlay-panel{', cssMarker: '.chat-overlay-panel' },
  { key: 'brand-corner', label: 'brand corner CSS', jsMarker: '.brand-corner-cluster{', cssMarker: '.brand-corner-cluster' },
  { key: 'outline-nav', label: 'outline nav CSS', jsMarker: '.chat-outline-rail{', cssMarker: '.chat-outline-rail' },
  { key: 'chat-dock', label: 'chat dock CSS', jsMarker: '.chat-dock-toolbar{', cssMarker: '.chat-dock-toolbar' },
  { key: 'pick-overlay', label: 'pick overlay CSS', jsMarker: '.pick-overlay-box{', cssMarker: '.pick-overlay-box' },
]
const inlinedJsByKey = new Map()
for (const file of jsFiles) {
  const src = readFileSync(resolve(ASSETS_DIR, file), 'utf8')
  for (const check of staticCssChecks) {
    if (!inlinedJsByKey.has(check.key) && src.includes(check.jsMarker)) {
      inlinedJsByKey.set(check.key, file)
    }
  }
}
for (const check of staticCssChecks) {
  const inlinedFile = inlinedJsByKey.get(check.key)
  if (inlinedFile) {
    failures.push(`${check.label} appears inlined inside JS chunk "${inlinedFile}" instead of static .css`)
  }
}

const cssAssetByKey = new Map()
for (const file of cssFiles) {
  const src = readFileSync(resolve(ASSETS_DIR, file), 'utf8')
  for (const check of staticCssChecks) {
    if (!cssAssetByKey.has(check.key) && src.includes(check.cssMarker)) {
      cssAssetByKey.set(check.key, `${file} (${kb(statSync(resolve(ASSETS_DIR, file)).size)})`)
    }
  }
}
for (const check of staticCssChecks) {
  if (!cssAssetByKey.has(check.key)) {
    failures.push(`Static ${check.label} asset missing from dist/assets/*.css`)
  }
}

notes.push(
  `Static CSS assets: ${staticCssChecks.map((c) => `${c.key} -> ${cssAssetByKey.get(c.key) ?? 'MISSING'}`).join(', ')}`,
)

// Report isolated heavy chunks & enforce max non-editor JS chunk ceiling
for (const f of jsFiles) {
  if (EXEMPT_LARGE_CHUNKS.some((prefix) => f.startsWith(prefix))) continue
  const sizeKb = statSync(resolve(ASSETS_DIR, f)).size / 1024
  if (sizeKb > MAX_NON_EDITOR_JS_CHUNK_KB) {
    failures.push(`Non-editor JS chunk "${f}" (${sizeKb.toFixed(2)} kB) exceeds ${MAX_NON_EDITOR_JS_CHUNK_KB} kB ceiling`)
  }
}
const heavyReport = jsFiles
  .filter((f) => HEAVY_LAZY_PREFIXES.some((prefix) => f.startsWith(prefix)))
  .map((f) => `${f} (${kb(statSync(resolve(ASSETS_DIR, f)).size)})`)
notes.push(`Isolated heavy lazy chunks (${heavyReport.length}): ${heavyReport.join(', ')}`)

console.log('=== BIU Bundle Budget Report ===')
for (const line of notes) console.log('  •', line)

if (failures.length > 0) {
  console.error('\n❌ Bundle budget violations:')
  for (const err of failures) console.error('  -', err)
  process.exit(1)
}

console.log('\n✅ All bundle budget & lazy-isolation checks passed.')
