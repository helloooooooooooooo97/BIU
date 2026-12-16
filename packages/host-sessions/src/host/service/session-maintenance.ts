import type { Context } from 'cordis'
import type { LlmMessage } from '@biu/host-llm'
import { currentPromptLocale, normalizePromptLocale } from '@biu/host-runtime/data-paths'
import { getChatPort, getDatabasePort, getLlmPort } from '@biu/host-runtime/ports'
import type { SessionRecord } from '@biu/types/session'
import { rebuildHealedEvents, type RebuildHealedEventsOptions } from '../session-heal.ts'
import {
  formatUserMessagesForTitle,
  lastUserMessages,
  sanitizeGeneratedTitle,
  titlePromptForLocale,
} from '../sessions-collection.ts'
import { hasDefaultSessionTitle } from './context-budget.ts'
import { estimateRecordBytes, markForceReplace } from './record-helpers.ts'

export interface SessionMaintenanceCallbacks {
  isDisposed: () => boolean
  isActive: (id: string) => boolean
  runWithObs: <T>(label: string, fn: () => T) => T
  listIds: () => Promise<string[]>
  peek: (id: string) => SessionRecord | undefined
  get: (id: string) => Promise<SessionRecord | undefined>
  require: (id: string) => Promise<SessionRecord>
  rename: (id: string, title: string) => Promise<SessionRecord>
  evictDerived: (id: string) => void
  setCacheWithBytes: (id: string, record: SessionRecord, bytes: number) => void
  saveRecord: (record: SessionRecord) => Promise<unknown>
  persist: (record: SessionRecord) => Promise<void>
}

export class SessionMaintenanceController {
  private healInFlight: Promise<void> | null = null
  private autoRenaming = new Set<string>()

  constructor(
    private readonly ctx: Context,
    private readonly cb: SessionMaintenanceCallbacks,
  ) {}

  /**
   * 启动时把磁盘上崩溃残留的 partial / 未闭合 turn 修完并写回。
   * 优先通过单次轻量索引扫描只捞取需要修复的候选会话，并以批量查询加载，
   * 避免启动时把全库空闲历史会话逐条加载并重放事件流。
   */
  async healPersistedLogs(): Promise<void> {
    if (this.healInFlight) return this.healInFlight
    const task = this.cb
      .runWithObs('boot:sessions', async () => {
        if (this.cb.isDisposed()) return
        // 让出事件循环，登录和第一次打开会话不用等启动扫描完成。
        await new Promise((resolve) => setImmediate(resolve))
        if (this.cb.isDisposed()) return

        let candidateIds: string[] | undefined
        if (typeof this.ctx.sessionStore.findHealCandidateIds === 'function') {
          try {
            candidateIds = await this.ctx.sessionStore.findHealCandidateIds()
          } catch {
            return
          }
        }

        if (candidateIds === undefined) {
          try {
            candidateIds = await this.cb.listIds()
          } catch {
            return
          }
        }

        if (this.cb.isDisposed() || candidateIds.length === 0) return

        const healColdRecord = async (record: SessionRecord) => {
          if (this.cb.isDisposed() || this.cb.isActive(record.id)) return
          const rebuilt = rebuildHealedEvents(record.events)
          if (!rebuilt) return
          if (this.cb.isDisposed() || this.cb.isActive(record.id)) return
          record.events = rebuilt
          markForceReplace(record)
          this.cb.evictDerived(record.id)
          await this.cb.saveRecord(record)
          this.ctx
            .logger('sessions')
            .info(`healed interrupted session log session=${record.id} events=${rebuilt.length}`)
        }

        const HEAL_BATCH_SIZE = 16
        for (let offset = 0; offset < candidateIds.length; offset += HEAL_BATCH_SIZE) {
          if (this.cb.isDisposed()) return
          if (offset > 0) {
            await new Promise((resolve) => setImmediate(resolve))
            if (this.cb.isDisposed()) return
          }
          const batchIds = candidateIds
            .slice(offset, offset + HEAL_BATCH_SIZE)
            .filter((id) => !this.cb.isActive(id))
          if (batchIds.length === 0) continue

          if (typeof this.ctx.sessionStore.loadMany === 'function') {
            try {
              const loaded = await this.ctx.sessionStore.loadMany(batchIds)
              for (const record of loaded.values()) {
                try {
                  await healColdRecord(record)
                } catch {
                  /* 单条坏日志不挡启动 */
                }
              }
              continue
            } catch {
              /* 批量读取中存在单条坏记录时退回逐条容错加载 */
            }
          }

          for (const id of batchIds) {
            if (this.cb.isDisposed()) return
            if (this.cb.isActive(id)) continue
            try {
              const record = await this.ctx.sessionStore.load(id)
              if (record) await healColdRecord(record)
            } catch {
              /* 单条坏日志不挡启动 */
            }
          }
        }
      })
      .finally(() => {
        if (this.healInFlight === task) this.healInFlight = null
      })
    this.healInFlight = task
    return task
  }

