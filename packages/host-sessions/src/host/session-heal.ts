import type { SessionEvent, SessionEventBody } from '@biu/types/session'

export type OpenTurnStep = {
  openTurn: number | null
  openStep: { turn: number; step: number } | null
}

export interface RebuildHealedEventsOptions {
  /** 是否合成闭合末尾尚未结束的 step/turn（默认 true，供启动/加载恢复使用；回合中途修复应传 false）。 */
  closeOpenTurn?: boolean
}

const SESSION_FORCE_REPLACE = Symbol.for('biu.session.forceReplace')

const INTERRUPTED_TOOL_DETAIL =
  'interrupted: tool call was not completed (host restart or crash before tool/result)'

/** 扫描事件日志：未配对的 turn/start、step/start。 */
export function findOpenTurnStep(events: SessionEvent[]): OpenTurnStep {
  let openTurn: number | null = null
  let openStep: { turn: number; step: number } | null = null
  for (const event of events) {
    if (event.type === 'turn/start') {
      openTurn = event.turn
      openStep = null
      continue
    }
    if (event.type === 'step/start') {
      openTurn = event.turn
      openStep = { turn: event.turn, step: event.step }
      continue
    }
    if (event.type === 'step/end') {
      if (openStep && openStep.turn === event.turn && openStep.step === event.step) {
        openStep = null
      }
      continue
    }
    if (event.type === 'turn/end') {
      openTurn = null
      openStep = null
    }
  }
  return { openTurn, openStep }
}

/**
 * assistant/message.tool_calls 里尚未出现对应 tool/result 的 id。
 * 崩溃常停在「已写 tool_calls、未写 result」——下一轮 LLM 会拒收整段历史。
 */
export function findOrphanToolCalls(
  events: SessionEvent[],
): Array<{ id: string; name: string }> {
  const pending = new Map<string, string>()
  for (const event of events) {
    if (event.type === 'assistant/message' && event.tool_calls?.length) {
      for (const call of event.tool_calls) {
        pending.set(call.id, call.name)
      }
    } else if (event.type === 'tool/result' && !event.partial) {
      pending.delete(event.id)
    }
  }
  return [...pending.entries()].map(([id, name]) => ({ id, name }))
}

function orphanToolResultBodies(
  orphans: Array<{ id: string; name: string }>,
): SessionEventBody[] {
  return orphans.map((call) => ({
    type: 'tool/result',
    id: call.id,
    name: call.name,
    ok: false,
    detail: INTERRUPTED_TOOL_DETAIL,
  }))
}

function stripSeqTs(event: SessionEvent): SessionEventBody {
  const { seq: _seq, ts: _ts, ...body } = event
  return body as SessionEventBody
}

type ToolCallSpec = { id: string; name: string; arguments: string }

/** 按 tool_call id 去重（保留首次出现顺序，合并后续更完整的 name/arguments），防止 LLM 报 Duplicate tool_call_id。 */
export function dedupeToolCalls(calls: readonly ToolCallSpec[]): { items: ToolCallSpec[]; deduped: boolean } {
  const indexById = new Map<string, number>()
  const items: ToolCallSpec[] = []
  let deduped = false
  for (const call of calls) {
    const id = call?.id?.trim()
    if (!id) {
      deduped = true
      continue
    }
    const existingIdx = indexById.get(id)
    if (existingIdx !== undefined) {
      deduped = true
      const prev = items[existingIdx]!
      items[existingIdx] = {
        id,
        name: call.name?.trim() ? call.name : prev.name,
        arguments: call.arguments && call.arguments !== '{}' ? call.arguments : prev.arguments,
      }
      continue
    }
    indexById.set(id, items.length)
    items.push({ id, name: call.name, arguments: call.arguments })
  }
  return { items, deduped }
}

/**
 * 按对话顺序重建事件：
 * - 在带 tool_calls 的 assistant 之后、下一条 user/assistant 之前插入缺失的 tool/result
 * - 丢掉错位/重复的 tool/result（例如旧 heal 追加在日志末尾）
 * - 闭合未结束的 step/turn
 * - 重编 seq
 *
 * 无变更时返回 null。
 */
