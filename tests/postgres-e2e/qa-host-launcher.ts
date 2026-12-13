/**
 * QA Host Launcher for Dual-Engine Parity & Hard Cloud/Local Separation Audits.
 *
 * Wraps `host/index.ts` identically to production boot while exposing a minimal
 * IPC control channel so E2E tests can inspect runtime process metadata without
 * modifying production HTTP routes or storage code.
 */
process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return
  const msg = raw as { type?: unknown; reqId?: unknown }
  if (msg.type === 'biu:qa-runtime-info') {
    process.send?.({
      type: 'biu:qa-runtime-info-reply',
      reqId: msg.reqId,
      pid: process.pid,
      online: process.env.BIU_ONLINE ?? '',
      profile: process.env.BIU_PROFILE ?? '',
      hasDatabaseUrl: Boolean(
        String(process.env.BIU_DATABASE_URL ?? '').trim() || String(process.env.DATABASE_URL ?? '').trim(),
      ),
    })
  }
})

await import('../../host/index.ts')

export {}
