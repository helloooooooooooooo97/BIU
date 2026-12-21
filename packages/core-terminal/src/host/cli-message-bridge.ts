import type { AgentSendOptions, AgentTurn } from '@biu/types/agent-loop'

const BRACKETED_PASTE_START = '\x1b[200~'
const BRACKETED_PASTE_END = '\x1b[201~'

export interface ExternalCliBinding {
  agentId: string
  terminalSessionId: string
  cliId: string
  boundAt: number
}

export interface ExternalCliTurnDelivery {
  agentId: string
  text: string
  wait: boolean
  sender?: AgentSendOptions['sender']
  images?: AgentSendOptions['images']
}

export interface ExternalCliMessageBridgeDeps {
  writePty(terminalSessionId: string, data: string): Promise<boolean> | boolean
  isAgentBusy(agentId: string): boolean
  now?: () => number
  /** Delay between bracketed paste end and `\r` submit so TUI absorbs pasted buffer. */
  submitDelayMs?: number
  /** Defer automated injection while user is actively typing in the terminal. */
  userInputBackoffMs?: number
  /** Safety poll interval when waiting for a busy CLI turn to finish before injecting. */
  busyPollMs?: number
  /** Spacing between consecutive fire-and-forget (`wait: false`) injections. */
  fireSpacingMs?: number
  /** Max time a `wait: true` caller waits for a CLI turn to produce `turn/end`. */
  waitTimeoutMs?: number
}

interface PendingDelivery {
  input: ExternalCliTurnDelivery
  resolve: (turn: AgentTurn) => void
  reject: (error: Error) => void
}

interface ActiveWaiter {
  terminalSessionId: string
  startedAt: number
  sawTurnActivity: boolean
  assistantTexts: string[]
  timer: ReturnType<typeof setTimeout>
  resolve: (turn: AgentTurn) => void
  reject: (error: Error) => void
}