export function rebuildHealedEvents(
  events: SessionEvent[],
  now = Date.now(),
  opts?: RebuildHealedEventsOptions,
): SessionEvent[] | null {
  const out: SessionEvent[] = []
  const pending = new Map<string, string>()
  let pendingOrder: string[] = []
  const standaloneToolCalls = new Set<string>()
  let changed = false

  const push = (body: SessionEventBody, ts: number) => {
    out.push({ ...body, seq: out.length, ts } as SessionEvent)
  }

  /** 崩溃停在分片 result 时保留已流出的 detail，flush 时转成正式 tool/result。 */
  const partials = new Map<string, { name: string; ok: boolean; detail: string; ts: number }>()
  const ready = new Map<string, SessionEvent>()

  const emitReady = () => {
    while (pendingOrder.length && ready.has(pendingOrder[0]!)) {
      const id = pendingOrder.shift()!
      pending.delete(id)
      partials.delete(id)
      push(stripSeqTs(ready.get(id)!), ready.get(id)!.ts)
      ready.delete(id)
    }
  }

  const flushPending = () => {
    if (!pendingOrder.length) return
    changed = true
    for (const id of pendingOrder) {
      const name = pending.get(id) || id
      const finished = ready.get(id)
      if (finished) {
        push(stripSeqTs(finished), finished.ts)
        continue
      }
      const streamed = partials.get(id)
      if (streamed) {
        push(
          {
            type: 'tool/result',
            id,
            name: streamed.name || name,
            ok: false,
            detail: streamed.detail || INTERRUPTED_TOOL_DETAIL,
          },
          streamed.ts || now,
        )
      } else {
        push(orphanToolResultBodies([{ id, name }])[0]!, now)
      }
    }
    pending.clear()
    pendingOrder = []
    partials.clear()
    ready.clear()
  }

  for (const event of events) {
    if (event.type === 'tool/result') {
      if (event.partial) {
        if (pending.has(event.id)) {
          partials.set(event.id, {
            name: event.name || pending.get(event.id) || '',
            ok: event.ok,
            detail: event.detail,
            ts: event.ts,
          })
        }
        changed = true
        continue
      }
      if (!pending.has(event.id)) {
        if (standaloneToolCalls.has(event.id)) {
          standaloneToolCalls.delete(event.id)
          push(stripSeqTs(event), event.ts)
          continue
        }
        changed = true
        continue
      }
      ready.set(event.id, event)
      if (pendingOrder[0] !== event.id) changed = true
      emitReady()
      continue
    }

    if (event.type === 'user/message' || event.type === 'assistant/message') {
      flushPending()
      standaloneToolCalls.clear()
      if (event.type === 'assistant/message' && event.tool_calls?.length) {
        const { items, deduped } = dedupeToolCalls(event.tool_calls)
        if (deduped) changed = true
        const body = stripSeqTs(event)
        if (deduped && body.type === 'assistant/message') {
          const { tool_calls: _old, ...rest } = body
          push(items.length ? { ...rest, tool_calls: items } : rest, event.ts)
        } else {
          push(body, event.ts)
        }
        if (items.length) {
          pendingOrder = items.map((call) => call.id)
          for (const call of items) {
            pending.set(call.id, call.name)
          }
        }
      } else {
        push(stripSeqTs(event), event.ts)
      }
      continue
    }

    if (event.type === 'tool/call' && !pending.has(event.id)) {
      standaloneToolCalls.add(event.id)
    } else if (event.type === 'turn/end') {
      standaloneToolCalls.clear()
    }

    // chunk / tool/call 可夹在 tool_calls 与 tool/result 之间；其余事件前先闭合未配对 tool
    if (pending.size && event.type !== 'assistant/chunk' && event.type !== 'tool/call') {
      flushPending()
    }
    push(stripSeqTs(event), event.ts)
  }

  flushPending()

  const closeOpenTurn = opts?.closeOpenTurn ?? true
  if (closeOpenTurn) {
    const { openTurn, openStep } = findOpenTurnStep(out)
    if (openStep) {
      changed = true
      push({ type: 'step/end', turn: openStep.turn, step: openStep.step }, now)
    }
    if (openTurn != null) {
      changed = true
      push({ type: 'turn/end', turn: openTurn, reason: 'host-restart' }, now)
    }
  }

  if (!changed) return null
  const rebuilt = out.map((event, i) => ({ ...event, seq: i }))
  Object.defineProperty(rebuilt, SESSION_FORCE_REPLACE, {
    value: true,
    configurable: true,
    enumerable: false,
    writable: true,
  })
  return rebuilt
}

/**
 * 仅计算「追加在末尾」的补丁（旧行为）。新加载路径请用 rebuildHealedEvents。
 * 保留给单元测试与兼容导出。
 */
export function healInterruptedTurnBodies(events: SessionEvent[]): SessionEventBody[] {
  const orphans = findOrphanToolCalls(events)
  const { openTurn, openStep } = findOpenTurnStep(events)
  const out: SessionEventBody[] = [...orphanToolResultBodies(orphans)]
  if (openStep) {
    out.push({ type: 'step/end', turn: openStep.turn, step: openStep.step })
  }
  if (openTurn != null) {
    out.push({ type: 'turn/end', turn: openTurn, reason: 'host-restart' })
  }
  return out
}

export { INTERRUPTED_TOOL_DETAIL }
