import './emoji-board.css'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react'

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect
import { createPortal } from 'react-dom'
import { t as translate } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { apiFetch } from '@biu/web-client/api-client'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'
import { ensureStyleTag } from './style-tag.ts'
import { useFloatingPosition } from './floating-position.ts'
import { HeadlessDismiss } from './headless-dismiss.tsx'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from './overlay-portal.ts'
import {
  RECORD_ICON_COLORS,
  RECORD_ICON_DEFS,
  RecordIconView,
  RecordSvgGlyph,
  formatRecordImageIcon,
  formatRecordSvgIcon,
  isSafeRecordIconUrl,
  parseRecordIcon,
  type RecordIconColorId,
} from './record-icon.tsx'

ensureBiuUiLocales()

type EmojiEntry = { e: string; k: string }
type EmojiCategory = { id: string; items: readonly EmojiEntry[] }

const EMOJI_CATEGORIES: readonly EmojiCategory[] = [
  {
    id: 'popular',
    items: [
      { e: '✨', k: 'sparkles 闪光 灵感 ai' },
      { e: '📄', k: 'page doc file 文档 页面' },
      { e: '📝', k: 'memo note write 笔记 写作' },
      { e: '📚', k: 'books wiki library 书籍 知识库' },
      { e: '🚀', k: 'rocket launch ship 火箭 发布' },
      { e: '💡', k: 'bulb idea 想法 点子 灵感' },
      { e: '🎯', k: 'target goal okr 目标 专注' },
      { e: '⚡', k: 'bolt fast zap 闪电 效率' },
      { e: '🔥', k: 'fire hot 火焰 热门' },
      { e: '⭐', k: 'star favorite 星标 重要' },
      { e: '✅', k: 'check done ok 完成 对勾' },
      { e: '📌', k: 'pin 置顶 图钉' },
      { e: '🧠', k: 'brain think 大脑 思考 知识' },
      { e: '💬', k: 'chat message 对话 沟通' },
      { e: '🎉', k: 'party celebrate 庆祝 派对' },
      { e: '❤️', k: 'heart love 喜爱 爱心' },
    ],
  },
  {
    id: 'work',
    items: [
      { e: '📁', k: 'folder 文件夹 目录' },
      { e: '🗂️', k: 'index cards 档案 分类' },
      { e: '📦', k: 'package box 包 盒子 交付' },
      { e: '🔖', k: 'bookmark 书签 收藏' },
      { e: '📋', k: 'clipboard 清单 剪贴板' },
      { e: '🗒️', k: 'notepad 便签 记事' },
      { e: '📓', k: 'notebook 笔记本' },
      { e: '📖', k: 'open book 阅读 手册' },
      { e: '📊', k: 'chart bar 图表 统计 数据' },
      { e: '📈', k: 'chart up 增长 趋势' },
      { e: '📉', k: 'chart down 下降 复盘' },
      { e: '📅', k: 'calendar 日历 日程 计划' },
      { e: '⏰', k: 'clock alarm 时间 提醒' },
      { e: '💼', k: 'briefcase 工作 商务 职场' },
      { e: '🧾', k: 'receipt 账单 发票 财务' },
      { e: '📬', k: 'mailbox 邮件 收件箱' },
      { e: '🔍', k: 'search 搜索 查找 调研' },
      { e: '📎', k: 'paperclip 附件 回形针' },
      { e: '🏷️', k: 'tag label 标签' },
      { e: '🗂', k: 'dividers 归档' },
      { e: '📐', k: 'ruler 设计 规范 尺寸' },
      { e: '🗓️', k: 'planner 排期 周报' },
      { e: '🏛️', k: 'architecture 组织 架构' },
      { e: '🤝', k: 'handshake 合作 协作' },
    ],
  },
  {
    id: 'tech',
    items: [
      { e: '💻', k: 'laptop code dev 电脑 开发 代码' },
      { e: '🛠️', k: 'tools build 工具 构建 工程' },
      { e: '⚙️', k: 'gear settings 设置 配置' },
      { e: '🧩', k: 'puzzle plugin 插件 模块 拼图' },
      { e: '🧪', k: 'lab test 实验 测试' },
      { e: '🧬', k: 'dna 基因 底层' },
      { e: '🤖', k: 'robot ai agent 机器人 智能体' },
      { e: '🎨', k: 'palette design art 设计 绘画 配色' },
      { e: '🪄', k: 'wand magic 魔法 生成' },
      { e: '🧱', k: 'brick 积木 基础 组件' },
      { e: '🔮', k: 'crystal 预测 洞察' },
      { e: '🛰️', k: 'satellite 卫星 通信' },
      { e: '🌐', k: 'globe web 网络 全球' },
      { e: '🔒', k: 'lock security 安全 私密' },
      { e: '🔑', k: 'key 密钥 钥匙' },
      { e: '🐛', k: 'bug 缺陷 调试' },
      { e: '🛡️', k: 'shield 防护 权限' },
      { e: '📡', k: 'signal 广播 接口' },
      { e: '🎬', k: 'video film 视频 影视' },
      { e: '📷', k: 'camera photo 摄影 相机' },
      { e: '🎵', k: 'music audio 音乐 音频' },
      { e: '🎧', k: 'headphone 播客 耳机' },
      { e: '🎮', k: 'game 游戏 互动' },
      { e: '🖋️', k: 'pen 钢笔 创作' },
    ],
  },
  {
    id: 'nature',
    items: [
      { e: '🌱', k: 'seedling 成长 发芽 新手' },
      { e: '🌿', k: 'herb 植物 清新' },
      { e: '🍀', k: 'clover 幸运 四叶草' },
      { e: '🌲', k: 'tree forest 森林 树木' },
      { e: '🌸', k: 'sakura blossom 樱花 花' },
      { e: '🌻', k: 'sunflower 向日葵' },
      { e: '☀️', k: 'sun 太阳 晴天 日常' },
      { e: '🌙', k: 'moon 月亮 夜晚' },
      { e: '🌈', k: 'rainbow 彩虹 色彩' },
      { e: '🌊', k: 'wave ocean 海浪 海洋' },
      { e: '⛰️', k: 'mountain 山脉 户外' },
      { e: '❄️', k: 'snow 雪 冬天' },
      { e: '☁️', k: 'cloud 云 轻盈' },
      { e: '🌌', k: 'galaxy 星空 银河' },
      { e: '☕', k: 'coffee 咖啡 休息' },
      { e: '🍵', k: 'tea 茶 生活' },
      { e: '🏠', k: 'home house 主页 家' },
      { e: '🌍', k: 'earth world 地球 旅行' },
      { e: '✈️', k: 'plane travel 飞机 出行' },
      { e: '🧭', k: 'compass 指南针 探索' },
      { e: '⛺', k: 'camp 露营' },
      { e: '🪴', k: 'plant 盆栽 桌面' },
      { e: '🕯️', k: 'candle 氛围 专注' },
      { e: '🚲', k: 'bike 骑行 通勤' },
    ],
  },
  {
    id: 'mood',
    items: [
      { e: '😊', k: 'smile happy 微笑 开心' },
      { e: '😎', k: 'cool 酷 自信' },
      { e: '🤩', k: 'star eyes 惊喜 热爱' },
      { e: '🤔', k: 'thinking 思考 疑问' },
      { e: '🥳', k: 'party 欢呼 庆祝' },
      { e: '🙌', k: 'hands 赞 致敬' },
      { e: '👏', k: 'clap 鼓掌 认可' },
      { e: '👍', k: 'thumb up 赞 同意' },
      { e: '👋', k: 'wave hello 你好 欢迎' },
      { e: '🫶', k: 'heart hands 感谢 温暖' },
      { e: '👩‍💻', k: 'developer 工程师 程序员' },
      { e: '🧑‍🎨', k: 'artist 设计师 创作者' },
      { e: '🧑‍🚀', k: 'astronaut 宇航员 探索' },
      { e: '🦊', k: 'fox 狐狸 灵动' },
      { e: '🐱', k: 'cat 猫咪 可爱' },
      { e: '🦉', k: 'owl 猫头鹰 智慧' },
    ],
  },
  {
    id: 'symbols',
    items: [
      { e: '🏆', k: 'trophy 奖杯 里程碑' },
      { e: '🥇', k: 'medal 第一 优秀' },
      { e: '💎', k: 'gem 宝石 精华' },
      { e: '🚩', k: 'flag 旗帜 标记' },
      { e: '⚠️', k: 'warning 警告 注意' },
      { e: '❗', k: 'important 重要 紧急' },
      { e: '❓', k: 'question 问题 FAQ' },
      { e: '🔔', k: 'bell 通知 铃铛' },
      { e: '📣', k: 'megaphone 公告 宣发' },
      { e: '🔗', k: 'link 链接 引用' },
      { e: '♻️', k: 'recycle 循环 迭代' },
      { e: '🔵', k: 'blue circle 蓝' },
      { e: '🟢', k: 'green circle 绿' },
      { e: '🟠', k: 'orange circle 橙' },
      { e: '🟣', k: 'purple circle 紫' },
      { e: '⚫', k: 'black circle 黑' },
    ],
  },
] as const

