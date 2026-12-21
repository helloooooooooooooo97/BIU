import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import * as sessionStore from '../store/index.ts'
import * as sessions from '../index.ts'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '../agents/system-prompt.ts'
import * as llm from '@biu/host-llm'
import * as agentLoop from '../loop/index.ts'
import * as agents from '../agents/index.ts'
import type { AgentRuntimeAdapter } from '@biu/types/agent-loop'

describe('AgentEngineCoordinator', () => {
  test('executes atomic 6-step Native -> ACP -> Terminal(claude) -> Terminal(agy) -> Release transitions with zero race and zero global default pollution', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    await ctx.plugin(tools)
    await ctx.plugin(systemPrompt)
    await ctx.plugin(llm)
    await ctx.plugin(agentLoop)
    await ctx.plugin(agents)

    const trace: string[] = []
    let boundTerminal: { id: string; cliId: string; agentId: string; exited: boolean } | null = null
    let defaultMutations = 0
    let lastDefaultRuntime = 'native'

    const terminalAdapter: AgentRuntimeAdapter = {
      kind: 'terminal-cli',
      capabilities: {
        supportsMidTurnSteer: false,
        supportsGoalAutoContinue: false,
        supportsCloudDistributed: false,
        supportsPrePostStepHooks: false,
        supportsLiveUiContext: false,
        ownsExternalQueue: true,
      },
      owns: (agentId) => boundTerminal?.agentId === agentId && !boundTerminal.exited,
      dispatch: async () => ({ text: '', steps: [] }),
      cancel: async () => true,
      release: async (agentId, opts) => {
        trace.push(`release-terminal:${boundTerminal?.cliId ?? 'none'}:flush=${opts?.flush !== false}`)
        // Simulate async flush latency before PTY destruction completes
        await new Promise((r) => setTimeout(r, 15))
        boundTerminal = null
        ctx.agentState.setTerminalBinding(agentId, null)
        trace.push('release-terminal:done')
      },
    }
    const unregAdapter = ctx.agents.registerRuntimeAdapter(terminalAdapter)
    const unregProvisioner = ctx.engineCoordinator.registerTerminalProvisioner({
      async provision(input) {
        trace.push(`provision-terminal:${input.cliId}`)
        boundTerminal = {
          id: input.terminalSessionId ?? `agent-${input.agentId}-${input.cliId}`,
          cliId: input.cliId,
          agentId: input.agentId,
          exited: false,
        }
        return boundTerminal
      },
      getBoundSession(agentId) {
        return boundTerminal?.agentId === agentId ? boundTerminal : null
      },
    })

    const setDefaultRuntime = async (runtime: 'native' | 'acp') => {
      defaultMutations += 1
      lastDefaultRuntime = runtime
    }

    try {
      const rec = await ctx.sessions.create('ag-coord-1')

      // 1. Native -> ACP (without setAsDefault -> must NOT mutate global default!)
      const toAcp = await ctx.engineCoordinator.switchEngine(
        rec.id,
        {
          kind: 'acp',
          acp: { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4' },
        },
        { setDefaultRuntime },
      )
      assert.equal(toAcp.ok, true)
      assert.equal(toAcp.agentState.engine.kind, 'acp')
      assert.equal(toAcp.agentState.engine.acp?.model, 'gemini-4')
      assert.equal(defaultMutations, 0, 'switching single session must NOT mutate global default without setAsDefault: true')

      // 2. ACP -> ACP same-engine hot-switch (preserves remoteSessionId!)
      await ctx.sessions.patchConfig(rec.id, {
        acp: {
          preset: 'agy',
          command: 'agy',
          args: ['acp'],
          model: 'gemini-4',
          remoteSessionId: 'remote-agy-42',
          syncedEventSeq: 7,
        },
      })
      const hotSwitched = await ctx.engineCoordinator.switchEngine(
        rec.id,
        {
          kind: 'acp',
          acp: {
            preset: 'agy',
            command: 'agy',
            args: ['acp'],
            configOptions: { model: 'gemini-4-pro', thought_level: 'high' },
          },
          setAsDefault: true,
        },
        { setDefaultRuntime },
      )
      assert.equal(hotSwitched.agentState.engine.kind, 'acp')
      assert.equal(hotSwitched.config?.acp?.remoteSessionId, 'remote-agy-42')
      assert.equal(hotSwitched.config?.acp?.syncedEventSeq, 7)
      assert.deepEqual(hotSwitched.config?.acp?.configOptions, { model: 'gemini-4-pro', thought_level: 'high' })
      assert.equal(defaultMutations, 1)
      assert.equal(lastDefaultRuntime, 'acp')

      // 3. ACP -> Terminal(claude-code)
      const toClaude = await ctx.engineCoordinator.switchEngine(rec.id, {
        kind: 'terminal-cli',
        cliId: 'claude-code',
      })
      assert.equal(toClaude.agentState.engine.kind, 'terminal-cli')
      assert.equal(toClaude.agentState.engine.terminal?.cliId, 'claude-code')
      assert.equal(toClaude.agentState.engine.terminal?.fallbackKind, 'acp')
      assert.equal(toClaude.terminalSessionId, 'agent-ag-coord-1-claude-code')

      // 4. Idempotent switch to same Terminal(claude-code) does NOT release or re-provision
      const traceLenBeforeIdem = trace.length
      const idemClaude = await ctx.engineCoordinator.switchEngine(rec.id, {
        kind: 'terminal-cli',
        cliId: 'claude-code',
      })
      assert.equal(trace.length, traceLenBeforeIdem)
      assert.equal(idemClaude.terminalSessionId, 'agent-ag-coord-1-claude-code')

      // 5. Concurrent rapid switches Terminal(claude) -> Terminal(agy) -> release-terminal serialize strictly!
      trace.length = 0
      const [toAgy, released] = await Promise.all([
        ctx.engineCoordinator.switchEngine(rec.id, { kind: 'terminal-cli', cliId: 'agy' }),
        ctx.engineCoordinator.switchEngine(rec.id, { kind: 'release-terminal' }),
      ])
      assert.equal(toAgy.agentState.engine.kind, 'terminal-cli')
      assert.equal(toAgy.agentState.engine.terminal?.cliId, 'agy')
      assert.equal(released.agentState.engine.kind, 'acp')
      assert.equal(released.agentState.engine.terminal, undefined)
      // Verify strict ordering: release claude finishes BEFORE provision agy, then release agy finishes!
      assert.deepEqual(trace, [
        'release-terminal:claude-code:flush=true',
        'release-terminal:done',
        'provision-terminal:agy',
        'release-terminal:agy:flush=true',
        'release-terminal:done',
      ])

      // 6. Switch back to Native
      const toNative = await ctx.engineCoordinator.switchEngine(rec.id, {
        kind: 'native',
        provider: 'openai',
        model: 'gpt-4o',
      })
      assert.equal(toNative.agentState.engine.kind, 'native')
      assert.equal(toNative.agentState.engine.provider, 'openai')
      assert.equal(toNative.agentState.engine.model, 'gpt-4o')
      assert.equal(defaultMutations, 1, 'native switch without setAsDefault must leave global default unchanged')

      // 7. Clearing model override with empty string on kind:'native' removes per-session model override
      const clearedModel = await ctx.engineCoordinator.switchEngine(rec.id, {
        kind: 'native',
        provider: 'deepseek',
        model: '',
      })
      assert.equal(clearedModel.agentState.engine.kind, 'native')
      assert.equal(clearedModel.agentState.engine.provider, 'deepseek')
      assert.equal(clearedModel.agentState.engine.model, undefined)
      assert.equal(clearedModel.config?.model, undefined)
    } finally {
      unregAdapter()
      unregProvisioner()
      await ctx.fiber.dispose()
    }
  })

  test('cancels active native turn and awaits idle before switching engine', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    await ctx.plugin(tools)
    await ctx.plugin(systemPrompt)
    await ctx.plugin(llm)
    await ctx.plugin(agentLoop)
    await ctx.plugin(agents)
    ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })

    let abortedBySwitch = false
    const turnStarted = new Promise<void>((resolve) => {
      ctx.agentLoop.setFactory((_cfg, _agentId, signal) => ({
        run: async () => {
          resolve()
          await new Promise<void>((_r, reject) => {
            signal.addEventListener('abort', () => {
              abortedBySwitch = true
              reject(new Error('cancelled'))
            })
          })
          return { text: '', steps: [] }
        },
      }))
    })

    try {
      const handle = await ctx.agents.create('ag-cancel-before-switch')
      void handle.send('long native turn', { wait: false })
      await turnStarted
      assert.equal(ctx.agents.isBusy(handle.agentId), true)

      const switched = await ctx.engineCoordinator.switchEngine(handle.agentId, {
        kind: 'acp',
        acp: { preset: 'gemini', command: 'gemini', args: ['--acp'] },
      })
      assert.equal(abortedBySwitch, true)
      assert.equal(ctx.agents.isBusy(handle.agentId), false)
      assert.equal(switched.agentState.engine.kind, 'acp')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
