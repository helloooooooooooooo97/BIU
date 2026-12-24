import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  cordisPluginsVite,
  isPathOwnedByRoot,
  linkConfiguredPackages,
} from './packages/host-plugin-loader/src/host/plugin-loader.ts'
import {
  cachedReactCompilerPlugin,
  resolveVitestReactCompilerMode,
} from './scripts/react-compiler-cache.mjs'

const root = dirname(fileURLToPath(import.meta.url))
linkConfiguredPackages(root)
const isVitest = Boolean(process.env.VITEST)
const webPort = Number(process.env.BIU_WEB_PORT || 5173)
const ownNodeModules = isPathOwnedByRoot(root, join(root, 'node_modules'))
const viteCacheDir = ownNodeModules
  ? isVitest
    ? 'node_modules/.vite'
    : `node_modules/.vite-${webPort}`
  : join(
      tmpdir(),
      'biu-vite-cache',
      createHash('sha1').update(realpathSync(root)).digest('hex').slice(0, 12),
      isVitest ? 'vitest' : String(webPort),
    )

// Modern browsers all support WOFF2; strip legacy .woff/.ttf fallbacks from KaTeX CSS (~800 kB in dist/assets).
function stripLegacyKatexFonts() {
  return {
    name: 'strip-legacy-katex-fonts',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      if (!id.includes('katex') || !id.endsWith('.css')) return null
      const next = code.replace(
        /,?\s*url\([^)]+\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g,
        '',
      )
      return next === code ? null : { code: next, map: null }
    },
  }
}

// Sucrase and sandbox-compile.ts have no global side effects; marking them pure lets Rollup
// drop bare side-effect imports in sandbox hosts that only re-import zero-sucrase runtime helpers.
function markSucrasePure() {
  return {
    name: 'mark-sucrase-pure',
    transform(code: string, id: string) {
      if (id.includes('node_modules/sucrase/') || id.endsWith('/packages/web-sandbox/src/sandbox-compile.ts')) {
        return { code, map: null, moduleSideEffects: false }
      }
      return null
    },
  }
}

// Vite 自己的 SIGTERM 会等浏览器把连接关完。页面开着时 make restart 就会卡在这里。
// 先拆掉现有连接，后面的关闭才能马上结束。
function releaseDevServerOnStop() {
  return {
    name: 'release-dev-server-on-stop',
    configureServer(server) {
      const release = () => {
        server.httpServer?.closeAllConnections()
      }
      process.prependListener('SIGTERM', release)
      process.prependListener('SIGINT', release)
    },
  }
}

// .plugin-dev/<id> 拥有独立 package.json（不在根 workspaces 中），CI 或干净 worktree 里可能未安装其
// 本地 node_modules；若已安装（如 @excalidraw/excalidraw），其嵌套的 React 18 也不能污染宿主 React 19。
// Vitest 跑单测时允许 `vi.mock('three', ...)` / `vi.mock('@excalidraw/excalidraw', ...)` 正常解析，
// 并将 `.plugin-dev/` 内的 react / react-dom 统一解析到根工作区版本，不影响真实打包。
function vitestPluginDevDepsFallback() {
  const virtualModules = new Map<string, string>([
    ['three', '\0virtual:vitest-three-fallback'],
    ['@excalidraw/excalidraw', '\0virtual:vitest-excalidraw-fallback'],
    ['@excalidraw/excalidraw/index.css', '\0virtual:vitest-excalidraw-css-fallback'],
  ])
  const dedupedReact = new Set([
    'react',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'react-dom',
    'react-dom/client',
  ])
  const virtualIds = new Set(virtualModules.values())
  const hostImporter = join(root, 'package.json')
  return {
    name: 'vitest-plugin-dev-deps-fallback',
    enforce: 'pre' as const,
    async resolveId(id: string, importer?: string) {
      if (!importer?.includes('.plugin-dev/')) return null
      if (dedupedReact.has(id)) {
        const resolved = await this.resolve(id, hostImporter, { skipSelf: true })
        return resolved ? { id: resolved.id, external: false } : null
      }
      const virtualId = virtualModules.get(id)
      if (!virtualId) return null
      const resolved = await this.resolve(id, importer, { skipSelf: true })
      return resolved ?? virtualId
    },
    load(id: string) {
      if (virtualIds.has(id)) return 'export {}'
      return null
    },
  }
}