const ALL_EMOJIS = EMOJI_CATEGORIES.flatMap((c) => c.items)
const PICKER_WIDTH = 340
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024

type BoardTab = 'emoji' | 'icon' | 'avatar'

const STYLE_ID = 'biu-public-ui-emoji-board'
const CSS = `
.fsdb-emoji-picker.biu-icon-board{width:${PICKER_WIDTH}px;max-width:calc(100vw - 16px);padding:0;border-radius:12px;border:1px solid color-mix(in srgb,var(--biu-color-border,rgba(0,0,0,.12)) 90%,transparent);background:var(--biu-color-surface,#ffffff);color:var(--biu-color-text,#18181b);box-shadow:var(--biu-shadow-popover,0 14px 36px rgba(15,23,42,.14),0 2px 6px rgba(15,23,42,.06));display:flex;flex-direction:column;overflow:hidden}
.biu-icon-board-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:8px 10px 0;border-bottom:1px solid color-mix(in srgb,var(--biu-color-border,rgba(0,0,0,.09)) 85%,transparent)}
.biu-icon-board-tabs{display:flex;align-items:center;gap:2px}
.biu-icon-board-tab{position:relative;border:0;background:transparent;color:var(--biu-color-text-subtle,#71717a);font-size:12.5px;font-weight:500;padding:6px 9px 9px;cursor:pointer;border-radius:6px 6px 0 0;transition:color .12s ease}
.biu-icon-board-tab:hover{color:var(--biu-color-text,#18181b)}
.biu-icon-board-tab.is-on{color:var(--biu-color-text,#18181b);font-weight:600}
.biu-icon-board-tab.is-on::after{content:"";position:absolute;left:8px;right:8px;bottom:0;height:2px;border-radius:2px;background:var(--biu-color-text,#18181b)}
.biu-icon-board-head-actions{display:flex;align-items:center;gap:2px;padding-bottom:6px}
.biu-icon-board-action{width:28px;height:28px;padding:0;border:0;background:transparent;color:var(--biu-color-text-subtle,#71717a);border-radius:6px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;line-height:1}
.biu-icon-board-action:hover{background:var(--biu-color-bg-hover,rgba(0,0,0,.05));color:var(--biu-color-text,#18181b)}
.biu-icon-board-tools{padding:9px 10px 6px;display:flex;flex-direction:column;gap:8px}
.biu-icon-board-search{width:100%;height:30px;border-radius:7px;border:1px solid color-mix(in srgb,var(--biu-color-border,rgba(0,0,0,.12)) 90%,transparent);background:color-mix(in srgb,var(--biu-color-bg-hover,rgba(0,0,0,.04)) 65%,transparent);color:var(--biu-color-text,#18181b);padding:0 10px;font-size:12.5px;outline:none;box-sizing:border-box}
.biu-icon-board-search:focus{border-color:color-mix(in srgb,var(--biu-color-emphasis,#2563eb) 65%,transparent);background:var(--biu-color-surface,#ffffff)}
.biu-icon-board-swatches{display:flex;align-items:center;gap:6px;padding:1px 2px;flex-wrap:wrap}
.biu-icon-board-swatch{width:18px;height:18px;border-radius:999px;border:1.5px solid transparent;padding:0;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;background:transparent;transition:transform .12s ease}
.biu-icon-board-swatch:hover{transform:scale(1.12)}
.biu-icon-board-swatch.is-on{border-color:var(--biu-color-text,#18181b)}
.biu-icon-board-swatch-dot{width:12px;height:12px;border-radius:999px;display:block}
.biu-icon-board-body{overflow-y:auto;padding:4px 10px 10px;max-height:278px;display:flex;flex-direction:column;gap:10px}
.biu-icon-board-group-title{font-size:11px;font-weight:600;color:var(--biu-color-text-subtle,#71717a);padding:2px 2px 5px;letter-spacing:.02em}
.biu-icon-board-grid{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:2px}
.biu-icon-board-grid.is-icons{grid-template-columns:repeat(8,minmax(0,1fr));gap:4px}
.biu-icon-board-cell{width:100%;aspect-ratio:1/1;border:0;border-radius:7px;background:transparent;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:20px;line-height:1;transition:background .1s ease,transform .1s ease}
.biu-icon-board-cell:hover{background:var(--biu-color-bg-hover,rgba(0,0,0,.06));transform:scale(1.06)}
.biu-icon-board-cell.is-on{background:color-mix(in srgb,var(--biu-color-emphasis,#2563eb) 14%,transparent)}
.biu-icon-board-empty{padding:28px 12px;text-align:center;font-size:12.5px;color:var(--biu-color-text-subtle,#71717a)}
.biu-icon-board-avatar-pane{padding:12px;display:flex;flex-direction:column;gap:11px}
.biu-icon-board-shape-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.biu-icon-board-shape-label{font-size:12px;color:var(--biu-color-text-subtle,#71717a)}
.biu-icon-board-seg{display:inline-flex;padding:2px;border-radius:8px;background:color-mix(in srgb,var(--biu-color-bg-hover,rgba(0,0,0,.05)) 85%,transparent);gap:2px}
.biu-icon-board-seg-btn{border:0;background:transparent;color:var(--biu-color-text-subtle,#71717a);font-size:11.5px;font-weight:500;padding:4px 9px;border-radius:6px;cursor:pointer}
.biu-icon-board-seg-btn.is-on{background:var(--biu-color-surface,#ffffff);color:var(--biu-color-text,#18181b);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.biu-icon-board-dropzone{border:1.5px dashed color-mix(in srgb,var(--biu-color-border,rgba(0,0,0,.18)) 95%,transparent);border-radius:10px;padding:16px 12px;text-align:center;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:6px;background:color-mix(in srgb,var(--biu-color-bg-hover,rgba(0,0,0,.03)) 60%,transparent);transition:border-color .14s ease,background .14s ease}
.biu-icon-board-dropzone:hover,.biu-icon-board-dropzone.is-drag{border-color:var(--biu-color-emphasis,#2563eb);background:color-mix(in srgb,var(--biu-color-emphasis,#2563eb) 7%,transparent)}
.biu-icon-board-drop-title{font-size:12.5px;font-weight:600;color:var(--biu-color-text,#18181b)}
.biu-icon-board-drop-hint{font-size:11px;color:var(--biu-color-text-subtle,#71717a)}
.biu-icon-board-url-row{display:flex;gap:6px}
.biu-icon-board-apply{flex:none;height:30px;padding:0 12px;border:0;border-radius:7px;background:var(--biu-color-text,#18181b);color:var(--biu-color-surface,#ffffff);font-size:12px;font-weight:600;cursor:pointer}
.biu-icon-board-apply:disabled{opacity:.42;cursor:not-allowed}
.biu-icon-board-preview-bar{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--biu-color-bg-hover,rgba(0,0,0,.04)) 70%,transparent)}
.biu-icon-board-preview-meta{min-width:0;flex:1;font-size:11.5px;color:var(--biu-color-text-subtle,#71717a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.biu-icon-board-err{font-size:11.5px;color:#dc2626}
`

