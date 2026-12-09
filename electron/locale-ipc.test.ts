// @vitest-environment node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { test } from 'vitest'

test('electron preload exposes biuLocale IPC bridge for biu:get-system-locale and biu:set-locale', async () => {
  const exposed = new Map<string, Record<string, unknown>>()
  const invoked: Array<{ channel: string; args: unknown[] }> = []

  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld: (key: string, api: Record<string, unknown>) => {
        exposed.set(key, api)
      },
    },
    ipcRenderer: {
      send: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
      invoke: async (channel: string, ...args: unknown[]) => {
        invoked.push({ channel, args })
        if (channel === 'biu:get-system-locale') return 'en-US'
        if (channel === 'biu:set-locale') return { ok: true, locale: args[0] }
        return null
      },
    },
    webUtils: {
      getPathForFile: () => '',
    },
  }

  const preloadPath = resolve(import.meta.dirname, 'preload.cjs')
  const code = readFileSync(preloadPath, 'utf8')
  const fn = vm.runInNewContext(`(function(require, module, exports) {\n${code}\n})`, {})
  fn(
    (id: string) => {
      if (id === 'electron') return fakeElectron
      throw new Error(`unexpected require: ${id}`)
    },
    { exports: {} },
    {},
  )

  const biuLocale = exposed.get('biuLocale') as
    | {
        available?: boolean
        getSystemLocale?: () => Promise<string>
        setLocale?: (locale: string) => Promise<{ ok: boolean; locale: string }>
      }
    | undefined
  assert.ok(biuLocale, 'biuLocale should be exposed on window')
  assert.equal(biuLocale.available, true)

  const sys = await biuLocale.getSystemLocale?.()
  assert.equal(sys, 'en-US')

  const updated = await biuLocale.setLocale?.('zh-CN')
  assert.deepEqual(updated, { ok: true, locale: 'zh-CN' })

  assert.deepEqual(invoked, [
    { channel: 'biu:get-system-locale', args: [] },
    { channel: 'biu:set-locale', args: ['zh-CN'] },
  ])
})
