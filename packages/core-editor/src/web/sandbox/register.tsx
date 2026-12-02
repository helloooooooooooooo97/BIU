import { lazy, Suspense } from 'react'
import { createPageBlockId } from '../../page-block-fence.ts'
import { BASIC_BLOCK_TYPE, type BlockEditorService, type PageBlockViewProps } from '../service.ts'
import { markFreshSandboxAssets } from './page-file.ts'

const SANDBOX_DEFAULT_HEIGHT = 280
const SANDBOX_PLUGIN_NAME = 'page-sandbox'

const LazySandboxCard = lazy(() =>
  import('./block.tsx').then((m) => ({ default: m.SandboxCard })),
)

function newSandboxFiles() {
  const id = createPageBlockId()
  const files = { file: `assets/sandbox-${id}.jsx`, dataFile: `assets/sandbox-data-${id}.json` }
  markFreshSandboxAssets(files.file, files.dataFile)
  return files
}

function LazySandboxBlockView(props: PageBlockViewProps) {
  return (
    <Suspense fallback={<div className="page-block-loading" style={{ minHeight: SANDBOX_DEFAULT_HEIGHT }} />}>
      <LazySandboxCard {...props} />
    </Suspense>
  )
}

/**
 * 轻量注册沙箱块：仅在页面实际渲染沙箱块时按需加载 CodeMirror + sucrase 编译器分包，
 * 避免普通文档首开被迫下载解析 1.5MB+ 沙箱依赖。
 */
export function registerSandboxBlockLazy(blockEditor: BlockEditorService) {
  return blockEditor.registerBlock({
    kind: 'sandbox',
    plugin: SANDBOX_PLUGIN_NAME,
    label: '沙箱',
    blockType: BASIC_BLOCK_TYPE,
    blockTypeLabel: '基础模块',
    hint: '沙箱跑 React。围栏只写 {"file":"assets/sandbox-….jsx","dataFile":"assets/sandbox-data-….json"}。源码用 db_file 写 .jsx；要记住的数据用 biu.write 写到 dataFile 的 .json，不要写进源码或围栏',
    aliases: ['sandbox', '沙箱', 'Sandbox'],
    assets: ['file', 'dataFile'],
    defaults: () => ({ ...newSandboxFiles(), title: '沙箱', height: SANDBOX_DEFAULT_HEIGHT }),
    View: LazySandboxBlockView,
  })
}
