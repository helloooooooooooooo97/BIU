import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Page 编辑器样式源码：生产环境由 index.ts 静态 `import './editor.css'` 走 Vite CSS 管线；
 * 此导出仅供单元测试断言样式规则，生产构建不会将其打入 JS bundle。
 */
export const PAGE_EDITOR_STYLE = readFileSync(resolve(import.meta.dirname, './editor.css'), 'utf8')