export default defineConfig(({ command }) => {
  const vitestCompilerMode = isVitest ? resolveVitestReactCompilerMode() : 'off'
  const reactPlugins = isVitest
    ? vitestCompilerMode === 'off'
      ? // Vitest 默认跳过重型 Babel React Compiler（静态门禁 check-react-compiler.mjs --all 已 100% 强制 0 bailout），
        // 走原生 esbuild JSX 变换大幅提速；设 BIU_VITEST_REACT_COMPILER=1|tsx|all 可按需启用。
        [react()]
      : [
          react({
            include: vitestCompilerMode === 'all' ? /\.[jt]sx?$/ : /\.[jt]sx$/,
            babel: {
              plugins: [['babel-plugin-react-compiler', { target: '19' }]],
            },
          }),
        ]
    : command === 'build'
      ? [
          react(),
          cachedReactCompilerPlugin({
            cacheDir: join(resolve(root, viteCacheDir), 'react-compiler-v1'),
            target: '19',
          }),
        ]
      : [
          react({
            babel: {
              plugins: [['babel-plugin-react-compiler', { target: '19' }]],
            },
          }),
        ]

  return {
  // 5173（云端）与 5174（本机）两个 Vite dev server 并行运行，按端口隔离预构建缓存，
  // 防止两边互相覆写 node_modules/.vite/deps 导致 504 (Outdated Optimize Dep)。
  // 当临时 worktree 借用主仓 node_modules 软链时，缓存隔离到系统 tmpdir，避免污染主仓缓存。
  cacheDir: viteCacheDir,
  plugins: [
    ...reactPlugins,
    ...(isVitest ? [vitestPluginDevDepsFallback()] : []),
    tailwindcss(),
    stripLegacyKatexFonts(),
    markSucrasePure(),
    releaseDevServerOnStop(),
    cordisPluginsVite(root),
  ],
  appType: 'spa',
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          // 把 React 核心、Rollup CJS helper 与 Vite preload-helper 固定在轻量共享 chunk，
          // 避免被吸入 tiptap / codemirror / sandbox-compiler 等重型异步分包导致首屏强制预加载
          if (
            id.includes('commonjsHelpers') ||
            id.includes('vite/preload-helper') ||
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/') ||
            id.includes('/node_modules/zustand/')
          ) {
            return 'react-vendor'
          }
          if (id.includes('node_modules/@floating-ui/')) return 'floating-ui'
          // Consolidate tiny shared 16px solid Heroicons (~0.5-1.5 kB each) into one cacheable chunk
          // so Tier 0 shell & feature routes avoid dozens of parallel HTTP/1.1 micro-requests during cold boot,
          // while excluding index.js so Rollup still tree-shakes unused icons.
          if (id.includes('node_modules/@heroicons/react/16/solid/') && id.endsWith('Icon.js')) return 'heroicons-16'
          if (
            id.includes('node_modules/react-day-picker') ||
            id.includes('node_modules/date-fns') ||
            id.includes('node_modules/@date-fns/')
          ) {
            return 'day-picker'
          }
          if (id.includes('node_modules/cmdk')) return 'cmdk'
          // Pure text-diff helper shared by chat thread, history dialog, and inline-edit diff;
          // pin to its own tiny chunk so Rollup never absorbs it into heavy record-editor/tiptap chunks.
          if (
            id.includes('node_modules/fast-diff') ||
            id.endsWith('/packages/types/src/text-diff.ts')
          ) {
            return 'text-diff'
          }
          // Core isomorphic i18n runtime shared across entry and all lazy feature chunks;
          // pin to its own tiny chunk while keeping per-locale dictionaries (`locales/*.ts`) lazy-split.
          if (
            id.includes('/packages/public-i18n/src/') &&
            !id.includes('/packages/public-i18n/src/locales/')
          ) {
            return 'i18n'
          }
          // Document-editor-only Tiptap extensions (table, markdown+marked, code-block-lowlight,
          // highlight, text-style, bubble/floating menus, math) split out so chat composers
          // only load lean `tiptap-core` without statically pulling `tiptap-editor-ext` or `hljs-core`.
          if (
            id.includes('node_modules/@tiptap/extension-table') ||
            id.includes('node_modules/@tiptap/pm/dist/tables') ||
            id.includes('node_modules/@tiptap/pm/tables') ||
            id.includes('node_modules/prosemirror-tables') ||
            id.includes('node_modules/@tiptap/markdown') ||
            id.includes('node_modules/@tiptap/extension-code-block-lowlight') ||
            id.includes('node_modules/@tiptap/extension-highlight') ||
            id.includes('node_modules/@tiptap/extension-text-style') ||
            id.includes('node_modules/@tiptap/extension-bubble-menu') ||
            id.includes('node_modules/@tiptap/extension-floating-menu') ||
            id.includes('node_modules/@tiptap/react/dist/menus')
          ) {
            return 'tiptap-editor-ext'
          }
          if (id.includes('node_modules/@tiptap') || id.includes('node_modules/prosemirror')) return 'tiptap-core'
          if (id.includes('node_modules/katex')) return 'katex'
          if (id.includes('highlight.js/lib/core') || id.includes('highlight.js/es/core')) return 'hljs-core'
          if (id.includes('node_modules/lowlight') || id.includes('node_modules/highlight.js')) return 'highlight'
          if (id.includes('node_modules/sucrase')) return 'sandbox-compiler'
          if (
            id.includes('node_modules/@codemirror/lang-javascript') ||
            id.includes('node_modules/@lezer/javascript')
          ) {
            return 'codemirror-lang-javascript'
          }
          if (
            id.includes('node_modules/@codemirror/lang-markdown') ||
            id.includes('node_modules/@lezer/markdown')
          ) {
            return 'codemirror-lang-markdown'
          }
          if (
            id.includes('node_modules/@codemirror/lang-json') ||
            id.includes('node_modules/@lezer/json')
          ) {
            return 'codemirror-lang-json'
          }
          if (
            id.includes('node_modules/@codemirror/view') ||
            id.includes('node_modules/@codemirror/state') ||
            id.includes('node_modules/@codemirror/commands') ||
            id.includes('node_modules/@codemirror/language/') ||
            id.includes('node_modules/@lezer/common') ||
            id.includes('node_modules/@lezer/highlight') ||
            id.includes('node_modules/@lezer/lr')
          ) {
            return 'codemirror'
          }
        },
      },
    },
  },
  esbuild: { jsxDev: false },
  define: isVitest ? {} : { 'process.env.NODE_ENV': JSON.stringify('production') },
  optimizeDeps: {
    esbuildOptions: {
      jsx: 'automatic',
      jsxDev: false,
      define: isVitest ? {} : { 'process.env.NODE_ENV': '"production"' },
      // Production React without minify leaves `throw new Error("^_^")` in checkDCE.
      // React DevTools then reports that dead code elimination was not applied.
      minify: true,
    },
  },
  resolve: {
    alias: {
      'react/jsx-dev-runtime': join(root, 'jsx-prod-dev-runtime.ts'),
    },
    // packages/** 下的 tsc 旁路 .js 是 gitignore 的产物，可能比 .ts 旧。
    // 无扩展名 import 先试 .ts/.tsx，避免测试/开发读到过期的编译结果。
    extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.json'],
  },
  server: {
    port: webPort,
    // Pages may be served through the API host (3141/3151), which only upgrades
    // application /ws connections. HMR must connect directly to Vite's port.
    hmr: { clientPort: webPort },
    strictPort: true,
    host: true,
    watch: {
      // 商店插件产物、沙箱源码与不可变版本快照写在仓库根，不能触发 Vite 整页刷新
      ignored: ['**/.plugin/**', '**/.plugin-dev/**', '**/.plugin-versions/**'],
    },
    proxy: {
      '/api': `http://127.0.0.1:${process.env.BIU_API_PORT || '3141'}`,
      '/ws': { target: `ws://127.0.0.1:${process.env.BIU_API_PORT || '3141'}`, ws: true },
    },
  },
  test: {
    environment: 'jsdom',
    exclude: [...configDefaults.exclude, 'pack-host/**', 'release/**'],
    // 单测里显式写 './fields' 时也走 .ts，不受旧 .js 副产物影响
    resolve: { extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.json'] },
    environmentMatchGlobs: [
      ['host/**', 'node'],
      ['packages/host-*/**', 'node'],
      ['packages/cap-*/src/host/**', 'node'],
      ['packages/core-*/src/host/**', 'node'],
      ['packages/type-*/**', 'node'],
      ['packages/public-*/**/*.test.ts', 'node'],
      ['packages/biu-ui/**/*.test.ts', 'node'],
      ['packages/web-client/**/*.test.ts', 'node'],
      ['scripts/**', 'node'],
    ],
  },
  }
})