function ensureEmojiBoardStyle() {
  ensureStyleTag(STYLE_ID, CSS)
}

function sanitizeImageFileName(file: File, prefix = 'avatar'): string {
  const mime = (file.type || '').toLowerCase()
  const extFromName = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')).toLowerCase() : ''
  const ext =
    ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(extFromName)
      ? extFromName
      : mime === 'image/jpeg'
        ? '.jpg'
        : mime === 'image/webp'
          ? '.webp'
          : mime === 'image/gif'
            ? '.gif'
            : mime === 'image/svg+xml'
              ? '.svg'
              : '.png'
  return `${prefix}-${Date.now().toString(36)}${ext}`
}

async function fileToResizedDataUrl(file: File, maxDim = 256): Promise<string> {
  if (file.type === 'image/svg+xml' || typeof createImageBitmap !== 'function') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(new Error(translate('emojiBoard.readImageFailed', undefined, { ns: BIU_UI_I18N_NS })))
      reader.readAsDataURL(file)
    })
  }
  try {
    const bmp = await createImageBitmap(file)
    const scale = Math.min(1, maxDim / Math.max(bmp.width || 1, bmp.height || 1))
    const w = Math.max(1, Math.round(bmp.width * scale))
    const h = Math.max(1, Math.round(bmp.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas unavailable')
    ctx.drawImage(bmp, 0, 0, w, h)
    bmp.close()
    const webp = canvas.toDataURL('image/webp', 0.86)
    return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/png')
  } catch {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(new Error(translate('emojiBoard.readImageFailed', undefined, { ns: BIU_UI_I18N_NS })))
      reader.readAsDataURL(file)
    })
  }
}

