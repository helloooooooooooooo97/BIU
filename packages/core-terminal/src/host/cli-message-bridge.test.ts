import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  TerminalCliMessageBridge,
  formatExternalCliMessage,
  sanitizeBracketedPastePayload,
} from './cli-message-bridge.ts'

describe('TerminalCliMessageBridge', () => {
  test('sanitizes bracketed-paste escape sequences and formats sender & image metadata', () => {
    assert.equal(sanitizeBracketedPastePayload('a\x1b[201~b\x1b[200~c\r\nd'), 'abc\nd')
    assert.equal(
      formatExternalCliMessage({
        agentId: 'a1',
        text: '请帮我看下构建',
        wait: true,
        sender: { type: 'agent', agentId: 'ag-coord' },
        images: [{ name: 'err.png', mime: 'image/png', url: '/api/agents/a1/artifacts/err.png' }],
      }),
      '[来自 ag-coord]: 请帮我看下构建\n[附件图片: err.png (/api/agents/a1/artifacts/err.png)]',
    )
    assert.equal(
      formatExternalCliMessage({ agentId: 'a1', text: '你好', wait: true }),
      '你好',
    )
  })

  test('ignores biu CLI binding and routes external CLI deliveries via bracketed paste + CR', async () => {
    const writes: Array<{ id: string; data: string }> = []
    const bridge = new TerminalCliMessageBridge({
      writePty: (id, data) => {
        writes.push({ id, data })
        return true
      },
      isAgentBusy: () => false,
      submitDelayMs: 0,
      userInputBackoffMs: 0,
    })

    // biu CLI must NOT be treated as external takeover
    bridge.bind('ag-biu', 'term-biu', 'biu')
    assert.equal(bridge.isTakenOver('ag-biu'), false)

    // External CLI binds and delivers wait:false immediately
    bridge.bind('ag-1', 'agent-ag-1', 'agy')
    assert.equal(bridge.isTakenOver('ag-1'), true)

    const fireRes = await bridge.deliver({ agentId: 'ag-1', text: '第一行\n第二行', wait: false })
    assert.deepEqual(fireRes, { text: '', steps: [] })
    assert.deepEqual(writes, [
      { id: 'agent-ag-1', data: '\x1b[200~第一行\n第二行\x1b[201~' },
      { id: 'agent-ag-1', data: '\r' },
    ])
    bridge.disposeAll()
  })

  test('wait:true collects synced assistant/message reply until turn/end and queues while busy', async () => {
    let busy = true
    const writes: Array<{ id: string; data: string }> = []
    const bridge = new TerminalCliMessageBridge({
      writePty: (id, data) => {
        writes.push({ id, data })
        return true
      },
      isAgentBusy: () => busy,
      submitDelayMs: 0,
      userInputBackoffMs: 0,
      busyPollMs: 25,
    })
    bridge.bind('ag-1', 'agent-ag-1', 'agy')

    // Enqueue while busy -> must NOT write to PTY yet
    const replyPromise = bridge.deliver({ agentId: 'ag-1', text: '你好', wait: true })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(writes.length, 0)

    // CLI finishes previous turn -> becomes idle -> bridge injects message
    busy = false
    bridge.onAgentStatus('ag-1', 'idle')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(writes.length, 2)
    assert.equal(writes[0]!.data, '\x1b[200~你好\x1b[201~')
    assert.equal(writes[1]!.data, '\r')

    // Simulated transcript sync emits turn/start -> assistant/message -> turn/end
    bridge.onAgentEvent('ag-1', { type: 'turn/start' })
    bridge.onAgentEvent('ag-1', { type: 'assistant/message', text: '你好！收到来自 CLI 的回复。' })
    bridge.onAgentEvent('ag-1', { type: 'turn/end' })

    const turn = await replyPromise
    assert.equal(turn.text, '你好！收到来自 CLI 的回复。')
    bridge.disposeAll()
  })

  test('defers injection while user is actively typing and rejects pending waiters on terminal exit', async () => {
    let fakeNow = 10_000
    const writes: Array<{ id: string; data: string }> = []
    const bridge = new TerminalCliMessageBridge({
      writePty: (id, data) => {
        writes.push({ id, data })
        return true
      },
      isAgentBusy: () => false,
      now: () => fakeNow,
      submitDelayMs: 0,
      userInputBackoffMs: 40,
    })
    bridge.bind('ag-2', 'agent-ag-2', 'claude-code')
    bridge.noteUserInput('agent-ag-2')

    const pending = bridge.deliver({ agentId: 'ag-2', text: '稍后发送', wait: true })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(writes.length, 0, 'must wait for user typing backoff')

    fakeNow += 50
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(writes.length, 2)

    // Terminal exits mid-turn -> waiter rejects cleanly instead of hanging
    bridge.unbindByTerminal('agent-ag-2', 'process exited')
    await assert.rejects(() => pending, /process exited/)
    assert.equal(bridge.isTakenOver('ag-2'), false)
    bridge.disposeAll()
  })
})
