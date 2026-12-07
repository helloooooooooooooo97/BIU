import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { Context } from 'cordis'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as agents from '@biu/host-sessions/agents'
import { ChatService } from './index.ts'

describe('core-chat RBAC isolation', () => {
  it('ChatService does not mutate global ctx.tools mode in RBAC multi-tenant mode and isolates publicView tools per actor', async () => {
    const prevOnline = process.env.BIU_ONLINE
    const prevHome = process.env.BIU_HOME
    const tempHome = mkdtempSync(join(tmpdir(), 'biu-chat-tools-rbac-'))
    process.env.BIU_ONLINE = '1'
    process.env.BIU_HOME = tempHome
    try {
      const ctx = new Context()
      await ctx.plugin(sessionStore, { driver: 'memory' })
      await ctx.plugin(sessions)
      await ctx.plugin(tools)
      await ctx.plugin(systemPrompt)
      await ctx.plugin(llm)
      await ctx.plugin(agentLoop)
      await ctx.plugin(agents)

      ctx.tools.register({
        name: 'bash',
        description: 'shell',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'ok',
      })
      ctx.tools.register({
        name: 'db_list',
        description: 'list db',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'ok',
      })
      ctx.tools.register({
        name: 'custom_search',
        description: 'search',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'ok',
      })

      let setModeCalls = 0
      let setExtrasCalls = 0
      const origSetMode = ctx.tools.setMode.bind(ctx.tools)
      const origSetExtras = ctx.tools.setPinnedExtras.bind(ctx.tools)
      ctx.tools.setMode = ((m) => {
        setModeCalls += 1
        return origSetMode(m)
      }) as typeof ctx.tools.setMode
      ctx.tools.setPinnedExtras = ((n) => {
        setExtrasCalls += 1
        return origSetExtras(n)
      }) as typeof ctx.tools.setPinnedExtras

      const chat = new ChatService(ctx)

      await runWithAccount('acct-alice', async () => {
        await chat.activateAccount()
        await chat.patch({ agentMode: 'minimal', extraTools: ['custom_search'] })
      })
      await runWithAccount('acct-bob', async () => {
        await chat.activateAccount()
        await chat.patch({ agentMode: 'file', extraTools: [] })
      })

      assert.equal(setModeCalls, 0, 'RBAC mode must not mutate shared ctx.tools.setMode')
      assert.equal(setExtrasCalls, 0, 'RBAC mode must not mutate shared ctx.tools.setPinnedExtras')

      const aliceTools = runWithAccount('acct-alice', () => chat.publicView().tools)
      const bobTools = runWithAccount('acct-bob', () => chat.publicView().tools)
      assert.equal(aliceTools.includes('bash'), true)
      assert.equal(aliceTools.includes('custom_search'), true)
      assert.equal(aliceTools.includes('db_list'), false)
      assert.deepEqual(bobTools, ['db_list'])
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
      rmSync(tempHome, { recursive: true, force: true })
    }
  })
})
