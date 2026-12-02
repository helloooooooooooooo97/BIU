import './fsdb.css'

/**
 * File System 页面样式：已静态抽离至 fsdb.css，交由 Vite CSS 管线并行加载、压缩与长效缓存，
 * 不再将 270 KB CSS 字符串内联进 JS chunk 阻塞解析与执行。
 */
export function ensureFsdbStyle() {
  // No-op: Vite static CSS import loads fsdb.css alongside this module's chunk.
}
