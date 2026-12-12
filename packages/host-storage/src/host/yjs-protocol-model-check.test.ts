/**
 * Explicit-State BFS Model Checker & fast-check Long-Trace Verifier
 * 1:1 isomorphic to `docs/formal/YjsRoomProtocol.tla` / `.cfg`.
 *
 * Zero external dependencies (no Java/TLC required): exhaustively explores
 * the complete finite reachable state graph in Vitest and mechanically proves:
 *   - 6 Core Safety Invariants:
 *       TypeOK, SingleGenesis (I6), WatermarkBounds (I7a),
 *       NoLostCommittedUpdate (I7b), MonotonicProjection (I8),
 *       ReadOnlyCannotMutate (I9a)
 *   - 4 Monotonic Action Invariants:
 *       projectedSeq' >= projectedSeq, compactedSeq' >= compactedSeq,
 *       headSeq' >= headSeq, committedOps' >= committedOps
 *   - 2 Liveness / Quiescence Theorems (I9b):
 *       EventualConvergence (I9b-1 / SEC) & EventualProjection (I9b-2),
 *       mechanically proved via drain-subgraph acyclicity + sink verification
 *       across 100% of reachable states.
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

// ---------------------------------------------------------------------------
// Configuration & Fault-Injection Flags
// ---------------------------------------------------------------------------

type Perm = 'write' | 'read' | 'revoked'
type GenesisJob = 'idle' | 'prepared'

interface CompactJob {
  readonly targetSeq: number
  readonly snap: bigint
}

interface ProjJob {
  readonly seq: number
  readonly doc: bigint
}

interface LogEntry {
  readonly seq: number
  readonly op: bigint
}

type BugVariant =
  | 'none'
  | 'no_insert_or_ignore'
  | 'compact_overwrite_snapshot'
  | 'no_monotonic_project_guard'
  | 'no_permission_guard'

interface ModelConfig {
  readonly pods: readonly string[]
  readonly clients: readonly string[]
  readonly initPerm: readonly Perm[]
  readonly initPod: readonly number[] // index into pods
  readonly revocableClients: ReadonlySet<number>
  readonly offlineClients: ReadonlySet<number>
  readonly maxWrites: number
  readonly singleOpPerActor: boolean // true for finite exhaustive BFS, false for unbounded fast-check
  readonly bug: BugVariant
}

// ---------------------------------------------------------------------------
// State Structure (1:1 with YjsRoomProtocol.tla VARIABLES)
// ---------------------------------------------------------------------------

interface ProtocolState {
  // Shared DB
  readonly genesisSet: bigint
  readonly snapshotSet: bigint
  readonly headSeq: number
  readonly compactedSeq: number
  readonly projectedSeq: number
  readonly updateLog: readonly LogEntry[]
  readonly derivedIndex: bigint

  // Multi-Pod Rooms, Redis Broadcast Bus, and In-Flight 2-Phase Jobs
  readonly podRoom: readonly bigint[]
  readonly podBus: readonly bigint[]
  readonly podGenesisJob: readonly GenesisJob[]
  readonly podCompactJob: readonly (CompactJob | null)[]
  readonly podProjJob: readonly (ProjJob | null)[]

  // Clients
  readonly clientPerm: readonly Perm[]
  readonly clientPod: readonly number[] // -1 === "offline"
  readonly clientDoc: readonly bigint[]
  readonly clientPending: readonly bigint[]

  // Verification Ghost / History Variables
  readonly committedOps: bigint
  readonly seqOp: readonly bigint[] // 1-indexed via seqOp[seq - 1]
  readonly forbiddenOps: bigint
  readonly maxProjectedSeq: number
  readonly usedOps: bigint
  readonly nextDynamicBit: number // used only when singleOpPerActor === false
}

// ---------------------------------------------------------------------------
// Bitmask / Set Helpers (isomorphic to TLA+ SUBSET Ops)
// ---------------------------------------------------------------------------

function popcount(mask: bigint): number {
  let count = 0
  let v = mask
  while (v !== 0n) {
    v &= v - 1n
    count++
  }
  return count
}

function iterBits(mask: bigint): bigint[] {
  const out: bigint[] = []
  let v = mask
  while (v !== 0n) {
    const low = v & -v
    out.push(low)
    v ^= low
  }
  return out
}

// Deterministic op bit assignment for finite exhaustive BFS (singleOpPerActor = true):
//   [0 .. P-1]               : GenOp(podIdx)
//   [P .. P+C-1]             : ClientOp(clientIdx)
//   [P+C .. P+2C-1]          : UnauthOp(clientIdx)
//   [P+2C]                   : AgentOp
//   [P+2C+1]                 : RollbackOp
interface OpLayout {
  readonly genBase: number
  readonly clientBase: number
  readonly unauthBase: number
  readonly agentBit: bigint
  readonly rollbackBit: bigint
  readonly genMask: bigint
  readonly dynamicStartBit: number
}

function buildOpLayout(cfg: ModelConfig): OpLayout {
  const P = cfg.pods.length
  const C = cfg.clients.length
  const genBase = 0
  const clientBase = P
  const unauthBase = P + C
  const agentBit = 1n << BigInt(P + 2 * C)
  const rollbackBit = 1n << BigInt(P + 2 * C + 1)
  let genMask = 0n
  for (let p = 0; p < P; p++) {
    genMask |= 1n << BigInt(genBase + p)
  }
  return {
    genBase,
    clientBase,
    unauthBase,
    agentBit,
    rollbackBit,
    genMask,
    dynamicStartBit: P + 2 * C + 2,
  }
}

function genOpBit(layout: OpLayout, podIdx: number): bigint {
  return 1n << BigInt(layout.genBase + podIdx)
}

function clientOpBit(layout: OpLayout, clientIdx: number): bigint {
  return 1n << BigInt(layout.clientBase + clientIdx)
}

function unauthOpBit(layout: OpLayout, clientIdx: number): bigint {
  return 1n << BigInt(layout.unauthBase + clientIdx)
}

// ---------------------------------------------------------------------------
// Helper Operators (1:1 with YjsRoomProtocol.tla Helpers)
// ---------------------------------------------------------------------------

function allLogOps(s: ProtocolState): bigint {
  let acc = 0n
  for (const e of s.updateLog) acc |= e.op
  return acc
}

function uncompactedLogOps(s: ProtocolState): bigint {
  let acc = 0n
  for (const e of s.updateLog) {
    if (e.seq > s.compactedSeq) acc |= e.op
  }
  return acc
}

function dbDocState(s: ProtocolState): bigint {
  return s.snapshotSet | uncompactedLogOps(s)
}

function committedPrefix(s: ProtocolState, seq: number): bigint {
  let acc = s.genesisSet
  for (let k = 0; k < seq; k++) {
    acc |= s.seqOp[k] ?? 0n
  }
  return acc
}

function unionPodRooms(s: ProtocolState): bigint {
  let acc = 0n
  for (const r of s.podRoom) acc |= r
  return acc
}

function totalPendingAuthorizedOps(s: ProtocolState): number {
  let mask = 0n
  for (const p of s.clientPending) mask |= p
  return popcount(mask)
}

function allocatedWriteSlots(s: ProtocolState): number {
  return s.headSeq + totalPendingAuthorizedOps(s)
}

function createInitialState(cfg: ModelConfig, layout: OpLayout): ProtocolState {
  const P = cfg.pods.length
  const C = cfg.clients.length
  let initForbidden = 0n
  for (let c = 0; c < C; c++) {
    if (cfg.initPerm[c] !== 'write') {
      initForbidden |= unauthOpBit(layout, c)
    }
  }
  return {
    genesisSet: 0n,
    snapshotSet: 0n,
    headSeq: 0,
    compactedSeq: 0,
    projectedSeq: 0,
    updateLog: [],
    derivedIndex: 0n,

    podRoom: Array.from({ length: P }, () => 0n),
    podBus: Array.from({ length: P }, () => 0n),
    podGenesisJob: Array.from({ length: P }, () => 'idle' as const),
    podCompactJob: Array.from({ length: P }, () => null),
    podProjJob: Array.from({ length: P }, () => null),

    clientPerm: [...cfg.initPerm],
    clientPod: [...cfg.initPod],
    clientDoc: Array.from({ length: C }, () => 0n),
    clientPending: Array.from({ length: C }, () => 0n),

    committedOps: 0n,
    seqOp: [],
    forbiddenOps: initForbidden,
    maxProjectedSeq: 0,
    usedOps: 0n,
    nextDynamicBit: layout.dynamicStartBit,
  }
}

// ---------------------------------------------------------------------------
// Canonical State Serialization (lossless bijection for BFS deduplication)
// ---------------------------------------------------------------------------

function encodeState(s: ProtocolState): string {
  const parts: string[] = [
    s.genesisSet.toString(36),
    s.snapshotSet.toString(36),
    String(s.headSeq),
    String(s.compactedSeq),
    String(s.projectedSeq),
    s.derivedIndex.toString(36),
    s.committedOps.toString(36),
    s.forbiddenOps.toString(36),
    String(s.maxProjectedSeq),
    s.usedOps.toString(36),
    s.updateLog.map((e) => `${e.seq}:${e.op.toString(36)}`).join(','),
    s.seqOp.map((op) => op.toString(36)).join(','),
    s.podRoom.map((m) => m.toString(36)).join(','),
    s.podBus.map((m) => m.toString(36)).join(','),
    s.podGenesisJob.map((j) => (j === 'idle' ? '0' : '1')).join(''),
    s.podCompactJob
      .map((j) => (j === null ? '_' : `${j.targetSeq}:${j.snap.toString(36)}`))
      .join(','),
    s.podProjJob
      .map((j) => (j === null ? '_' : `${j.seq}:${j.doc.toString(36)}`))
      .join(','),
    s.clientPerm.map((p) => p[0]).join(''),
    s.clientPod.join(','),
    s.clientDoc.map((m) => m.toString(36)).join(','),
    s.clientPending.map((m) => m.toString(36)).join(','),
  ]
  return parts.join('|')
}

// ---------------------------------------------------------------------------
// Next-State Transition Generator (1:1 with YjsRoomProtocol.tla Actions)
// ---------------------------------------------------------------------------

interface Transition {
  readonly actionType: string
  readonly label: string
  readonly isDrain: boolean // fair background convergence / drain action
  readonly next: ProtocolState
}

function fanoutToConnectedClients(
  s: ProtocolState,
  podIdx: number,
  ops: bigint,
  extraClientIdx = -1,
): bigint[] {
  return s.clientDoc.map((doc, c) =>
    s.clientPod[c] === podIdx &&
    (c === extraClientIdx || s.clientPending[c] === 0n)
      ? doc | ops
      : doc,
  )
}

function appendCommitToDB(
  s: ProtocolState,
  podIdx: number,
  op: bigint,
  extraClientIdx = -1,
): Pick<
  ProtocolState,
  | 'headSeq'
  | 'updateLog'
  | 'seqOp'
  | 'committedOps'
  | 'podRoom'
  | 'podBus'
  | 'clientDoc'
> {
  const nextSeq = s.headSeq + 1
  const podRoom = [...s.podRoom]
  podRoom[podIdx] = podRoom[podIdx]! | op
  const podBus = s.podBus.map((b, q) => (q === podIdx ? b : b | op))
  const clientDoc = fanoutToConnectedClients(s, podIdx, op, extraClientIdx)
  return {
    headSeq: nextSeq,
    updateLog: [...s.updateLog, { seq: nextSeq, op }],
    seqOp: [...s.seqOp, op],
    committedOps: s.committedOps | op,
    podRoom,
    podBus,
    clientDoc,
  }
}

function nextTransitions(
  s: ProtocolState,
  cfg: ModelConfig,
  layout: OpLayout,
): Transition[] {
  const out: Transition[] = []
  const P = cfg.pods.length
  const C = cfg.clients.length
  const genesisSettled =
    s.genesisSet !== 0n &&
    (!cfg.singleOpPerActor || s.podGenesisJob.every((j) => j === 'idle'))

  const allocDynamicOp = (): { op: bigint; nextDynamicBit: number } => ({
    op: 1n << BigInt(s.nextDynamicBit),
    nextDynamicBit: s.nextDynamicBit + 1,
  })

  // -------------------------------------------------------------------------
  // Action 1: PrepareGenesis(pod) & CommitGenesis(pod)
  // -------------------------------------------------------------------------
  for (let p = 0; p < P; p++) {
    if (s.genesisSet === 0n && s.podGenesisJob[p] === 'idle') {
      const podGenesisJob = [...s.podGenesisJob]
      podGenesisJob[p] = 'prepared'
      out.push({
        actionType: 'PrepareGenesis',
        label: `PrepareGenesis(${cfg.pods[p]})`,
        isDrain: false,
        next: { ...s, podGenesisJob },
      })
    }

    if (s.podGenesisJob[p] === 'prepared') {
      const podGenesisJob = [...s.podGenesisJob]
      podGenesisJob[p] = 'idle'
      const g = genOpBit(layout, p)

      if (cfg.bug === 'no_insert_or_ignore') {
        // BUG 1: Missing PK INSERT OR IGNORE -> concurrent pod overwrites/merges duplicate genesis!
        const podRoom = [...s.podRoom]
        podRoom[p] = podRoom[p]! | g
        const podBus = s.podBus.map((b, q) => (q === p ? b : b | g))
        const clientDoc = fanoutToConnectedClients(s, p, g)
        out.push({
          actionType: 'CommitGenesis',
          label: `CommitGenesis(${cfg.pods[p]})[BUG:no_insert_or_ignore]`,
          isDrain: true,
          next: {
            ...s,
            genesisSet: s.genesisSet | g,
            snapshotSet: s.snapshotSet | g,
            derivedIndex: s.derivedIndex | g,
            committedOps: s.committedOps | g,
            podRoom,
            podBus,
            clientDoc,
            podGenesisJob,
          },
        })
      } else if (s.genesisSet === 0n) {
        // Correct: PK INSERT OR IGNORE wins
        const podRoom = [...s.podRoom]
        podRoom[p] = podRoom[p]! | g
        const podBus = s.podBus.map((b, q) => (q === p ? b : b | g))
        const clientDoc = fanoutToConnectedClients(s, p, g)
        out.push({
          actionType: 'CommitGenesis',
          label: `CommitGenesis(${cfg.pods[p]})[win]`,
          isDrain: true,
          next: {
            ...s,
            genesisSet: g,
            snapshotSet: g,
            derivedIndex: g,
            committedOps: g,
            podRoom,
            podBus,
            clientDoc,
            podGenesisJob,
          },
        })
      } else {
        // Correct: PK INSERT OR IGNORE loses; discard duplicate genesis, adopt DB state
        const podRoom = [...s.podRoom]
        const adopted = podRoom[p]! | dbDocState(s)
        podRoom[p] = adopted
        const clientDoc = fanoutToConnectedClients(s, p, adopted)
        out.push({
          actionType: 'CommitGenesis',
          label: `CommitGenesis(${cfg.pods[p]})[ignore]`,
          isDrain: true,
          next: {
            ...s,
            podRoom,
            clientDoc,
            podGenesisJob,
          },
        })
      }
    }
  }

  // -------------------------------------------------------------------------
  // Action 2: ClientDisconnect, ClientEditOffline, ClientReconnect,
  //           ClientSyncWrite, ClientUnauthorizedWrite, ClientSyncPull
  // -------------------------------------------------------------------------
  for (let c = 0; c < C; c++) {
    const cName = cfg.clients[c]!
    const perm = s.clientPerm[c]!
    const cPod = s.clientPod[c]!

    // ClientDisconnect(c)
    if (
      cfg.offlineClients.has(c) &&
      genesisSettled &&
      cPod !== -1 &&
      perm === 'write' &&
      (!cfg.singleOpPerActor || (s.usedOps & clientOpBit(layout, c)) === 0n)
    ) {
      const clientPod = [...s.clientPod]
      clientPod[c] = -1
      out.push({
        actionType: 'ClientDisconnect',
        label: `ClientDisconnect(${cName})`,
        isDrain: false,
        next: { ...s, clientPod },
      })
    }

    // ClientEditOffline(c)
    if (
      cfg.offlineClients.has(c) &&
      genesisSettled &&
      cPod === -1 &&
      perm === 'write' &&
      allocatedWriteSlots(s) < cfg.maxWrites
    ) {
      if (cfg.singleOpPerActor) {
        const op = clientOpBit(layout, c)
        if ((s.usedOps & op) === 0n) {
          const clientDoc = [...s.clientDoc]
          const clientPending = [...s.clientPending]
          clientDoc[c] = clientDoc[c]! | op
          clientPending[c] = clientPending[c]! | op
          out.push({
            actionType: 'ClientEditOffline',
            label: `ClientEditOffline(${cName})`,
            isDrain: false,
            next: {
              ...s,
              clientDoc,
              clientPending,
              usedOps: s.usedOps | op,
            },
          })
        }
      } else {
        const { op, nextDynamicBit } = allocDynamicOp()
        const clientDoc = [...s.clientDoc]
        const clientPending = [...s.clientPending]
        clientDoc[c] = clientDoc[c]! | op
        clientPending[c] = clientPending[c]! | op
        out.push({
          actionType: 'ClientEditOffline',
          label: `ClientEditOffline(${cName})`,
          isDrain: false,
          next: {
            ...s,
            clientDoc,
            clientPending,
            usedOps: s.usedOps | op,
            nextDynamicBit,
          },
        })
      }
    }

    // ClientReconnect(pod, c)
    if (
      cfg.offlineClients.has(c) &&
      cPod === -1 &&
      perm === 'write' &&
      (!cfg.singleOpPerActor || s.clientPending[c] !== 0n)
    ) {
      const targetPods = cfg.singleOpPerActor
        ? [Math.min(1, P - 1)] // SecondaryPod (cross-pod reconnect, 1:1 with TLA+)
        : Array.from({ length: P }, (_, i) => i)
      for (const p of targetPods) {
        const clientPod = [...s.clientPod]
        clientPod[c] = p
        out.push({
          actionType: 'ClientReconnect',
          label: `ClientReconnect(${cfg.pods[p]},${cName})`,
          isDrain: false,
          next: { ...s, clientPod },
        })
      }
    }

    // ClientSyncWrite(pod, c) — Subcase 2a (flush offline pending) & Subcase 2b (fresh online edit)
    if (genesisSettled && cPod !== -1 && perm === 'write') {
      const pendingOps = iterBits(s.clientPending[c]!)
      if (pendingOps.length > 0) {
        for (const op of pendingOps) {
          const dbPatch = appendCommitToDB(s, cPod, op, c)
          const clientPending = [...s.clientPending]
          clientPending[c] = clientPending[c]! & ~op
          out.push({
            actionType: 'ClientSyncWriteFlush',
            label: `ClientSyncWrite(${cfg.pods[cPod]},${cName})[flush]`,
            isDrain: true,
            next: {
              ...s,
              ...dbPatch,
              clientPending,
            },
          })
        }
      } else if (allocatedWriteSlots(s) < cfg.maxWrites) {
        if (cfg.singleOpPerActor) {
          const op = clientOpBit(layout, c)
          if ((s.usedOps & op) === 0n) {
            const dbPatch = appendCommitToDB(s, cPod, op, c)
            out.push({
              actionType: 'ClientSyncWrite',
              label: `ClientSyncWrite(${cfg.pods[cPod]},${cName})`,
              isDrain: false,
              next: {
                ...s,
                ...dbPatch,
                usedOps: s.usedOps | op,
              },
            })
          }
        } else {
          const { op, nextDynamicBit } = allocDynamicOp()
          const dbPatch = appendCommitToDB(s, cPod, op, c)
          out.push({
            actionType: 'ClientSyncWrite',
            label: `ClientSyncWrite(${cfg.pods[cPod]},${cName})`,
            isDrain: false,
            next: {
              ...s,
              ...dbPatch,
              usedOps: s.usedOps | op,
              nextDynamicBit,
            },
          })
        }
      }
    }

    // ClientUnauthorizedWrite(pod, c) — read-only or revoked client write frame -> REJECTED
    if (s.genesisSet !== 0n && (perm === 'read' || perm === 'revoked')) {
      if (cfg.singleOpPerActor) {
        const op = unauthOpBit(layout, c)
        if ((s.forbiddenOps & op) !== 0n) {
          if (
            cfg.bug === 'no_permission_guard' &&
            cPod !== -1 &&
            allocatedWriteSlots(s) < cfg.maxWrites
          ) {
            // BUG 4: Missing server permission check -> read-only write leaks into DB & Room!
            const dbPatch = appendCommitToDB(s, cPod, op, c)
            out.push({
              actionType: 'ClientUnauthorizedWrite',
              label: `ClientUnauthorizedWrite(${cName})[BUG:no_perm_guard]`,
              isDrain: false,
              next: {
                ...s,
                ...dbPatch,
              },
            })
          } else {
            out.push({
              actionType: 'ClientUnauthorizedWrite',
              label: `ClientUnauthorizedWrite(${cName})[rejected]`,
              isDrain: false,
              next: s,
            })
          }
        }
      } else {
        const { op, nextDynamicBit } = allocDynamicOp()
        out.push({
          actionType: 'ClientUnauthorizedWrite',
          label: `ClientUnauthorizedWrite(${cName})[rejected]`,
          isDrain: false,
          next: {
            ...s,
            forbiddenOps: s.forbiddenOps | op,
            nextDynamicBit,
          },
        })
      }
    }

    // ClientSyncPull replaced by PodBroadcastToClients(pod) below (1:1 with TLA+)
  }

  // PodBroadcastToClients(pod): deliver Pod Room updates to all connected clients on that Pod
  for (let p = 0; p < P; p++) {
    const roomMask = s.podRoom[p]!
    let needsSync = false
    for (let c = 0; c < C; c++) {
      if (s.clientPod[c] === p && (s.clientDoc[c]! & roomMask) !== roomMask) {
        needsSync = true
        break
      }
    }
    if (needsSync) {
      const clientDoc = s.clientDoc.map((doc, c) =>
        s.clientPod[c] === p ? doc | roomMask : doc,
      )
      out.push({
        actionType: 'PodBroadcastToClients',
        label: `PodBroadcastToClients(${cfg.pods[p]})`,
        isDrain: true,
        next: { ...s, clientDoc },
      })
    }
  }

  // -------------------------------------------------------------------------
  // Action 3: AgentBlockWrite(pod)
  // -------------------------------------------------------------------------
  if (genesisSettled && allocatedWriteSlots(s) < cfg.maxWrites) {
    if (cfg.singleOpPerActor) {
      const op = layout.agentBit
      if ((s.usedOps & op) === 0n) {
        const p = 0 // PrimaryPod (1:1 with TLA+)
        const dbPatch = appendCommitToDB(s, p, op)
        out.push({
          actionType: 'AgentBlockWrite',
          label: `AgentBlockWrite(${cfg.pods[p]})`,
          isDrain: false,
          next: {
            ...s,
            ...dbPatch,
            usedOps: s.usedOps | op,
          },
        })
      }
    } else {
      for (let p = 0; p < P; p++) {
        const { op, nextDynamicBit } = allocDynamicOp()
        const dbPatch = appendCommitToDB(s, p, op)
        out.push({
          actionType: 'AgentBlockWrite',
          label: `AgentBlockWrite(${cfg.pods[p]})`,
          isDrain: false,
          next: {
            ...s,
            ...dbPatch,
            usedOps: s.usedOps | op,
            nextDynamicBit,
          },
        })
      }
    }
  }

  // -------------------------------------------------------------------------
  // Action 4: RevokePermission(c)
  // -------------------------------------------------------------------------
  for (let c = 0; c < C; c++) {
    if (
      cfg.revocableClients.has(c) &&
      genesisSettled &&
      s.clientPerm[c] === 'write'
    ) {
      const clientPerm = [...s.clientPerm]
      const clientPod = [...s.clientPod]
      const clientPending = [...s.clientPending]
      const revokedPending = clientPending[c]!
      clientPerm[c] = 'revoked'
      clientPod[c] = -1 // immediate kick from Room
      clientPending[c] = 0n
      out.push({
        actionType: 'RevokePermission',
        label: `RevokePermission(${cfg.clients[c]})`,
        isDrain: false,
        next: {
          ...s,
          clientPerm,
          clientPod,
          clientPending,
          forbiddenOps:
            s.forbiddenOps | unauthOpBit(layout, c) | revokedPending,
        },
      })
    }
  }

  // -------------------------------------------------------------------------
  // Action 5: PodBusDeliver(pod, op) & PodBusDuplicateDeliver(pod, op)
  // -------------------------------------------------------------------------
  for (let p = 0; p < P; p++) {
    for (const op of iterBits(s.podBus[p]!)) {
      const podRoom = [...s.podRoom]
      const podBus = [...s.podBus]
      podRoom[p] = podRoom[p]! | op
      podBus[p] = podBus[p]! & ~op
      const clientDoc = fanoutToConnectedClients(s, p, op)
      out.push({
        actionType: 'PodBusDeliver',
        label: `PodBusDeliver(${cfg.pods[p]},0x${op.toString(16)})`,
        isDrain: true,
        next: { ...s, podRoom, podBus, clientDoc },
      })
    }

    // Duplicate redelivery of an already-applied committed op (idempotent self-edge)
    const dupCandidates = s.committedOps & s.podRoom[p]!
    if (dupCandidates !== 0n) {
      const lowestDup = dupCandidates & -dupCandidates
      const podRoom = [...s.podRoom]
      podRoom[p] = podRoom[p]! | lowestDup
      out.push({
        actionType: 'PodBusDuplicateDeliver',
        label: `PodBusDuplicateDeliver(${cfg.pods[p]},0x${lowestDup.toString(16)})`,
        isDrain: false,
        next: { ...s, podRoom },
      })
    }
  }

  // -------------------------------------------------------------------------
  // Action 6: StartCompact(pod) & CommitCompact(pod)
  // -------------------------------------------------------------------------
  const hasCompactAtHead = s.podCompactJob.some(
    (j) => j !== null && j.targetSeq === s.headSeq,
  )
  const expectedCompactPod = s.headSeq % 2 === 1 ? 0 : Math.min(1, P - 1)
  for (let p = 0; p < P; p++) {
    if (
      genesisSettled &&
      s.podCompactJob[p] === null &&
      s.headSeq > s.compactedSeq &&
      !hasCompactAtHead &&
      (!cfg.singleOpPerActor || p === expectedCompactPod)
    ) {
      const podCompactJob = [...s.podCompactJob]
      podCompactJob[p] = {
        targetSeq: s.headSeq,
        snap: dbDocState(s),
      }
      out.push({
        actionType: 'StartCompact',
        label: `StartCompact(${cfg.pods[p]},k=${s.headSeq})`,
        isDrain: false,
        next: { ...s, podCompactJob },
      })
    }

    const job = s.podCompactJob[p]
    if (job !== null) {
      const podCompactJob = [...s.podCompactJob]
      podCompactJob[p] = null
      const newCompacted =
        job.targetSeq > s.compactedSeq ? job.targetSeq : s.compactedSeq
      const nextLog = s.updateLog.filter((e) => e.seq > newCompacted)

      if (cfg.bug === 'compact_overwrite_snapshot') {
        // BUG 2: Overwrite snapshot directly with stale job.snap instead of merging latest snapshotSet!
        out.push({
          actionType: 'CommitCompact',
          label: `CommitCompact(${cfg.pods[p]},k=${job.targetSeq})[BUG:overwrite_snap]`,
          isDrain: true,
          next: {
            ...s,
            snapshotSet: job.snap,
            compactedSeq: newCompacted,
            updateLog: nextLog,
            podCompactJob,
          },
        })
      } else {
        // Correct: transactional monotonic Y.mergeUpdates(latestSnapshot, job.snap)
        out.push({
          actionType: 'CommitCompact',
          label: `CommitCompact(${cfg.pods[p]},k=${job.targetSeq})`,
          isDrain: true,
          next: {
            ...s,
            snapshotSet: s.snapshotSet | job.snap,
            compactedSeq: newCompacted,
            updateLog: nextLog,
            podCompactJob,
          },
        })
      }
    }
  }

  // -------------------------------------------------------------------------
  // Action 7: StartProject(pod) & CommitProject(pod)
  // -------------------------------------------------------------------------
  const hasProjAtHead = s.podProjJob.some(
    (j) => j !== null && j.seq === s.headSeq,
  )
  const expectedProjPod = s.headSeq % 2 === 1 ? 0 : Math.min(1, P - 1)
  for (let p = 0; p < P; p++) {
    if (
      genesisSettled &&
      s.podProjJob[p] === null &&
      s.headSeq > s.projectedSeq &&
      !hasProjAtHead &&
      (!cfg.singleOpPerActor || p === expectedProjPod)
    ) {
      const podProjJob = [...s.podProjJob]
      podProjJob[p] = {
        seq: s.headSeq,
        doc: dbDocState(s),
      }
      out.push({
        actionType: 'StartProject',
        label: `StartProject(${cfg.pods[p]},seq=${s.headSeq})`,
        isDrain: true,
        next: { ...s, podProjJob },
      })
    }

    const job = s.podProjJob[p]
    if (job !== null) {
      const podProjJob = [...s.podProjJob]
      podProjJob[p] = null

      if (cfg.bug === 'no_monotonic_project_guard') {
        // BUG 3: Missing `job.seq > projectedSeq` guard -> slow Pod overwrites with stale projection!
        out.push({
          actionType: 'CommitProject',
          label: `CommitProject(${cfg.pods[p]},seq=${job.seq})[BUG:no_monotonic_guard]`,
          isDrain: true,
          next: {
            ...s,
            projectedSeq: job.seq,
            derivedIndex: job.doc,
            maxProjectedSeq:
              job.seq > s.maxProjectedSeq ? job.seq : s.maxProjectedSeq,
            podProjJob,
          },
        })
      } else if (job.seq > s.projectedSeq && job.seq <= s.headSeq) {
        // Correct: strictly monotonic watermark advance
        out.push({
          actionType: 'CommitProject',
          label: `CommitProject(${cfg.pods[p]},seq=${job.seq})`,
          isDrain: true,
          next: {
            ...s,
            projectedSeq: job.seq,
            derivedIndex: job.doc,
            maxProjectedSeq:
              job.seq > s.maxProjectedSeq ? job.seq : s.maxProjectedSeq,
            podProjJob,
          },
        })
      } else {
        // Correct: discard stale projection job
        out.push({
          actionType: 'CommitProject',
          label: `CommitProject(${cfg.pods[p]},seq=${job.seq})[discard_stale]`,
          isDrain: true,
          next: {
            ...s,
            podProjJob,
          },
        })
      }
    }
  }

  // -------------------------------------------------------------------------
  // Action 8: ForwardRollback(pod)
  // -------------------------------------------------------------------------
  if (
    genesisSettled &&
    s.headSeq >= 1 &&
    allocatedWriteSlots(s) < cfg.maxWrites
  ) {
    if (cfg.singleOpPerActor) {
      const op = layout.rollbackBit
      if ((s.usedOps & op) === 0n) {
        const p = Math.min(1, P - 1) // SecondaryPod (1:1 with TLA+)
        const dbPatch = appendCommitToDB(s, p, op)
        out.push({
          actionType: 'ForwardRollback',
          label: `ForwardRollback(${cfg.pods[p]})`,
          isDrain: false,
          next: {
            ...s,
            ...dbPatch,
            usedOps: s.usedOps | op,
          },
        })
      }
    } else {
      for (let p = 0; p < P; p++) {
        const { op, nextDynamicBit } = allocDynamicOp()
        const dbPatch = appendCommitToDB(s, p, op)
        out.push({
          actionType: 'ForwardRollback',
          label: `ForwardRollback(${cfg.pods[p]})`,
          isDrain: false,
          next: {
            ...s,
            ...dbPatch,
            usedOps: s.usedOps | op,
            nextDynamicBit,
          },
        })
      }
    }
  }

  return out
}

// ---------------------------------------------------------------------------
// 6 Core Safety Invariants + Action Invariants + Quiescence Predicate
// ---------------------------------------------------------------------------

interface InvariantViolation {
  readonly invariant: string
  readonly detail: string
}

function checkStateInvariants(
  s: ProtocolState,
  cfg: ModelConfig,
  layout: OpLayout,
): InvariantViolation | null {
  // 1. TypeOK
  if ((s.genesisSet & ~layout.genMask) !== 0n) {
    return { invariant: 'TypeOK', detail: 'genesisSet contains non-genesis op' }
  }
  if (s.seqOp.length !== s.headSeq) {
    return {
      invariant: 'TypeOK',
      detail: `seqOp.length (${s.seqOp.length}) !== headSeq (${s.headSeq})`,
    }
  }
  for (const e of s.updateLog) {
    if (e.seq <= s.compactedSeq || e.seq > s.headSeq) {
      return {
        invariant: 'TypeOK',
        detail: `updateLog entry seq=${e.seq} outside (${s.compactedSeq}, ${s.headSeq}]`,
      }
    }
    if (s.seqOp[e.seq - 1] !== e.op) {
      return {
        invariant: 'TypeOK',
        detail: `updateLog entry seq=${e.seq} op mismatch with seqOp`,
      }
    }
  }

  // 2. I6: SingleGenesis
  const genesisCard = popcount(s.genesisSet)
  if (genesisCard > 1 || (s.genesisSet & s.snapshotSet) !== s.genesisSet) {
    return {
      invariant: 'SingleGenesis (I6)',
      detail: `Cardinality(genesisSet)=${genesisCard}, genesisSet=0x${s.genesisSet.toString(16)}, snapshotSet=0x${s.snapshotSet.toString(16)}`,
    }
  }

  // 3. I7a: WatermarkBounds
  if (
    s.compactedSeq < 0 ||
    s.compactedSeq > s.headSeq ||
    s.projectedSeq < 0 ||
    s.projectedSeq > s.headSeq
  ) {
    return {
      invariant: 'WatermarkBounds (I7a)',
      detail: `head=${s.headSeq}, compacted=${s.compactedSeq}, projected=${s.projectedSeq}`,
    }
  }

  // 4. I7b: NoLostCommittedUpdate
  const dbDoc = dbDocState(s)
  if (dbDoc !== s.committedOps) {
    return {
      invariant: 'NoLostCommittedUpdate (I7b)',
      detail: `dbDocState=0x${dbDoc.toString(16)} !== committedOps=0x${s.committedOps.toString(16)} (lost=0x${(s.committedOps & ~dbDoc).toString(16)})`,
    }
  }
  const expectedPrefix = committedPrefix(s, s.headSeq)
  if (s.committedOps !== expectedPrefix) {
    return {
      invariant: 'NoLostCommittedUpdate (I7b)',
      detail: `committedOps=0x${s.committedOps.toString(16)} !== CommittedPrefix(headSeq)=0x${expectedPrefix.toString(16)}`,
    }
  }

  // 5. I8: MonotonicProjection
  if (s.projectedSeq !== s.maxProjectedSeq) {
    return {
      invariant: 'MonotonicProjection (I8)',
      detail: `projectedSeq=${s.projectedSeq} regressed below maxProjectedSeq=${s.maxProjectedSeq}`,
    }
  }
  const expectedProj = committedPrefix(s, s.projectedSeq)
  if (s.derivedIndex !== expectedProj) {
    return {
      invariant: 'MonotonicProjection (I8)',
      detail: `derivedIndex=0x${s.derivedIndex.toString(16)} !== CommittedPrefix(${s.projectedSeq})=0x${expectedProj.toString(16)}`,
    }
  }

  // 6. I9a: ReadOnlyCannotMutate
  const allDbAndRooms =
    s.snapshotSet |
    allLogOps(s) |
    unionPodRooms(s) |
    s.derivedIndex |
    s.committedOps
  if ((s.forbiddenOps & allDbAndRooms) !== 0n) {
    return {
      invariant: 'ReadOnlyCannotMutate (I9a)',
      detail: `forbiddenOps leaked into DB/Rooms: 0x${(s.forbiddenOps & allDbAndRooms).toString(16)}`,
    }
  }

  // Quiescent Safety Corollary (QuiescentSEC)
  if (isQuiescent(s) && s.projectedSeq === s.headSeq) {
    const converged = checkConvergedQuiescent(s, cfg)
    if (converged !== null) return converged
  }

  return null
}

function checkTransitionInvariants(
  prev: ProtocolState,
  next: ProtocolState,
): InvariantViolation | null {
  if (next.projectedSeq < prev.projectedSeq) {
    return {
      invariant: 'MonotonicProjection (I8)',
      detail: `projectedSeq regressed ${prev.projectedSeq} -> ${next.projectedSeq}`,
    }
  }
  if (next.compactedSeq < prev.compactedSeq) {
    return {
      invariant: 'WatermarkBounds (I7a)',
      detail: `compactedSeq regressed ${prev.compactedSeq} -> ${next.compactedSeq}`,
    }
  }
  if (next.headSeq < prev.headSeq) {
    return {
      invariant: 'WatermarkBounds (I7a)',
      detail: `headSeq regressed ${prev.headSeq} -> ${next.headSeq}`,
    }
  }
  if ((prev.committedOps & next.committedOps) !== prev.committedOps) {
    return {
      invariant: 'NoLostCommittedUpdate (I7b)',
      detail: `committedOps shrank from 0x${prev.committedOps.toString(16)} to 0x${next.committedOps.toString(16)}`,
    }
  }
  return null
}

function isQuiescent(s: ProtocolState): boolean {
  for (let p = 0; p < s.podRoom.length; p++) {
    if (s.podBus[p] !== 0n) return false
    if (s.podGenesisJob[p] !== 'idle') return false
    if (s.podCompactJob[p] !== null) return false
    if (s.podProjJob[p] !== null) return false
  }
  for (let c = 0; c < s.clientPod.length; c++) {
    const pod = s.clientPod[c]!
    if (pod !== -1) {
      if (s.clientPending[c] !== 0n) return false
      const roomMask = s.podRoom[pod]!
      if ((s.clientDoc[c]! & roomMask) !== roomMask) return false
    }
  }
  return true
}

function checkConvergedQuiescent(
  s: ProtocolState,
  cfg: ModelConfig,
): InvariantViolation | null {
  const dbDoc = dbDocState(s)
  for (let p = 0; p < cfg.pods.length; p++) {
    if (s.podRoom[p] !== dbDoc) {
      return {
        invariant: 'EventualConvergence (I9b-1)',
        detail: `Pod ${cfg.pods[p]} room=0x${s.podRoom[p]!.toString(16)} !== dbDoc=0x${dbDoc.toString(16)}`,
      }
    }
  }
  for (let c = 0; c < cfg.clients.length; c++) {
    if (s.clientPod[c] !== -1 && s.clientDoc[c] !== dbDoc) {
      return {
        invariant: 'EventualConvergence (I9b-1)',
        detail: `Online client ${cfg.clients[c]} doc=0x${s.clientDoc[c]!.toString(16)} !== dbDoc=0x${dbDoc.toString(16)}`,
      }
    }
  }
  if (s.projectedSeq !== s.headSeq || s.derivedIndex !== dbDoc) {
    return {
      invariant: 'EventualProjection (I9b-2)',
      detail: `projectedSeq=${s.projectedSeq} !== headSeq=${s.headSeq} or derivedIndex=0x${s.derivedIndex.toString(16)} !== dbDoc=0x${dbDoc.toString(16)}`,
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Explicit-State BFS Exhaustive Model Checker (with Shortest Counterexample
// Reconstruction & Drain-Subgraph Liveness Proof)
// ---------------------------------------------------------------------------

interface BfsResult {
  readonly ok: boolean
  readonly statesExplored: number
  readonly edgesExplored: number
  readonly quiescentStates: number
  readonly maxDepth: number
  readonly actionCounts: ReadonlyMap<string, number>
  readonly maxHeadSeqReached: number
  readonly maxCompactedSeqReached: number
  readonly maxProjectedSeqReached: number
  readonly violation: InvariantViolation | null
  readonly counterexampleTrace: readonly string[]
  readonly livenessOk: boolean
  readonly livenessViolation: string | null
}

function runExhaustiveBfs(
  cfg: ModelConfig,
  opts: { verifyLiveness: boolean; maxStates?: number },
): BfsResult {
  const layout = buildOpLayout(cfg)
  const init = createInitialState(cfg, layout)
  const initKey = encodeState(init)

  const stateToId = new Map<string, number>([[initKey, 0]])
  const states: ProtocolState[] = [init]
  const parentId: number[] = [-1]
  const parentAction: string[] = ['<Init>']
  const depth: number[] = [0]
  const drainAdj: number[][] = [[]]

  const actionCounts = new Map<string, number>()
  let edgesExplored = 0
  let quiescentStates = 0
  let maxDepth = 0
  let maxHeadSeqReached = 0
  let maxCompactedSeqReached = 0
  let maxProjectedSeqReached = 0

  const reconstructTrace = (nodeId: number, finalAction?: string): string[] => {
    const trace: string[] = []
    let cur = nodeId
    while (cur > 0) {
      trace.push(parentAction[cur]!)
      cur = parentId[cur]!
    }
    trace.reverse()
    if (finalAction) trace.push(finalAction)
    return trace
  }

  const initViolation = checkStateInvariants(init, cfg, layout)
  if (initViolation) {
    return {
      ok: false,
      statesExplored: 1,
      edgesExplored: 0,
      quiescentStates: 0,
      maxDepth: 0,
      actionCounts,
      maxHeadSeqReached: 0,
      maxCompactedSeqReached: 0,
      maxProjectedSeqReached: 0,
      violation: initViolation,
      counterexampleTrace: [],
      livenessOk: false,
      livenessViolation: null,
    }
  }

  const maxStates = opts.maxStates ?? 500_000
  let head = 0

  while (head < states.length) {
    const curId = head++
    const cur = states[curId]!
    const curDepth = depth[curId]!
    if (curDepth > maxDepth) maxDepth = curDepth

    if (cur.headSeq > maxHeadSeqReached) maxHeadSeqReached = cur.headSeq
    if (cur.compactedSeq > maxCompactedSeqReached) {
      maxCompactedSeqReached = cur.compactedSeq
    }
    if (cur.projectedSeq > maxProjectedSeqReached) {
      maxProjectedSeqReached = cur.projectedSeq
    }

    if (isQuiescent(cur) && cur.projectedSeq === cur.headSeq) {
      quiescentStates++
    }

    const transitions = nextTransitions(cur, cfg, layout)
    const curDrainNeighbors = drainAdj[curId]!

    for (const tr of transitions) {
      edgesExplored++
      actionCounts.set(tr.actionType, (actionCounts.get(tr.actionType) ?? 0) + 1)

      // Check transition (action) invariants before deduplicating
      const trViolation = checkTransitionInvariants(cur, tr.next)
      if (trViolation) {
        return {
          ok: false,
          statesExplored: states.length,
          edgesExplored,
          quiescentStates,
          maxDepth,
          actionCounts,
          maxHeadSeqReached,
          maxCompactedSeqReached,
          maxProjectedSeqReached,
          violation: trViolation,
          counterexampleTrace: reconstructTrace(curId, tr.label),
          livenessOk: false,
          livenessViolation: null,
        }
      }

      const nextKey = encodeState(tr.next)
      let nextId = stateToId.get(nextKey)

      if (nextId === undefined) {
        // Check state invariants immediately on first discovery (guarantees shortest BFS counterexample!)
        const stViolation = checkStateInvariants(tr.next, cfg, layout)
        if (stViolation) {
          return {
            ok: false,
            statesExplored: states.length + 1,
            edgesExplored,
            quiescentStates,
            maxDepth: curDepth + 1,
            actionCounts,
            maxHeadSeqReached,
            maxCompactedSeqReached,
            maxProjectedSeqReached,
            violation: stViolation,
            counterexampleTrace: reconstructTrace(curId, tr.label),
            livenessOk: false,
            livenessViolation: null,
          }
        }

        if (states.length >= maxStates) {
          throw new Error(
            `BFS exceeded safety cap (${maxStates} states); tighten model budget`,
          )
        }

        nextId = states.length
        stateToId.set(nextKey, nextId)
        states.push(tr.next)
        parentId.push(curId)
        parentAction.push(tr.label)
        depth.push(curDepth + 1)
        drainAdj.push([])
      }

      if (opts.verifyLiveness && tr.isDrain) {
        curDrainNeighbors.push(nextId)
      }
    }
  }

  // Mechanical Liveness Proof (I9b-1 & I9b-2) across 100% of reachable states:
  // Verify that the fair-drain subgraph G_drain = (V, E_drain):
  //   1. Is strictly acyclic (Kahn's algorithm visits all |V| states -> no fair livelock cycles!)
  //   2. Every sink (out-degree 0 in G_drain) satisfies IsQuiescent /\ EventualConvergence /\ EventualProjection
  // Therefore, from EVERY reachable state s in V, every fair drain execution MUST terminate
  // in finitely many steps at a fully converged, fully projected quiescent state!
  let livenessOk = true
  let livenessViolation: string | null = null

  if (opts.verifyLiveness) {
    const N = states.length
    const inDegree = new Int32Array(N)
    for (let u = 0; u < N; u++) {
      const neighbors = drainAdj[u]!
      if (neighbors.length === 0) {
        const st = states[u]!
        if (!isQuiescent(st)) {
          livenessOk = false
          livenessViolation = `Drain sink #${u} is not quiescent (trace: ${reconstructTrace(u).join(' -> ')})`
          break
        }
        const convErr = checkConvergedQuiescent(st, cfg)
        if (convErr !== null) {
          livenessOk = false
          livenessViolation = `Drain sink #${u} failed ${convErr.invariant}: ${convErr.detail} (trace: ${reconstructTrace(u).join(' -> ')})`
          break
        }
      } else {
        for (const v of neighbors) {
          inDegree[v] = inDegree[v]! + 1
        }
      }
    }

    if (livenessOk) {
      // Kahn's topological sort proves G_drain is a DAG (zero drain cycles)
      const q = new Int32Array(N)
      let qHead = 0
      let qTail = 0
      for (let i = 0; i < N; i++) {
        if (inDegree[i] === 0) q[qTail++] = i
      }
      let visited = 0
      while (qHead < qTail) {
        const u = q[qHead++]!
        visited++
        for (const v of drainAdj[u]!) {
          const deg = inDegree[v]! - 1
          inDegree[v] = deg
          if (deg === 0) q[qTail++] = v
        }
      }
      if (visited !== N) {
        livenessOk = false
        livenessViolation = `Drain subgraph contains a cycle (${N - visited} states in or reachable from drain cycles)`
      }
    }
  }

  return {
    ok: true,
    statesExplored: states.length,
    edgesExplored,
    quiescentStates,
    maxDepth,
    actionCounts,
    maxHeadSeqReached,
    maxCompactedSeqReached,
    maxProjectedSeqReached,
    violation: null,
    counterexampleTrace: [],
    livenessOk,
    livenessViolation,
  }
}

// ---------------------------------------------------------------------------
// Standard 2-Pod x 3-Client Model Configuration (matches YjsRoomProtocol.cfg)
// ---------------------------------------------------------------------------

function makeStandardBfsConfig(bug: BugVariant = 'none'): ModelConfig {
  return {
    pods: ['p1', 'p2'],
    clients: ['c1', 'c2', 'c3'],
    // c1: writable + offline/reconnect; c2: writable + realtime revoke; c3: read-only
    initPerm: ['write', 'write', 'read'],
    initPod: [0, 1, 1], // c1 -> p1 (PrimaryPod), c2 -> p2, c3 -> p2 (SecondaryPod)
    revocableClients: new Set([1]),
    offlineClients: new Set([0]),
    maxWrites: 2,
    singleOpPerActor: true,
    bug,
  }
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe('YjsRoomProtocol formal model checking (1:1 isomorphic to YjsRoomProtocol.tla)', () => {
  it('Test 1: exhaustive BFS proves all 6 safety invariants (I6, I7a, I7b, I8, I9a, TypeOK) and 2 liveness theorems (I9b) across 100% of reachable states', () => {
    const cfg = makeStandardBfsConfig('none')
    const result = runExhaustiveBfs(cfg, {
      verifyLiveness: true,
      maxStates: 400_000,
    })

    expect(result.violation).toBeNull()
    expect(result.ok).toBe(true)
    expect(result.livenessViolation).toBeNull()
    expect(result.livenessOk).toBe(true)

    // Ensure non-trivial exhaustive exploration (tens of thousands of states & hundreds of thousands of edges)
    expect(result.statesExplored).toBeGreaterThan(10_000)
    expect(result.edgesExplored).toBeGreaterThan(50_000)
    expect(result.quiescentStates).toBeGreaterThan(100)

    // Verify full protocol watermark coverage
    expect(result.maxHeadSeqReached).toBe(2)
    expect(result.maxCompactedSeqReached).toBe(2)
    expect(result.maxProjectedSeqReached).toBe(2)

    // Verify EVERY protocol action fired during exhaustive exploration
    const expectedActions = [
      'PrepareGenesis',
      'CommitGenesis',
      'ClientDisconnect',
      'ClientEditOffline',
      'ClientReconnect',
      'ClientSyncWrite',
      'ClientSyncWriteFlush',
      'ClientUnauthorizedWrite',
      'PodBroadcastToClients',
      'AgentBlockWrite',
      'RevokePermission',
      'PodBusDeliver',
      'PodBusDuplicateDeliver',
      'StartCompact',
      'CommitCompact',
      'StartProject',
      'CommitProject',
      'ForwardRollback',
    ]
    for (const action of expectedActions) {
      expect(
        result.actionCounts.get(action) ?? 0,
        `expected action "${action}" to be exercised in BFS`,
      ).toBeGreaterThan(0)
    }

    // Emit machine-verifiable proof summary into test logs
    console.info(
      `[YjsRoomProtocol BFS Proof] states=${result.statesExplored}, edges=${result.edgesExplored}, quiescent=${result.quiescentStates}, maxDepth=${result.maxDepth}, liveness=PROVED`,
    )
  }, 30_000)

  describe('Test 2: negative bug-injection verifies BFS finds shortest counterexamples for real protocol bugs', () => {
    it('Bug 1 (remove INSERT OR IGNORE lock) -> catches SingleGenesis (I6) double-genesis counterexample', () => {
      const cfg = makeStandardBfsConfig('no_insert_or_ignore')
      const result = runExhaustiveBfs(cfg, { verifyLiveness: false })

      expect(result.ok).toBe(false)
      expect(result.violation).not.toBeNull()
      expect(result.violation!.invariant).toBe('SingleGenesis (I6)')
      // Shortest race: PrepareGenesis(p1) -> PrepareGenesis(p2) -> CommitGenesis(p1) -> CommitGenesis(p2)
      expect(result.counterexampleTrace.length).toBe(4)
      expect(result.counterexampleTrace[0]).toMatch(/^PrepareGenesis/)
      expect(result.counterexampleTrace[1]).toMatch(/^PrepareGenesis/)
      expect(result.counterexampleTrace[2]).toMatch(/^CommitGenesis/)
      expect(result.counterexampleTrace[3]).toMatch(/^CommitGenesis/)

      console.info(
        `[Bug 1 Counterexample] len=${result.counterexampleTrace.length}, trace=${result.counterexampleTrace.join(' -> ')}`,
      )
    })

    it('Bug 2 (compaction overwrites snapshot without merging latest dbSnap) -> catches NoLostCommittedUpdate (I7b) counterexample', () => {
      const cfg = makeStandardBfsConfig('compact_overwrite_snapshot')
      const result = runExhaustiveBfs(cfg, { verifyLiveness: false })

      expect(result.ok).toBe(false)
      expect(result.violation).not.toBeNull()
      expect(result.violation!.invariant).toBe('NoLostCommittedUpdate (I7b)')
      expect(result.counterexampleTrace.length).toBeGreaterThanOrEqual(7)
      expect(result.counterexampleTrace.length).toBeLessThanOrEqual(10)
      expect(
        result.counterexampleTrace.filter((s) => s.startsWith('StartCompact'))
          .length,
      ).toBeGreaterThanOrEqual(2)
      expect(
        result.counterexampleTrace.at(-1),
      ).toMatch(/^CommitCompact.*\[BUG:overwrite_snap\]$/)

      console.info(
        `[Bug 2 Counterexample] len=${result.counterexampleTrace.length}, trace=${result.counterexampleTrace.join(' -> ')}`,
      )
    })

    it('Bug 3 (projection removes seq > projectedSeq guard) -> catches MonotonicProjection (I8) stale-overwrite counterexample', () => {
      const cfg = makeStandardBfsConfig('no_monotonic_project_guard')
      const result = runExhaustiveBfs(cfg, { verifyLiveness: false })

      expect(result.ok).toBe(false)
      expect(result.violation).not.toBeNull()
      expect(result.violation!.invariant).toBe('MonotonicProjection (I8)')
      expect(result.counterexampleTrace.length).toBeGreaterThanOrEqual(7)
      expect(result.counterexampleTrace.length).toBeLessThanOrEqual(10)
      expect(
        result.counterexampleTrace.filter((s) => s.startsWith('StartProject'))
          .length,
      ).toBeGreaterThanOrEqual(2)
      expect(
        result.counterexampleTrace.at(-1),
      ).toMatch(/^CommitProject.*\[BUG:no_monotonic_guard\]$/)

      console.info(
        `[Bug 3 Counterexample] len=${result.counterexampleTrace.length}, trace=${result.counterexampleTrace.join(' -> ')}`,
      )
    })

    it('Bug 4 (remove server permission guard) -> catches ReadOnlyCannotMutate (I9a) unauthorized-write counterexample', () => {
      const cfg = makeStandardBfsConfig('no_permission_guard')
      const result = runExhaustiveBfs(cfg, { verifyLiveness: false })

      expect(result.ok).toBe(false)
      expect(result.violation).not.toBeNull()
      expect(result.violation!.invariant).toBe('ReadOnlyCannotMutate (I9a)')
      expect(result.counterexampleTrace.length).toBe(3)
      expect(result.counterexampleTrace.at(-1)).toMatch(
        /^ClientUnauthorizedWrite\(c3\)\[BUG:no_perm_guard\]$/,
      )

      console.info(
        `[Bug 4 Counterexample] len=${result.counterexampleTrace.length}, trace=${result.counterexampleTrace.join(' -> ')}`,
      )
    })
  })

  it('Test 3: fast-check randomized long traces (3 Pods x 4 Clients x 40 steps x 200 runs) preserve all safety invariants and quiescent convergence', () => {
    const largeCfg: ModelConfig = {
      pods: ['p1', 'p2', 'p3'],
      clients: ['c1', 'c2', 'c3', 'c4'],
      // c1: offline-capable writable, c2: revocable writable, c3: writable, c4: read-only
      initPerm: ['write', 'write', 'write', 'read'],
      initPod: [0, 1, 2, 0],
      revocableClients: new Set([1]),
      offlineClients: new Set([0]),
      maxWrites: 40,
      singleOpPerActor: false,
      bug: 'none',
    }
    const layout = buildOpLayout(largeCfg)

    let totalStepsChecked = 0
    let maxHeadObserved = 0

    fc.assert(
      fc.property(
        fc.array(fc.nat({ max: 1_000_000 }), { minLength: 40, maxLength: 40 }),
        (choices) => {
          let state = createInitialState(largeCfg, layout)
          expect(checkStateInvariants(state, largeCfg, layout)).toBeNull()

          // 40 steps of random interleaved actions across 3 Pods x 4 Clients
          for (const pick of choices) {
            const transitions = nextTransitions(state, largeCfg, layout)
            if (transitions.length === 0) break
            const tr = transitions[pick % transitions.length]!

            const trViolation = checkTransitionInvariants(state, tr.next)
            expect(trViolation, `transition ${tr.label}`).toBeNull()

            const stViolation = checkStateInvariants(tr.next, largeCfg, layout)
            expect(stViolation, `after ${tr.label}`).toBeNull()

            state = tr.next
            totalStepsChecked++
          }

          if (state.headSeq > maxHeadObserved) {
            maxHeadObserved = state.headSeq
          }

          // Fairly drain all background queues / jobs / online client syncs to quiescence
          // and prove I9b (SEC + projectedSeq === headSeq)
          let drainGuard = 0
          while (drainGuard < 500) {
            const drainTransitions = nextTransitions(
              state,
              largeCfg,
              layout,
            ).filter((t) => t.isDrain)
            if (drainTransitions.length === 0) break
            const tr = drainTransitions[drainGuard % drainTransitions.length]!

            expect(checkTransitionInvariants(state, tr.next)).toBeNull()
            expect(checkStateInvariants(tr.next, largeCfg, layout)).toBeNull()

            state = tr.next
            drainGuard++
          }

          expect(drainGuard).toBeLessThan(500)
          expect(isQuiescent(state)).toBe(true)
          expect(checkConvergedQuiescent(state, largeCfg)).toBeNull()
        },
      ),
      { numRuns: 200, seed: 20260411 },
    )

    expect(totalStepsChecked).toBe(200 * 40)
    expect(maxHeadObserved).toBeGreaterThanOrEqual(5)
    console.info(
      `[YjsRoomProtocol fast-check] runs=200, steps=${totalStepsChecked}, maxHeadSeq=${maxHeadObserved}`,
    )
  })
})