async function uploadAvatarFile(file: File, resourcePath?: string): Promise<string> {
  if (resourcePath) {
    const name = sanitizeImageFileName(file, 'avatar')
    const url = `/api/db/file/hash/${encodeURIComponent(name)}?path=${encodeURIComponent(resourcePath)}`
    try {
      const res = await apiFetch(url, {
        method: 'PUT',
        headers: { 'content-type': file.type || 'application/octet-stream' },
        body: file,
      })
      if (res.ok) {
        const body = (await res.json()) as { href?: string; name?: string }
        if (body.href) return body.href
        if (body.name) return `/api/db/file/${encodeURIComponent(body.name)}`
      }
    } catch {
      // Fall back to resized inline data URL when asset upload endpoint is unavailable.
    }
  }
  return fileToResizedDataUrl(file, 256)
}

function ShuffleIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 2.5h2.5V5" />
      <path d="M2.5 11.5 13.5 2.5" />
      <path d="M11 13.5h2.5V11" />
      <path d="M9.5 9.5 13.5 13.5" />
      <path d="M2.5 4.5 6.5 7.5" />
    </svg>
  )
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 4.5h11" />
      <path d="M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5" />
      <path d="M4 4.5l.6 8.2a1.2 1.2 0 0 0 1.2 1.1h4.4a1.2 1.2 0 0 0 1.2-1.1l.6-8.2" />
      <path d="M6.75 7.5v3.5" />
      <path d="M9.25 7.5v3.5" />
    </svg>
  )
}

function UploadCloudIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 16V7" />
      <path d="m8.5 10.5 3.5-3.5 3.5 3.5" />
      <path d="M20 16.5A4.5 4.5 0 0 0 18 8h-1.2A7 7 0 1 0 4 14.5" />
      <path d="M5 19h14" />
    </svg>
  )
}

async function resolveUploadedAvatar(
  file: File,
  avatarShape: 'rounded' | 'circle',
  onUploadImage?: (file: File) => Promise<string>,
  resourcePath?: string,
): Promise<{ ok: true; uploadedUrl: string; encoded: string } | { ok: false; error: string }> {
  try {
    const uploadedUrl = onUploadImage ? await onUploadImage(file) : await uploadAvatarFile(file, resourcePath)
    const encoded = formatRecordImageIcon(uploadedUrl, avatarShape)
    if (!encoded) return { ok: false, error: translate('emojiBoard.invalidUploadedUrl', undefined, { ns: BIU_UI_I18N_NS }) }
    return { ok: true, uploadedUrl, encoded }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : translate('emojiBoard.uploadImageFailed', undefined, { ns: BIU_UI_I18N_NS }) }
  }
}

export function RecordEmojiBoard({
  anchor,
  value,
  resourcePath,
  onUploadImage,
  onPick,
  onClear,
  onClose,
}: {
  anchor: HTMLElement
  value?: string | null
  resourcePath?: string
  onUploadImage?: (file: File) => Promise<string>
  onPick: (emoji: string) => void
  onClear: () => void
  onClose: () => void
}) {
  const t = useT(BIU_UI_I18N_NS)
  useIsomorphicLayoutEffect(() => {
    ensureEmojiBoardStyle()
  }, [])
  const parsedCurrent = useMemo(() => parseRecordIcon(value), [value])
  const initialTab: BoardTab =
    parsedCurrent.kind === 'icon' ? 'icon' : parsedCurrent.kind === 'image' ? 'avatar' : 'emoji'

  const [tab, setTab] = useState<BoardTab>(initialTab)
  const [query, setQuery] = useState('')
  const [iconColor, setIconColor] = useState<RecordIconColorId>(
    parsedCurrent.kind === 'icon' ? parsedCurrent.colorId : 'gray',
  )
  const [avatarShape, setAvatarShape] = useState<'rounded' | 'circle'>(
    parsedCurrent.kind === 'image' ? parsedCurrent.shape : 'rounded',
  )
  const [avatarUrl, setAvatarUrl] = useState(parsedCurrent.kind === 'image' ? parsedCurrent.url : '')
  const [uploading, setUploading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState('')

  const boardRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const pos = useFloatingPosition(anchor, boardRef, {
    placement: 'bottom-start',
    offset: 6,
    padding: 8,
    fallbackWidth: PICKER_WIDTH,
    fallbackHeight: 372,
  })

  const trimmedQuery = query.trim().toLowerCase()

  const filteredEmojiCategories = useMemo(() => {
    if (!trimmedQuery) return EMOJI_CATEGORIES
    return EMOJI_CATEGORIES.map((group) => ({
      ...group,
      items: group.items.filter((item) => item.e.includes(trimmedQuery) || item.k.toLowerCase().includes(trimmedQuery)),
    })).filter((group) => group.items.length > 0)
  }, [trimmedQuery])

  const filteredIcons = useMemo(() => {
    if (!trimmedQuery) return RECORD_ICON_DEFS
    return RECORD_ICON_DEFS.filter(
      (def) =>
        def.id.includes(trimmedQuery) ||
        def.label.toLowerCase().includes(trimmedQuery) ||
        def.keywords.some((k) => k.toLowerCase().includes(trimmedQuery)),
    )
  }, [trimmedQuery])

  const selectedColorValue = useMemo(
    () => RECORD_ICON_COLORS.find((c) => c.id === iconColor)?.value ?? 'currentColor',
    [iconColor],
  )

  const handleRandom = () => {
    if (tab === 'icon') {
      const pick = RECORD_ICON_DEFS[Math.floor(Math.random() * RECORD_ICON_DEFS.length)]
      const colors = RECORD_ICON_COLORS.filter((c) => c.id !== 'default')
      const color = colors[Math.floor(Math.random() * colors.length)]
      if (pick) onPick(formatRecordSvgIcon(pick.id, color?.id ?? 'blue'))
      return
    }
    const pick = ALL_EMOJIS[Math.floor(Math.random() * ALL_EMOJIS.length)]
    if (pick) onPick(pick.e)
  }

  const handleFile = async (file: File | null | undefined) => {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setError(t('emojiBoard.invalidImageType'))
      return
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(t('emojiBoard.imageTooLarge'))
      return
    }
    setError('')
    setUploading(true)
    const result = await resolveUploadedAvatar(file, avatarShape, onUploadImage, resourcePath)
    if (result.ok) {
      setAvatarUrl(result.uploadedUrl)
      onPick(result.encoded)
    } else {
      setError(result.error)
    }
    setUploading(false)
  }

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    void handleFile(file)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer.files?.[0]
    void handleFile(file)
  }

  const applyAvatarUrl = () => {
    const clean = avatarUrl.trim()
    if (!isSafeRecordIconUrl(clean)) {
      setError(t('emojiBoard.invalidUrl'))
      return
    }
    setError('')
    onPick(formatRecordImageIcon(clean, avatarShape))
  }

  const previewEncoded = isSafeRecordIconUrl(avatarUrl.trim())
    ? formatRecordImageIcon(avatarUrl.trim(), avatarShape)
    : ''

  if (typeof document === 'undefined') return null
  return createPortal(
    <HeadlessDismiss onDismiss={onClose} inside={(node) => anchor.contains(node)}>
      <div
        ref={boardRef}
        className="fsdb-emoji-picker biu-icon-board is-fixed"
        data-biu-ignore
        role="dialog"
        aria-label={t('emojiBoard.dialogAria')}
        style={{
          left: pos.left,
          top: pos.top,
          maxHeight: pos.maxHeight,
          zIndex: overlayZ(OVERLAY_Z.menu, anchor),
        }}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="biu-icon-board-head">
          <div className="biu-icon-board-tabs" role="tablist" aria-label={t('emojiBoard.tabsAria')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'emoji'}
              className={`biu-icon-board-tab ${tab === 'emoji' ? 'is-on' : ''}`}
              onClick={() => setTab('emoji')}
            >
              Emoji
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'icon'}
              className={`biu-icon-board-tab ${tab === 'icon' ? 'is-on' : ''}`}
              onClick={() => setTab('icon')}
            >
              {t('emojiBoard.tabIcon')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'avatar'}
              className={`biu-icon-board-tab ${tab === 'avatar' ? 'is-on' : ''}`}
              onClick={() => setTab('avatar')}
            >
              {t('emojiBoard.tabAvatar')}
            </button>
          </div>
          <div className="biu-icon-board-head-actions">
            {tab !== 'avatar' && (
              <button
                type="button"
                className="biu-icon-board-action"
                title={t('emojiBoard.random')}
                aria-label={t('emojiBoard.random')}
                onClick={handleRandom}
              >
                <ShuffleIcon />
              </button>
            )}
            <button
              type="button"
              className="biu-icon-board-action fsdb-emoji-picker-clear"
              title={t('emojiBoard.removeIcon')}
              aria-label={t('emojiBoard.resetDefault')}
              onClick={onClear}
            >
              <TrashIcon />
            </button>
          </div>
        </div>

        {tab === 'emoji' && (
          <>
            <div className="biu-icon-board-tools">
              <input
                type="search"
                className="biu-icon-board-search"
                placeholder={t('emojiBoard.searchEmojiPlaceholder')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div className="biu-icon-board-body fsdb-emoji-picker-presets">
              {filteredEmojiCategories.length === 0 ? (
                <div className="biu-icon-board-empty">{t('emojiBoard.emptyEmoji')}</div>
              ) : (
                filteredEmojiCategories.map((group) => (
                  <div key={group.id}>
                    <div className="biu-icon-board-group-title">{t(`emojiBoard.category.${group.id}`)}</div>
                    <div className="biu-icon-board-grid">
                      {group.items.map((item) => (
                        <button
                          key={item.e}
                          type="button"
                          className={`biu-icon-board-cell fsdb-emoji-picker-item ${
                            parsedCurrent.kind === 'emoji' && parsedCurrent.emoji === item.e ? 'is-on' : ''
                          }`}
                          onClick={() => onPick(item.e)}
                        >
                          {item.e}
                        </button>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {tab === 'icon' && (
          <>
            <div className="biu-icon-board-tools">
              <input
                type="search"
                className="biu-icon-board-search"
                placeholder={t('emojiBoard.searchIconPlaceholder')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <div className="biu-icon-board-swatches" role="radiogroup" aria-label={t('emojiBoard.iconColorsAria')}>
                {RECORD_ICON_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="radio"
                    aria-checked={iconColor === c.id}
                    title={c.label}
                    aria-label={c.label}
                    className={`biu-icon-board-swatch ${iconColor === c.id ? 'is-on' : ''}`}
                    onClick={() => {
                      setIconColor(c.id)
                      if (parsedCurrent.kind === 'icon') {
                        onPick(formatRecordSvgIcon(parsedCurrent.iconId, c.id))
                      }
                    }}
                  >
                    <span className="biu-icon-board-swatch-dot" style={{ background: c.swatch }} />
                  </button>
                ))}
              </div>
            </div>
            <div className="biu-icon-board-body">
              {filteredIcons.length === 0 ? (
                <div className="biu-icon-board-empty">{t('emojiBoard.emptyIcon')}</div>
              ) : (
                <div className="biu-icon-board-grid is-icons">
                  {filteredIcons.map((def) => {
                    const active = parsedCurrent.kind === 'icon' && parsedCurrent.iconId === def.id
                    return (
                      <button
                        key={def.id}
                        type="button"
                        title={def.label}
                        aria-label={def.label}
                        className={`biu-icon-board-cell ${active ? 'is-on' : ''}`}
                        style={{ color: selectedColorValue }}
                        onClick={() => onPick(formatRecordSvgIcon(def.id, iconColor))}
                      >
                        <RecordSvgGlyph def={def} color="currentColor" size={18} />
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'avatar' && (
          <div className="biu-icon-board-avatar-pane">
            <div className="biu-icon-board-shape-row">
              <span className="biu-icon-board-shape-label">{t('emojiBoard.cropLabel')}</span>
              <div className="biu-icon-board-seg" role="radiogroup" aria-label={t('emojiBoard.avatarShapeAria')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={avatarShape === 'rounded'}
                  className={`biu-icon-board-seg-btn ${avatarShape === 'rounded' ? 'is-on' : ''}`}
                  onClick={() => {
                    setAvatarShape('rounded')
                    if (parsedCurrent.kind === 'image') onPick(formatRecordImageIcon(parsedCurrent.url, 'rounded'))
                  }}
                >
                  {t('emojiBoard.shapeRounded')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={avatarShape === 'circle'}
                  className={`biu-icon-board-seg-btn ${avatarShape === 'circle' ? 'is-on' : ''}`}
                  onClick={() => {
                    setAvatarShape('circle')
                    if (parsedCurrent.kind === 'image') onPick(formatRecordImageIcon(parsedCurrent.url, 'circle'))
                  }}
                >
                  {t('emojiBoard.shapeCircle')}
                </button>
              </div>
            </div>

            <div
              className={`biu-icon-board-dropzone ${dragging ? 'is-drag' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  fileInputRef.current?.click()
                }
              }}
              onDragOver={(event) => {
                event.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <UploadCloudIcon />
              <div className="biu-icon-board-drop-title">{uploading ? t('emojiBoard.uploadingAvatar') : t('emojiBoard.dropTitle')}</div>
              <div className="biu-icon-board-drop-hint">{t('emojiBoard.dropHint')}</div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={onFileChange}
              />
            </div>

            <div className="biu-icon-board-url-row">
              <input
                type="url"
                className="biu-icon-board-search"
                placeholder={t('emojiBoard.urlPlaceholder')}
                value={avatarUrl}
                onChange={(event) => {
                  setAvatarUrl(event.target.value)
                  if (error) setError('')
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    applyAvatarUrl()
                  }
                }}
              />
              <button
                type="button"
                className="biu-icon-board-apply"
                disabled={!avatarUrl.trim() || uploading}
                onClick={applyAvatarUrl}
              >
                {t('emojiBoard.apply')}
              </button>
            </div>

            {previewEncoded && (
              <div className="biu-icon-board-preview-bar">
                <RecordIconView value={previewEncoded} size={40} alt={t('emojiBoard.previewAlt')} />
                <div className="biu-icon-board-preview-meta">{t('emojiBoard.previewMeta')}</div>
              </div>
            )}

            {error && <div className="biu-icon-board-err">{error}</div>}
          </div>
        )}
      </div>
    </HeadlessDismiss>,
    overlayPortalRoot(anchor) ?? document.body,
  )
}