  /**
   * 从磁盘拉起时：强行闭合未结束的 step/turn。
   * 重启后进程内 agent 已空，但日志若仍开着 turn，UI/Live 会一直显示 running，再发消息也会叠 turn。
   */
  async healOpenTurnsOnLoad(record: SessionRecord): Promise<SessionRecord> {
    const rebuilt = rebuildHealedEvents(record.events)
    if (!rebuilt) return record
    record.events = rebuilt
    markForceReplace(record)
    this.cb.evictDerived(record.id)
    await this.cb.persist(record)
    this.ctx
      .logger('sessions')
      .info(`healed interrupted session log session=${record.id} events=${rebuilt.length}`)
    return record
  }

  /** 进程内也修一次崩溃残留（缺 tool/result），不只等下次从磁盘 load。 */
  async healOpenLog(id: string, opts?: RebuildHealedEventsOptions): Promise<boolean> {
    const record = await this.cb.require(id)
    const rebuilt = rebuildHealedEvents(record.events, Date.now(), opts)
    if (!rebuilt) return false
    record.events = rebuilt
    markForceReplace(record)
    this.cb.evictDerived(id)
    this.cb.setCacheWithBytes(id, record, estimateRecordBytes(record))
    await this.cb.saveRecord(record)
    return true
  }

  /**
   * 首个完整回复结束后自动触发 `/agents/<id>` 的 `rename` 动作起名：
   * - 仅在首轮完成（completedTurns === 1）且标题仍为默认名时触发，不覆盖用户显式命名；
   * - 优先走 `database.action('/agents/<id>', 'rename', { onlyIfUnchanged: true })`，复用同一套命名逻辑并自动广播列表刷新；
   * - 失败静默忽略，绝不阻断或污染主对话。
   */
  async autoRenameOnFirstReply(id: string, locale?: string | null): Promise<string | null> {
    if (this.autoRenaming.has(id) || this.cb.isDisposed()) return null
    return this.cb.runWithObs('sessions:auto-rename', async () => {
      let record: SessionRecord | undefined
      try {
        record = await this.cb.get(id)
      } catch {
        return null
      }
      if (!record) return null
      const completedTurns = record.events.filter(
        (event) => event.type === 'turn/end' && event.reason === 'complete',
      ).length
      if (completedTurns !== 1) return null
      if (!hasDefaultSessionTitle(record)) return null
      const userMessages = lastUserMessages(record.events)
      if (!userMessages.length) return null

      const resolvedLocale =
        normalizePromptLocale(locale) ??
        currentPromptLocale() ??
        normalizePromptLocale(record.config?.locale)

      this.autoRenaming.add(id)
      try {
        const database = getDatabasePort(this.ctx)
        if (database?.action) {
          const res = await database.action(`/agents/${id}`, 'rename', {
            onlyIfUnchanged: true,
            ...(resolvedLocale ? { locale: resolvedLocale } : {}),
          })
          const title = String(res?.result?.title ?? '').trim()
          return res?.result?.skipped ? null : title || null
        }
        const initialTitle = record.config?.title?.trim() ?? ''
        const title = sanitizeGeneratedTitle(
          await this.suggestTitleFromUserMessages(id, userMessages, resolvedLocale),
        )
        if (!title) return null
        const latest = await this.cb.get(id)
        if (!latest || (latest.config?.title?.trim() ?? '') !== initialTitle) return null
        await this.cb.rename(id, title)
        return title
      } catch {
        return null
      } finally {
        this.autoRenaming.delete(id)
      }
    })
  }

  async suggestTitleFromUserMessages(
    id: string,
    messages: Array<{ text: string; ts: number }>,
    locale?: string | null,
  ): Promise<string> {
    const chat = getChatPort(this.ctx)
    const llm = getLlmPort(this.ctx)
    if (!chat?.resolveLlm || !llm?.forConfig) throw new Error('模型未就绪')
    const config = chat.resolveLlm<{
      apiKey?: string
      model?: string
      provider?: string
      baseUrl?: string
      thinking?: string
    }>(id)
    if (!String(config.apiKey ?? '').trim()) throw new Error('未配置模型 API Key')
    const numbered = formatUserMessagesForTitle(messages)
    const resolvedLocale =
      normalizePromptLocale(locale) ??
      currentPromptLocale() ??
      normalizePromptLocale(this.cb.peek(id)?.config?.locale)
    const client = llm.forConfig<
      {
        provider: string
        apiKey: string
        model: string
        baseUrl?: string
        thinking?: 'enabled' | 'disabled'
      },
      { chat: (messages: LlmMessage[], tools?: unknown[]) => Promise<{ content?: string | null }> }
    >({
      ...config,
      provider: config.provider ?? '',
      apiKey: config.apiKey ?? '',
      model: config.model ?? '',
      thinking: 'disabled',
    })
    const reply = await client.chat(
      [
        { role: 'system', content: titlePromptForLocale(resolvedLocale) },
        { role: 'user', content: numbered },
      ],
      [],
    )
    const title = sanitizeGeneratedTitle(String(reply.content ?? ''))
    if (!title) throw new Error('模型没有给出标题')
    return title
  }
}