/** Strips bracketed-paste control sequences and normalizes CRLF to LF before injecting into a PTY. */
export function sanitizeBracketedPastePayload(text: string): string {
  return text
    .replace(/\x1b\[200~/g, '')
    .replace(/\x1b\[201~/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

export function formatExternalCliMessage(input: ExternalCliTurnDelivery): string {
  const cleanText = sanitizeBracketedPastePayload(input.text).trim()
  const senderLabel = input.sender && input.sender.type !== 'user' ? input.sender.agentId.trim() : ''
  const parts: string[] = []
  if (cleanText) {
    parts.push(senderLabel ? `[来自 ${senderLabel}]: ${cleanText}` : cleanText)
  } else if (senderLabel) {
    parts.push(`[来自 ${senderLabel}]`)
  }
  if (Array.isArray(input.images) && input.images.length > 0) {
    for (const img of input.images) {
      if (!img?.url) continue
      const label = img.name?.trim() || 'image'
      parts.push(`[附件图片: ${label} (${img.url})]`)
    }
  }
  return parts.join('\n').trim()
}

function isExternalCliId(cliId?: string): boolean {
  const normalized = String(cliId ?? '').trim().toLowerCase()
  return Boolean(normalized) && normalized !== 'biu'
}

export class TerminalCliMessageBridge {
  private readonly bindingsByAgent = new Map<string, ExternalCliBinding>()
  private readonly agentByTerminal = new Map<string, string>()
  private readonly lastUserInputByTerminal = new Map<string, number>()
  private readonly queues = new Map<string, PendingDelivery[]>()
  private readonly activeWaiters = new Map<string, ActiveWaiter>()
  private readonly draining = new Set<string>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly cancelEpochs = new Map<string, number>()

  private readonly now: () => number
  private readonly submitDelayMs: number
  private readonly userInputBackoffMs: number
  private readonly busyPollMs: number
  private readonly fireSpacingMs: number
  private readonly waitTimeoutMs: number

  constructor(private readonly deps: ExternalCliMessageBridgeDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.submitDelayMs = Math.max(0, deps.submitDelayMs ?? 80)
    this.userInputBackoffMs = Math.max(0, deps.userInputBackoffMs ?? 1500)
    this.busyPollMs = Math.max(20, deps.busyPollMs ?? 500)
    this.fireSpacingMs = Math.max(0, deps.fireSpacingMs ?? 150)
    this.waitTimeoutMs = Math.max(100, deps.waitTimeoutMs ?? 10 * 60_000)
  }

  bind(agentId: string, terminalSessionId: string, cliId: string): void {
    const cleanAgent = agentId?.trim()
    const cleanTid = terminalSessionId?.trim()
    const cleanCli = cliId?.trim()
    if (!cleanAgent || !cleanTid || !isExternalCliId(cleanCli)) return

    const prevAgent = this.agentByTerminal.get(cleanTid)
    if (prevAgent && prevAgent !== cleanAgent) {
      this.unbindByAgent(prevAgent)
    }
    const prevBinding = this.bindingsByAgent.get(cleanAgent)
    if (prevBinding && prevBinding.terminalSessionId !== cleanTid) {
      this.agentByTerminal.delete(prevBinding.terminalSessionId)
      this.lastUserInputByTerminal.delete(prevBinding.terminalSessionId)
    }
    this.bindingsByAgent.set(cleanAgent, {
      agentId: cleanAgent,
      terminalSessionId: cleanTid,
      cliId: cleanCli,
      boundAt: this.now(),
    })
    this.agentByTerminal.set(cleanTid, cleanAgent)
  }

  unbindByTerminal(terminalSessionId: string, reason = 'external CLI terminal closed'): void {
    const cleanTid = terminalSessionId?.trim()
    if (!cleanTid) return
    this.lastUserInputByTerminal.delete(cleanTid)
    const agentId = this.agentByTerminal.get(cleanTid)
    if (!agentId) return
    this.agentByTerminal.delete(cleanTid)
    const current = this.bindingsByAgent.get(agentId)
    if (current?.terminalSessionId === cleanTid) {
      this.bindingsByAgent.delete(agentId)
      this.abortPendingForAgent(agentId, reason)
    }
  }

  unbindByAgent(agentId: string, reason = 'external CLI terminal detached'): void {
    const cleanAgent = agentId?.trim()
    if (!cleanAgent) return
    const current = this.bindingsByAgent.get(cleanAgent)
    if (!current) return
    this.bindingsByAgent.delete(cleanAgent)
    if (this.agentByTerminal.get(current.terminalSessionId) === cleanAgent) {
      this.agentByTerminal.delete(current.terminalSessionId)
    }
    this.lastUserInputByTerminal.delete(current.terminalSessionId)
    this.abortPendingForAgent(cleanAgent, reason)
  }

  getBinding(agentId: string): ExternalCliBinding | undefined {
    const cleanAgent = agentId?.trim()
    return cleanAgent ? this.bindingsByAgent.get(cleanAgent) : undefined
  }

  isTakenOver(agentId: string): boolean {
    return Boolean(this.getBinding(agentId))
  }

  noteUserInput(terminalSessionId: string): void {
    const cleanTid = terminalSessionId?.trim()
    if (!cleanTid) return
    this.lastUserInputByTerminal.set(cleanTid, this.now())
  }

  onAgentStatus(agentId: string, status: 'idle' | 'running'): void {
    const cleanAgent = agentId?.trim()
    if (!cleanAgent) return
    if (status === 'idle') {
      void this.drain(cleanAgent)
    }
  }

  onAgentEvent(agentId: string, event: { type?: string; text?: string } | null | undefined): void {
    const cleanAgent = agentId?.trim()
    if (!cleanAgent || !event || typeof event !== 'object') return
    const waiter = this.activeWaiters.get(cleanAgent)
    if (!waiter) {
      if (event.type === 'turn/end') {
        void this.drain(cleanAgent)
      }
      return
    }
    if (event.type === 'turn/start' || event.type === 'user/message') {
      waiter.sawTurnActivity = true
      return
    }
    if (event.type === 'assistant/message') {
      waiter.sawTurnActivity = true
      if (typeof event.text === 'string' && event.text.trim()) {
        waiter.assistantTexts.push(event.text.trim())
      }
      return
    }
    if (event.type === 'turn/end') {
      const elapsed = this.now() - waiter.startedAt
      if (!waiter.sawTurnActivity && waiter.assistantTexts.length === 0 && elapsed < 250) {
        return
      }
      clearTimeout(waiter.timer)
      this.activeWaiters.delete(cleanAgent)
      waiter.resolve({
        text: waiter.assistantTexts.join('\n\n').trim(),
        steps: [],
      })
      void this.drain(cleanAgent)
    }
  }

  deliver(input: ExternalCliTurnDelivery): Promise<AgentTurn> {
    const cleanAgent = input.agentId?.trim()
    if (!cleanAgent || !this.bindingsByAgent.has(cleanAgent)) {
      return Promise.reject(new Error(`agent ${input.agentId} is not controlled by a live external CLI`))
    }
    const formatted = formatExternalCliMessage(input)
    if (!formatted) {
      return Promise.resolve({ text: '', steps: [] })
    }
    return new Promise<AgentTurn>((resolve, reject) => {
      let queue = this.queues.get(cleanAgent)
      if (!queue) {
        queue = []
        this.queues.set(cleanAgent, queue)
      }
      queue.push({ input: { ...input, agentId: cleanAgent, text: formatted }, resolve, reject })
      void this.drain(cleanAgent)
    })
  }

  async cancel(agentId: string): Promise<boolean> {
    const cleanAgent = agentId?.trim()
    if (!cleanAgent) return false
    const binding = this.bindingsByAgent.get(cleanAgent)
    if (!binding) return false
    this.abortPendingForAgent(cleanAgent, 'external CLI turn cancelled')
    try {
      return Boolean(await this.deps.writePty(binding.terminalSessionId, '\x03'))
    } catch {
      return false
    }
  }

  disposeAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const agentId of [...this.bindingsByAgent.keys()]) {
      this.abortPendingForAgent(agentId, 'terminal bridge disposed')
    }
    this.bindingsByAgent.clear()
    this.agentByTerminal.clear()
    this.lastUserInputByTerminal.clear()
    this.queues.clear()
    this.draining.clear()
    this.cancelEpochs.clear()
  }

  private clearTimer(agentId: string): void {
    const existing = this.timers.get(agentId)
    if (existing) {
      clearTimeout(existing)
      this.timers.delete(agentId)
    }
  }

  private scheduleDrain(agentId: string, delayMs: number): void {
    if (this.timers.has(agentId)) return
    const timer = setTimeout(() => {
      this.timers.delete(agentId)
      void this.drain(agentId)
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.timers.set(agentId, timer)
  }

  private abortPendingForAgent(agentId: string, reason: string): void {
    this.cancelEpochs.set(agentId, (this.cancelEpochs.get(agentId) ?? 0) + 1)
    this.clearTimer(agentId)
    const err = new Error(reason)
    const active = this.activeWaiters.get(agentId)
    if (active) {
      clearTimeout(active.timer)
      this.activeWaiters.delete(agentId)
      active.reject(err)
    }
    const queue = this.queues.get(agentId)
    if (queue) {
      this.queues.delete(agentId)
      for (const item of queue) {
        if (item.input.wait) item.reject(err)
        else item.resolve({ text: '', steps: [] })
      }
    }
  }

  private async drain(agentId: string): Promise<void> {
    if (this.draining.has(agentId)) return
    if (this.activeWaiters.has(agentId)) return
    const queue = this.queues.get(agentId)
    if (!queue || queue.length === 0) return

    const binding = this.bindingsByAgent.get(agentId)
    if (!binding) {
      this.abortPendingForAgent(agentId, 'external CLI terminal is no longer running')
      return
    }

    if (this.deps.isAgentBusy(agentId)) {
      this.scheduleDrain(agentId, this.busyPollMs)
      return
    }

    const lastInputAt = this.lastUserInputByTerminal.get(binding.terminalSessionId) ?? 0
    const sinceInput = this.now() - lastInputAt
    if (lastInputAt > 0 && sinceInput < this.userInputBackoffMs) {
      this.scheduleDrain(agentId, this.userInputBackoffMs - sinceInput)
      return
    }

    const next = queue.shift()!
    if (queue.length === 0) this.queues.delete(agentId)
    this.clearTimer(agentId)
    this.draining.add(agentId)

    let waiter: ActiveWaiter | null = null
    if (next.input.wait) {
      const timer = setTimeout(() => {
        const current = this.activeWaiters.get(agentId)
        if (current !== waiter) return
        this.activeWaiters.delete(agentId)
        current.reject(new Error(`timed out waiting for external CLI reply (${binding.cliId})`))
        void this.drain(agentId)
      }, this.waitTimeoutMs)
      timer.unref?.()
      waiter = {
        terminalSessionId: binding.terminalSessionId,
        startedAt: this.now(),
        sawTurnActivity: false,
        assistantTexts: [],
        timer,
        resolve: next.resolve,
        reject: next.reject,
      }
      this.activeWaiters.set(agentId, waiter)
    }

    const epoch = this.cancelEpochs.get(agentId) ?? 0
    let ok = false
    let cancelledDuringWrite = false
    try {
      const pasted = `${BRACKETED_PASTE_START}${next.input.text}${BRACKETED_PASTE_END}`
      const wrotePaste = await this.deps.writePty(binding.terminalSessionId, pasted)
      if ((this.cancelEpochs.get(agentId) ?? 0) !== epoch) {
        cancelledDuringWrite = true
      } else if (wrotePaste) {
        if (this.submitDelayMs > 0) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, this.submitDelayMs)
            t.unref?.()
          })
        }
        if ((this.cancelEpochs.get(agentId) ?? 0) !== epoch) {
          cancelledDuringWrite = true
        } else {
          ok = Boolean(await this.deps.writePty(binding.terminalSessionId, '\r'))
        }
      }
    } catch {
      ok = false
    } finally {
      this.draining.delete(agentId)
    }

    if (cancelledDuringWrite || (this.cancelEpochs.get(agentId) ?? 0) !== epoch) {
      if (!next.input.wait) next.resolve({ text: '', steps: [] })
      return
    }

    if (!ok) {
      if (waiter && this.activeWaiters.get(agentId) === waiter) {
        clearTimeout(waiter.timer)
        this.activeWaiters.delete(agentId)
      }
      this.unbindByTerminal(binding.terminalSessionId, 'external CLI terminal write failed')
      next.reject(new Error('external CLI terminal is not writable'))
      return
    }

    if (!next.input.wait) {
      next.resolve({ text: '', steps: [] })
      if ((this.queues.get(agentId)?.length ?? 0) > 0) {
        this.scheduleDrain(agentId, this.fireSpacingMs)
      }
    }
  }
}
