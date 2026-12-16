import { LOCAL_INDEX_BROADCAST_CHANNEL, type SyncDeltaMessage } from './types.ts'

function createTabSourceId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

let tabSourceId = createTabSourceId()
let broadcastChannel: BroadcastChannel | null = null
let broadcastInitAttempted = false

export function getTabSourceId(): string {
  return tabSourceId
}

export function ensureBroadcastChannel(
  onMessage: (msg: SyncDeltaMessage | null) => void,
): BroadcastChannel | null {
  if (broadcastChannel) return broadcastChannel
  if (broadcastInitAttempted) return null
  broadcastInitAttempted = true
  try {
    const BC = globalThis.BroadcastChannel
    if (typeof BC !== 'function') return null
    const ch = new BC(LOCAL_INDEX_BROADCAST_CHANNEL)
    ch.onmessage = (event: MessageEvent) => {
      onMessage(event.data as SyncDeltaMessage | null)
    }
    broadcastChannel = ch
    return ch
  } catch {
    return null
  }
}

export function postBroadcastDelta(
  msg: SyncDeltaMessage,
  onMessage: (msg: SyncDeltaMessage | null) => void,
): void {
  const ch = ensureBroadcastChannel(onMessage)
  if (!ch) return
  try {
    ch.postMessage(msg)
  } catch {
    /* ignore closed/restricted channel */
  }
}

export function resetBroadcastSyncForTest(): void {
  if (broadcastChannel) {
    try {
      broadcastChannel.close()
    } catch {
      /* ignore */
    }
    broadcastChannel = null
  }
  broadcastInitAttempted = false
  tabSourceId = createTabSourceId()
}
