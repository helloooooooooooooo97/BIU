/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { seedChatConfig } from './chat-config.ts'
import { ModelConfigDialog } from './model-config-dialog.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('model config dialog stacking', () => {
  it('portals above the inspector and composer dock when open and omits composer mode knobs', () => {
    seedChatConfig({
      endpointId: 'deepseek',
      provider: 'deepseek',
      model: 'deepseek-v4',
      configured: true,
      hint: 'sk-***',
      endpoints: [
        {
          id: 'deepseek',
          label: 'DeepSeek',
          group: 'official',
          protocol: 'openai',
          provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          defaultBaseUrl: 'https://api.deepseek.com',
          configured: true,
          hint: 'sk-***',
          placeholder: 'sk-…',
          builtin: true,
        },
      ],
      modelCatalog: [
        {
          id: 'deepseek:deepseek-v4',
          label: 'DeepSeek V4',
          provider: 'deepseek',
          endpointId: 'deepseek',
          model: 'deepseek-v4',
          builtin: true,
        },
      ],
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ configured: true, provider: 'deepseek', model: 'deepseek-v4', hint: 'sk-***' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const closed = render(createElement(ModelConfigDialog, { open: false, onClose: () => undefined }))
    expect(screen.queryByTestId('model-config-dialog')).toBeNull()
    closed.unmount()

    let closedCount = 0
    const container = document.createElement('div')
    document.body.appendChild(container)
    try {
      render(
        createElement(ModelConfigDialog, {
          open: true,
          onClose: () => {
            closedCount += 1
          },
        }),
        { container },
      )
      const dialog = screen.getByTestId('model-config-dialog')
      // Portaled directly to document.body, outside mount container
      expect(dialog.parentElement).toBe(document.body)
      expect(container.contains(dialog)).toBe(false)
      expect(dialog.className).toContain('z-[240]')
      expect(dialog.className).not.toContain('z-30')

      // Does not repeat composer thinking/effort controls
      expect(screen.queryByTestId('thinking-toggle')).toBeNull()
      expect(screen.queryByTestId('effort-max')).toBeNull()

      fireEvent.click(dialog)
      expect(closedCount).toBe(1)
    } finally {
      container.remove()
    }
  })
})
