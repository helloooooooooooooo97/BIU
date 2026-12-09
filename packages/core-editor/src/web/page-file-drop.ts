import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { collectPageImportFiles, importFilesIntoEditor } from './page-file-import.ts'

const pageFileDropKey = new PluginKey('page-file-drop')

/**
 * 编辑器拖拽导入扩展：
 * - `.md` / `.markdown`：解析为 Markdown 块插入（空页替换、非空页在落点插入）
 * - `.txt` / `.log`：按纯文本段落插入
 * - `.html` / `.htm`：上传为页面附件并插入内置 HTML 块
 * 图片文件不拦截，继续交给 `pageImage` 处理。
 */
export const pageFileDrop = Extension.create({
  name: 'pageFileDrop',

  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin({
        key: pageFileDropKey,
        props: {
          handleDrop(view, event) {
            if (!editor.isEditable) return false
            const files = collectPageImportFiles(event.dataTransfer?.files)
            if (!files.length) return false
            event.preventDefault()
            const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
            const pos = coords?.pos ?? editor.state.selection.to
            void importFilesIntoEditor(editor, files, { pos })
            return true
          },
        },
      }),
    ]
  },
})
