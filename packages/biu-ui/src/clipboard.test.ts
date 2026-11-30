import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import { copyTextToClipboard } from './clipboard.ts'

describe('copyTextToClipboard', () => {
  const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const origExecCommand = document.execCommand

  afterEach(() => {
    if (origClipboard) Object.defineProperty(navigator, 'clipboard', origClipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
    document.execCommand = origExecCommand
  })

  it('uses navigator.clipboard.writeText when available', async () => {
    let copied = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text
        },
      },
    })
    const ok = await copyTextToClipboard('token-123')
    assert.equal(ok, true)
    assert.equal(copied, 'token-123')
  })

  it('falls back to execCommand copy on non-secure HTTP origins without navigator.clipboard', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    let copied = ''
    document.execCommand = (cmd: string) => {
      if (cmd !== 'copy') return false
      const active = document.activeElement as HTMLTextAreaElement | null
      copied = active?.value ?? ''
      return true
    }
    const ok = await copyTextToClipboard('{"mcpServers":{}}')
    assert.equal(ok, true)
    assert.equal(copied, '{"mcpServers":{}}')
    assert.equal(document.querySelectorAll('textarea').length, 0)
  })

  it('falls back to execCommand copy when navigator.clipboard.writeText rejects', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error('NotAllowedError')
        },
      },
    })
    let copied = ''
    document.execCommand = (cmd: string) => {
      if (cmd !== 'copy') return false
      const active = document.activeElement as HTMLTextAreaElement | null
      copied = active?.value ?? ''
      return true
    }
    const ok = await copyTextToClipboard('http://172.16.88.180:3141/api/mcp')
    assert.equal(ok, true)
    assert.equal(copied, 'http://172.16.88.180:3141/api/mcp')
  })
})
