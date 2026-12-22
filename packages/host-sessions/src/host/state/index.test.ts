import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import * as sessionStore from '../store/index.ts'
import * as sessions from '../index.ts'
import * as tools from '@biu/host-tools'
import * as approvals from '@biu/host-tools/approvals'
import type { HostAgentStateSnapshot } from '@biu/types/session'

describe('AgentStateService', () => {
  test('enforces waiting > working > error > idle priority with strictly monotonic per-agent revisions', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)

    const emitted: HostAgentStateSnapshot[] = []
    ctx.on('agent/state', (snap) => emitted.push(snap))

    try {
      const rec = await ctx.sessions.create('ag-state-1')
      const initial = ctx.agentState.getSnapshot(rec.id)
      assert.equal(initial.state, 'idle')
      assert.equal(initial.revision, 1)
      assert.equal(initial.engine.kind, 'native')

      // Turn starts -> working (step 0)
      const s1 = ctx.agentState.reportWorking(rec.id, true, { step: 0 })
      assert.equal(s1.state, 'working')
      assert.equal(s1.step, 0)
      assert.ok(s1.revision > initial.revision)

      // No-op duplicate report does NOT bump revision or re-emit
      const beforeDup = emitted.length
      const s1Dup = ctx.agentState.reportWorking(rec.id, true, { step: 0 })
      assert.equal(s1Dup.revision, s1.revision)
      assert.equal(emitted.length, beforeDup)

      // Approval pending overrides working -> waiting (approval)
      const s2 = ctx.agentState.reportApprovalCount(rec.id, 2)
      assert.equal(s2.state, 'waiting')
      assert.equal(s2.waitingCount, 2)
      assert.equal(s2.waitingSource, 'approval')
      assert.ok(s2.revision > s1.revision)

      // Approval cleared -> back to working
      const s3 = ctx.agentState.reportApprovalCount(rec.id, 0)
      assert.equal(s3.state, 'working')
      assert.equal(s3.waitingCount, undefined)
      assert.ok(s3.revision > s2.revision)

      // Turn ends with error -> error state with errorReason + lastCompletedRevision
      await ctx.sessions.append(rec.id, { type: 'turn/end', turn: 1, reason: 'rate_limit' })
      const s4 = ctx.agentState.reportWorking(rec.id, false)
      assert.equal(s4.state, 'error')
      assert.equal(s4.errorReason, 'rate_limit')
      assert.equal(s4.lastTurnEndReason, 'rate_limit')
      assert.equal(s4.lastCompletedRevision, s4.revision)

      // New turn starts -> immediately clears stale error and enters working!
      const s5 = ctx.agentState.reportWorking(rec.id, true, { step: 0 })
      assert.equal(s5.state, 'working')
      assert.equal(s5.errorReason, undefined)

      // Normal completion -> idle with lastCompletedRevision === s6.revision (for client-side review derivation)
      await ctx.sessions.append(rec.id, { type: 'turn/end', turn: 2, reason: 'complete' })
      const s6 = ctx.agentState.reportWorking(rec.id, false)
      assert.equal(s6.state, 'idle')
      assert.equal(s6.lastTurnEndReason, 'complete')
      assert.equal(s6.lastCompletedRevision, s6.revision)

      // User cancel -> calm idle without errorReason or error state
      ctx.agentState.reportWorking(rec.id, true, { step: 0 })
      await ctx.sessions.append(rec.id, { type: 'turn/end', turn: 3, reason: 'cancelled' })
      const s7 = ctx.agentState.reportWorking(rec.id, false)
      assert.equal(s7.state, 'idle')
      assert.equal(s7.errorReason, undefined)
      assert.equal(s7.lastTurnEndReason, 'cancelled')

      // Revisions emitted are strictly monotonically increasing
      for (let i = 1; i < emitted.length; i += 1) {
        assert.ok(emitted[i]!.revision > emitted[i - 1]!.revision)
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('tracks terminal-cli engine binding, PTY waiting prompt, abnormal exitCode error, and fallbackKind', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)

    try {
      const rec = await ctx.sessions.create('ag-term-state', {
        config: { runtime: 'acp', acp: { preset: 'agy', command: 'agy', args: ['acp'] } },
      })

      // Initial engine reflects persisted ACP config
      assert.equal(ctx.agentState.getSnapshot(rec.id).engine.kind, 'acp')

      // Bind external CLI terminal
      const bound = ctx.agentState.setTerminalBinding(rec.id, {
        cliId: 'claude-code',
        terminalSessionId: 'agent-ag-term-state',
        fallbackKind: 'acp',
      })
      assert.equal(bound.engine.kind, 'terminal-cli')
      assert.deepEqual(bound.engine.terminal, {
        cliId: 'claude-code',
        terminalSessionId: 'agent-ag-term-state',
        fallbackKind: 'acp',
      })

      // PTY working -> working; PTY approval prompt -> waiting (terminal-prompt)
      assert.equal(ctx.agentState.reportTerminalState(rec.id, { working: true }).state, 'working')
      const ptyWait = ctx.agentState.reportTerminalState(rec.id, { waiting: true })
      assert.equal(ptyWait.state, 'waiting')
      assert.equal(ptyWait.waitingCount, 1)
      assert.equal(ptyWait.waitingSource, 'terminal-prompt')

      // User approves in terminal -> back to working
      const resumed = ctx.agentState.reportTerminalState(rec.id, { waiting: false })
      assert.equal(resumed.state, 'working')

      // Terminal crashes with non-zero exit code & unbinds -> error state + engine falls back to acp
      ctx.agentState.setTerminalBinding(rec.id, null)
      const crashed = ctx.agentState.reportTerminalState(rec.id, { exitCode: 137 })
      assert.equal(crashed.state, 'error')
      assert.equal(crashed.errorReason, 'exit_code_137')
      assert.equal(crashed.engine.kind, 'acp')
      assert.equal(crashed.engine.terminal, undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('reacts automatically to ApprovalsService pending & resolved lifecycle', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    await ctx.plugin(tools)
    await ctx.plugin(approvals)
    ctx.approvals.mode = 'hold'

    try {
      const rec = await ctx.sessions.create('ag-approval-state')
      ctx.agentState.reportWorking(rec.id, true, { step: 1 })
      assert.equal(ctx.agentState.getSnapshot(rec.id).state, 'working')

      const reqPromise = ctx.approvals.requestExternal({
        name: 'bash',
        args: { command: 'echo hi' },
        agentId: rec.id,
      })
      const pending = ctx.approvals.list()
      assert.equal(pending.length, 1)

      const waitingSnap = ctx.agentState.getSnapshot(rec.id)
      assert.equal(waitingSnap.state, 'waiting')
      assert.equal(waitingSnap.waitingCount, 1)
      assert.equal(waitingSnap.waitingSource, 'approval')

      ctx.approvals.decide(pending[0]!.id, true)
      assert.equal(await reqPromise, true)

      const afterSnap = ctx.agentState.getSnapshot(rec.id)
      assert.equal(afterSnap.state, 'working')
      assert.equal(afterSnap.waitingCount, undefined)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('updates engine on session/config-changed and clears active state on agent/disposed', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)

    try {
      const rec = await ctx.sessions.create('ag-cfg-state')
      assert.equal(ctx.agentState.getSnapshot(rec.id).engine.kind, 'native')

      await ctx.sessions.patchConfig(rec.id, {
        runtime: 'acp',
        acp: { preset: 'gemini', command: 'gemini', args: ['--acp'], model: 'gemini-2.5-pro' },
      })
      const acpSnap = ctx.agentState.getSnapshot(rec.id)
      assert.equal(acpSnap.engine.kind, 'acp')
      assert.equal(acpSnap.engine.acp?.model, 'gemini-2.5-pro')

      ctx.agentState.reportWorking(rec.id, true, { step: 2 })
      assert.equal(ctx.agentState.getSnapshot(rec.id).state, 'working')

      ctx.emit('agent/disposed', { agentId: rec.id })
      assert.equal(ctx.agentState.getSnapshot(rec.id).state, 'idle')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('ignores working=true and waiting=true from reportTerminalState when agent has no live terminal binding', async () => {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)

    try {
      const rec = await ctx.sessions.create('ag-unbound-guard')
      assert.equal(ctx.agentState.getSnapshot(rec.id).state, 'idle')

      // Never bound -> working/waiting reports must be ignored
      assert.equal(ctx.agentState.reportTerminalState(rec.id, { working: true, step: 0 }).state, 'idle')
      assert.equal(ctx.agentState.reportTerminalState(rec.id, { waiting: true }).state, 'idle')

      // Bind -> working/waiting accepted
      ctx.agentState.setTerminalBinding(rec.id, {
        cliId: 'agy',
        terminalSessionId: 'agent-ag-unbound-guard',
        fallbackKind: 'native',
      })
      assert.equal(ctx.agentState.reportTerminalState(rec.id, { working: true, step: 1 }).state, 'working')

      // Clear binding in same call -> working=true must NOT re-arm working
      assert.equal(
        ctx.agentState.reportTerminalState(rec.id, { clearBinding: true, working: true }).state,
        'idle',
      )

      // After unbind -> late working/waiting signals are ignored, while exitCode still records error
      assert.equal(ctx.agentState.reportTerminalState(rec.id, { working: true }).state, 'idle')
      assert.equal(ctx.agentState.reportTerminalState(rec.id, { waiting: true }).state, 'idle')
      const errSnap = ctx.agentState.reportTerminalState(rec.id, { exitCode: 1 })
      assert.equal(errSnap.state, 'error')
      assert.equal(errSnap.errorReason, 'exit_code_1')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
