-------------------------- MODULE YjsRoomProtocol --------------------------
(***************************************************************************)
(* Formal TLA+ Specification of the Biu Server-Side Yjs Room Persistence,  *)
(* Concurrent Compaction, Monotonic Projection, Multi-Pod Broadcast,       *)
(* Permission Enforcement, Offline Reconnect, and Forward Rollback         *)
(* Protocol.                                                               *)
(*                                                                         *)
(* 1:1 isomorphic to the zero-dependency explicit-state BFS model checker  *)
(* in packages/host-storage/src/host/yjs-protocol-model-check.test.ts.     *)
(*                                                                         *)
(* Safety Invariants:                                                      *)
(*   - TypeOK                : Structural & update-log domain soundness    *)
(*   - SingleGenesis    (I6) : Cardinality(genesisSet) <= 1                *)
(*   - WatermarkBounds  (I7a): 0 <= compactedSeq <= headSeq /\             *)
(*                             0 <= projectedSeq <= headSeq                *)
(*   - NoLostCommittedUpdate (I7b):                                        *)
(*       snapshotSet \cup { u.op : u \in updateLog /\ u.seq > compactedSeq } *)
(*       = committedOps                                                    *)
(*   - MonotonicProjection (I8):                                           *)
(*       projectedSeq never regresses /\ derivedIndex = Prefix(projectedSeq) *)
(*   - ReadOnlyCannotMutate (I9a):                                         *)
(*       forbiddenOps never appear in DB, any Pod Room, or derivedIndex    *)
(*                                                                         *)
(* Liveness Theorems (I9b):                                                *)
(*   - EventualConvergence : Under weak fairness of drain/sync actions,    *)
(*       all Pod Rooms and online clients converge to DbDocState (SEC).    *)
(*   - EventualProjection  : Under weak fairness of async projection,      *)
(*       projectedSeq catches up to headSeq and derivedIndex = DbDocState. *)
(***************************************************************************)

EXTENDS Naturals, FiniteSets

CONSTANTS
    Pods,               \* Set of server instances, e.g. {"p1", "p2"}
    PrimaryPod,         \* Initial pod for offline-capable clients, e.g. "p1"
    SecondaryPod,       \* Initial pod for other clients, e.g. "p2"
    Clients,            \* Set of clients, e.g. {"c1", "c2", "c3"}
    WritableClients,    \* Subset of Clients starting with write permission
    RevocableClients,   \* Subset of WritableClients eligible for realtime revoke
    OfflineClients,     \* Subset of WritableClients eligible for offline edit/reconnect
    MaxWrites           \* Finite write budget for exhaustive model checking

ASSUME
    /\ PrimaryPod \in Pods
    /\ SecondaryPod \in Pods
    /\ WritableClients \subseteq Clients
    /\ RevocableClients \subseteq WritableClients
    /\ OfflineClients \subseteq WritableClients
    /\ MaxWrites \in Nat

(***************************************************************************)
(* CRDT Operation Universe                                                 *)
(* Yjs updates form a join-semilattice under merge (modeled as set union:  *)
(* associative, commutative, and idempotent).                              *)
(***************************************************************************)

GenOp(p)        == [kind |-> "genesis", actor |-> p]
ClientOp(c)     == [kind |-> "client",  actor |-> c]
UnauthOp(c)     == [kind |-> "unauth",  actor |-> c]
AgentOp         == [kind |-> "agent",   actor |-> "agent"]
RollbackOp      == [kind |-> "rollback", actor |-> "rollback"]

GenOps          == { GenOp(p) : p \in Pods }
ClientOps       == { ClientOp(c) : c \in WritableClients }
UnauthOps       == { UnauthOp(c) : c \in Clients }
LegalWriteOps   == ClientOps \cup { AgentOp, RollbackOp }
Ops             == GenOps \cup LegalWriteOps \cup UnauthOps

InitPerm(c)     == IF c \in WritableClients THEN "write" ELSE "read"
InitPod(c)      == IF c \in OfflineClients THEN PrimaryPod ELSE SecondaryPod

(***************************************************************************)
(* State Variables                                                         *)
(***************************************************************************)

VARIABLES
    \* --- Shared DB (editor_yjs_snapshots + editor_yjs_updates + derived index) ---
    genesisSet,         \* SUBSET GenOps: winning genesis marker(s) persisted in DB
    snapshotSet,        \* SUBSET Ops: materialized snapshot_blob
    headSeq,            \* Nat: monotonic head_seq watermark
    compactedSeq,       \* Nat: monotonic compacted_seq watermark
    projectedSeq,       \* Nat: monotonic projected_seq watermark
    updateLog,          \* SUBSET [seq: 1..MaxWrites, op: Ops]: uncompacted rows
    derivedIndex,       \* SUBSET Ops: projected editor_content / search / mention index

    \* --- Multi-Pod Rooms, Redis Broadcast Bus, and In-Flight Async Jobs ---
    podRoom,            \* [Pods -> SUBSET Ops]: in-memory Y.Doc state per Pod
    podBus,             \* [Pods -> SUBSET Ops]: unordered pending Redis bus updates
    podGenesisJob,      \* [Pods -> {"idle", "prepared"}]: 2-phase genesis migration
    podCompactJob,      \* [Pods -> {"idle"} \cup [targetSeq: 1..MaxWrites, snap: SUBSET Ops]]
    podProjJob,         \* [Pods -> {"idle"} \cup [seq: 1..MaxWrites, doc: SUBSET Ops]]

    \* --- Clients (Writable, Read-Only, Revocable, Offline/Reconnect) ---
    clientPerm,         \* [Clients -> {"write", "read", "revoked"}]
    clientPod,          \* [Clients -> Pods \cup {"offline"}]
    clientDoc,          \* [Clients -> SUBSET Ops]: local Y.Doc replica
    clientPending,      \* [Clients -> SUBSET Ops]: local un-submitted offline edits

    \* --- Verification Ghost / History Variables ---
    committedOps,       \* SUBSET Ops: exact set of all legally committed updates
    seqOp,              \* [1..MaxWrites -> Ops \cup {"none"}]: op committed at doc_seq
    forbiddenOps,       \* SUBSET Ops: read-only & post-revoke unauthorized writes
    maxProjectedSeq,    \* Nat: highest projectedSeq observed so far
    usedOps             \* SUBSET Ops: allocated op tokens (bounds finite state space)

vars == <<
    genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
    updateLog, derivedIndex,
    podRoom, podBus, podGenesisJob, podCompactJob, podProjJob,
    clientPerm, clientPod, clientDoc, clientPending,
    committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
>>

(***************************************************************************)
(* Helper Operators                                                        *)
(***************************************************************************)

AllLogOps == { e.op : e \in updateLog }

UncompactedLogOps ==
    { e.op : e \in { r \in updateLog : r.seq > compactedSeq } }

\* Exact logical document state persisted in DB (snapshot_blob U uncompacted updates)
DbDocState == snapshotSet \cup UncompactedLogOps

\* Exact cumulative set of committed ops at watermark s (0..headSeq)
CommittedPrefix(s) ==
    genesisSet \cup ({ seqOp[k] : k \in 1..s } \ {"none"})

UnionPodRooms == UNION { podRoom[p] : p \in Pods }

TotalPendingAuthorizedOps ==
    Cardinality(UNION { clientPending[c] : c \in Clients })

AllocatedWriteSlots == headSeq + TotalPendingAuthorizedOps

\* Sync locally connected clients on `pod` that have no pending offline divergence
\* (models synchronous in-process Room.broadcast(update) to active WS sockets;
\* cross-Pod propagation remains asynchronous & out-of-order via podBus, and
\* reconnected offline clients converge asynchronously via PodBroadcastToClients/Flush)
FanoutToConnectedClients(pod, op) ==
    [c \in Clients |->
       IF clientPod[c] = pod /\ clientPending[c] = {}
       THEN clientDoc[c] \cup { op }
       ELSE clientDoc[c]]

\* All prepared genesis jobs have resolved before normal post-genesis mutations
GenesisSettled ==
    /\ genesisSet # {}
    /\ \A q \in Pods : podGenesisJob[q] = "idle"

\* Helper for atomic append to DB + local Pod Room + local WS fanout + Redis cross-pod bus
AppendCommitToDB(pod, op) ==
    LET nextSeq == headSeq + 1
    IN  /\ headSeq' = nextSeq
        /\ updateLog' = updateLog \cup { [seq |-> nextSeq, op |-> op] }
        /\ seqOp' = [seqOp EXCEPT ![nextSeq] = op]
        /\ committedOps' = committedOps \cup { op }
        /\ podRoom' = [podRoom EXCEPT ![pod] = @ \cup { op }]
        /\ podBus' = [q \in Pods |->
                        IF q = pod THEN podBus[q]
                        ELSE podBus[q] \cup { op }]

(***************************************************************************)
(* Initial State                                                           *)
(***************************************************************************)

Init ==
    /\ genesisSet      = {}
    /\ snapshotSet     = {}
    /\ headSeq         = 0
    /\ compactedSeq    = 0
    /\ projectedSeq    = 0
    /\ updateLog       = {}
    /\ derivedIndex    = {}
    /\ podRoom         = [p \in Pods |-> {}]
    /\ podBus          = [p \in Pods |-> {}]
    /\ podGenesisJob   = [p \in Pods |-> "idle"]
    /\ podCompactJob   = [p \in Pods |-> "idle"]
    /\ podProjJob      = [p \in Pods |-> "idle"]
    /\ clientPerm      = [c \in Clients |-> InitPerm(c)]
    /\ clientPod       = [c \in Clients |-> InitPod(c)]
    /\ clientDoc       = [c \in Clients |-> {}]
    /\ clientPending   = [c \in Clients |-> {}]
    /\ committedOps    = {}
    /\ seqOp           = [k \in 1..MaxWrites |-> "none"]
    /\ forbiddenOps    = { UnauthOp(c) : c \in (Clients \ WritableClients) }
    /\ maxProjectedSeq = 0
    /\ usedOps         = {}

(***************************************************************************)
(* Action 1: GenesisMigrate(pod)                                           *)
(* Two-phase concurrent migration from legacy editor_content into          *)
(* editor_yjs_snapshots guarded by PK INSERT OR IGNORE.                    *)
(***************************************************************************)

PrepareGenesis(pod) ==
    /\ genesisSet = {}
    /\ podGenesisJob[pod] = "idle"
    /\ podGenesisJob' = [podGenesisJob EXCEPT ![pod] = "prepared"]
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus, podCompactJob, podProjJob,
        clientPerm, clientPod, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

CommitGenesis(pod) ==
    /\ podGenesisJob[pod] = "prepared"
    /\ podGenesisJob' = [podGenesisJob EXCEPT ![pod] = "idle"]
    /\ IF genesisSet = {}
       THEN \* PK INSERT OR IGNORE wins!
            LET g == GenOp(pod)
            IN  /\ genesisSet'   = { g }
                /\ snapshotSet'  = { g }
                /\ derivedIndex' = { g }
                /\ committedOps' = { g }
                /\ podRoom'      = [podRoom EXCEPT ![pod] = @ \cup { g }]
                /\ podBus'       = [q \in Pods |->
                                      IF q = pod THEN podBus[q]
                                      ELSE podBus[q] \cup { g }]
                /\ clientDoc'    = FanoutToConnectedClients(pod, g)
       ELSE \* PK INSERT OR IGNORE loses; discard duplicate genesis, adopt DB state
            /\ podRoom'   = [podRoom EXCEPT ![pod] = @ \cup DbDocState]
            /\ clientDoc' = [c \in Clients |->
                               IF clientPod[c] = pod /\ clientPending[c] = {}
                               THEN clientDoc[c] \cup podRoom[pod] \cup DbDocState
                               ELSE clientDoc[c]]
            /\ UNCHANGED << genesisSet, snapshotSet, derivedIndex, committedOps, podBus >>
    /\ UNCHANGED <<
        headSeq, compactedSeq, projectedSeq, updateLog,
        podCompactJob, podProjJob,
        clientPerm, clientPod, clientPending,
        seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

(***************************************************************************)
(* Action 2: Client Lifecycle, Offline Edit, Sync Write & Permission Guard *)
(***************************************************************************)

ClientDisconnect(c) ==
    /\ c \in OfflineClients
    /\ GenesisSettled
    /\ clientPod[c] # "offline"
    /\ clientPerm[c] = "write"
    /\ ClientOp(c) \notin usedOps
    /\ clientPod' = [clientPod EXCEPT ![c] = "offline"]
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus,
        podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

ClientEditOffline(c) ==
    /\ c \in OfflineClients
    /\ GenesisSettled
    /\ clientPod[c] = "offline"
    /\ clientPerm[c] = "write"
    /\ ClientOp(c) \notin usedOps
    /\ AllocatedWriteSlots < MaxWrites
    /\ clientDoc'     = [clientDoc EXCEPT ![c] = @ \cup { ClientOp(c) }]
    /\ clientPending' = [clientPending EXCEPT ![c] = @ \cup { ClientOp(c) }]
    /\ usedOps'       = usedOps \cup { ClientOp(c) }
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus,
        podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientPod,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq
       >>

ClientReconnect(pod, c) ==
    /\ c \in OfflineClients
    /\ clientPod[c] = "offline"
    /\ clientPerm[c] = "write"
    /\ clientPending[c] # {}
    /\ pod = SecondaryPod
    /\ clientPod' = [clientPod EXCEPT ![c] = pod]
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus,
        podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

\* Connected writable client flushes an offline edit or commits a fresh online edit
ClientSyncWrite(pod, c) ==
    /\ GenesisSettled
    /\ clientPod[c] = pod
    /\ clientPerm[c] = "write"
    /\ \/ \* Subcase 2a: Flush pending offline edit (slot already reserved)
          /\ ClientOp(c) \in clientPending[c]
          /\ AppendCommitToDB(pod, ClientOp(c))
          /\ clientPending' = [clientPending EXCEPT ![c] = @ \ { ClientOp(c) }]
          /\ clientDoc'     = [k \in Clients |->
                                 IF clientPod[k] = pod /\ (k = c \/ clientPending[k] = {})
                                 THEN clientDoc[k] \cup { ClientOp(c) }
                                 ELSE clientDoc[k]]
          /\ UNCHANGED << usedOps >>
       \/ \* Subcase 2b: Author & commit a fresh online edit
          /\ clientPending[c] = {}
          /\ ClientOp(c) \notin usedOps
          /\ AllocatedWriteSlots < MaxWrites
          /\ AppendCommitToDB(pod, ClientOp(c))
          /\ clientDoc' = FanoutToConnectedClients(pod, ClientOp(c))
          /\ usedOps'   = usedOps \cup { ClientOp(c) }
          /\ UNCHANGED << clientPending >>
    /\ UNCHANGED <<
        genesisSet, snapshotSet, compactedSeq, projectedSeq, derivedIndex,
        podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientPod, forbiddenOps, maxProjectedSeq
       >>

\* Read-only or revoked client attempts to send a write frame -> server REJECTS
ClientUnauthorizedWrite(pod, c) ==
    /\ genesisSet # {}
    /\ clientPerm[c] \in { "read", "revoked" }
    /\ UnauthOp(c) \in forbiddenOps
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus,
        podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientPod, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

\* Pod Room broadcasts missing CRDT updates to all connected clients on that Pod
PodBroadcastToClients(pod) ==
    /\ \E c \in Clients :
           clientPod[c] = pod /\ ~(podRoom[pod] \subseteq clientDoc[c])
    /\ clientDoc' = [c \in Clients |->
                       IF clientPod[c] = pod
                       THEN clientDoc[c] \cup podRoom[pod]
                       ELSE clientDoc[c]]
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus,
        podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientPod, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

(***************************************************************************)
(* Action 3: AgentBlockWrite(pod)                                          *)
(* Server-side Agent writes through a Pod Room into the append-only log.   *)
(***************************************************************************)

AgentBlockWrite(pod) ==
    /\ pod = PrimaryPod
    /\ GenesisSettled
    /\ AgentOp \notin usedOps
    /\ AllocatedWriteSlots < MaxWrites
    /\ AppendCommitToDB(pod, AgentOp)
    /\ clientDoc' = FanoutToConnectedClients(pod, AgentOp)
    /\ usedOps' = usedOps \cup { AgentOp }
    /\ UNCHANGED <<
        genesisSet, snapshotSet, compactedSeq, projectedSeq, derivedIndex,
        podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientPod, clientPending,
        forbiddenOps, maxProjectedSeq
       >>

(***************************************************************************)
(* Action 4: RevokePermission(c)                                           *)
(* Realtime revocation of write permission + immediate kick from Room.     *)
(***************************************************************************)

RevokePermission(c) ==
    /\ c \in RevocableClients
    /\ GenesisSettled
    /\ clientPerm[c] = "write"
    /\ clientPerm'    = [clientPerm EXCEPT ![c] = "revoked"]
    /\ clientPod'     = [clientPod EXCEPT ![c] = "offline"]
    /\ forbiddenOps'  = forbiddenOps \cup { UnauthOp(c) } \cup clientPending[c]
    /\ clientPending' = [clientPending EXCEPT ![c] = {}]
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus,
        podGenesisJob, podCompactJob, podProjJob,
        clientDoc, committedOps, seqOp, maxProjectedSeq, usedOps
       >>

(***************************************************************************)
(* Action 5: PodBusDeliver(pod, op) & PodBusDuplicateDeliver(pod, op)      *)
(* Redis cross-instance broadcast delivery: arbitrary out-of-order and     *)
(* duplicate delivery, converging via CRDT semilattice idempotence.        *)
(***************************************************************************)

PodBusDeliver(pod, op) ==
    /\ op \in podBus[pod]
    /\ podRoom'   = [podRoom EXCEPT ![pod] = @ \cup { op }]
    /\ podBus'    = [podBus EXCEPT ![pod] = @ \ { op }]
    /\ clientDoc' = FanoutToConnectedClients(pod, op)
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientPod, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

PodBusDuplicateDeliver(pod, op) ==
    /\ op \in committedOps
    /\ op \in podRoom[pod]
    /\ podRoom' = [podRoom EXCEPT ![pod] = @ \cup { op }]
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podBus, podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientPod, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

(***************************************************************************)
(* Action 6: ConcurrentCompact(pod)                                        *)
(* Two-phase concurrent compaction across multiple Pods.                   *)
(* Inside the DB transaction, CommitCompact merges against the LATEST      *)
(* snapshotSet (Y.mergeUpdates), advances compactedSeq monotonically, and  *)
(* deletes strictly doc_seq <= newCompactedSeq.                            *)
(***************************************************************************)

StartCompact(pod) ==
    /\ GenesisSettled
    /\ podCompactJob[pod] = "idle"
    /\ headSeq > compactedSeq
    /\ (IF headSeq % 2 = 1 THEN pod = PrimaryPod ELSE pod = SecondaryPod)
    /\ \A q \in Pods :
           podCompactJob[q] # "idle" => podCompactJob[q].targetSeq # headSeq
    /\ podCompactJob' = [podCompactJob EXCEPT ![pod] =
                           [targetSeq |-> headSeq, snap |-> DbDocState]]
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus, podGenesisJob, podProjJob,
        clientPerm, clientPod, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

CommitCompact(pod) ==
    /\ podCompactJob[pod] # "idle"
    /\ LET job == podCompactJob[pod]
           newCompacted == IF job.targetSeq > compactedSeq
                           THEN job.targetSeq
                           ELSE compactedSeq
       IN  /\ snapshotSet'   = snapshotSet \cup job.snap
           /\ compactedSeq'  = newCompacted
           /\ updateLog'     = { e \in updateLog : e.seq > newCompacted }
           /\ podCompactJob' = [podCompactJob EXCEPT ![pod] = "idle"]
    /\ UNCHANGED <<
        genesisSet, headSeq, projectedSeq, derivedIndex,
        podRoom, podBus, podGenesisJob, podProjJob,
        clientPerm, clientPod, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

(***************************************************************************)
(* Action 7: AsyncProject(pod)                                             *)
(* Two-phase concurrent projection across multiple Pods.                   *)
(* CommitProject advances projectedSeq and derivedIndex ONLY when          *)
(* job.seq > projectedSeq (preventing stale slow-Pod overwrites).          *)
(***************************************************************************)

StartProject(pod) ==
    /\ GenesisSettled
    /\ podProjJob[pod] = "idle"
    /\ headSeq > projectedSeq
    /\ (IF headSeq % 2 = 1 THEN pod = PrimaryPod ELSE pod = SecondaryPod)
    /\ \A q \in Pods :
           podProjJob[q] # "idle" => podProjJob[q].seq # headSeq
    /\ podProjJob' = [podProjJob EXCEPT ![pod] =
                        [seq |-> headSeq, doc |-> DbDocState]]
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, projectedSeq,
        updateLog, derivedIndex, podRoom, podBus, podGenesisJob, podCompactJob,
        clientPerm, clientPod, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, maxProjectedSeq, usedOps
       >>

CommitProject(pod) ==
    /\ podProjJob[pod] # "idle"
    /\ LET job == podProjJob[pod]
       IN  /\ podProjJob' = [podProjJob EXCEPT ![pod] = "idle"]
           /\ IF job.seq > projectedSeq /\ job.seq <= headSeq
              THEN /\ projectedSeq'    = job.seq
                   /\ derivedIndex'    = job.doc
                   /\ maxProjectedSeq' = IF job.seq > maxProjectedSeq
                                         THEN job.seq
                                         ELSE maxProjectedSeq
              ELSE UNCHANGED << projectedSeq, derivedIndex, maxProjectedSeq >>
    /\ UNCHANGED <<
        genesisSet, snapshotSet, headSeq, compactedSeq, updateLog,
        podRoom, podBus, podGenesisJob, podCompactJob,
        clientPerm, clientPod, clientDoc, clientPending,
        committedOps, seqOp, forbiddenOps, usedOps
       >>

(***************************************************************************)
(* Action 8: ForwardRollback(pod)                                          *)
(* Historical version rollback appended as a NEW forward CRDT delta        *)
(* (headSeq + 1). Never truncates updateLog or overwrites snapshotSet,     *)
(* preventing offline clients from resurrecting rolled-back content.       *)
(***************************************************************************)

ForwardRollback(pod) ==
    /\ pod = SecondaryPod
    /\ GenesisSettled
    /\ headSeq >= 1
    /\ RollbackOp \notin usedOps
    /\ AllocatedWriteSlots < MaxWrites
    /\ AppendCommitToDB(pod, RollbackOp)
    /\ clientDoc' = FanoutToConnectedClients(pod, RollbackOp)
    /\ usedOps' = usedOps \cup { RollbackOp }
    /\ UNCHANGED <<
        genesisSet, snapshotSet, compactedSeq, projectedSeq, derivedIndex,
        podGenesisJob, podCompactJob, podProjJob,
        clientPerm, clientPod, clientPending,
        forbiddenOps, maxProjectedSeq
       >>

(***************************************************************************)
(* Next-State Relation & Fairness                                          *)
(***************************************************************************)

Next ==
    \/ \E p \in Pods : PrepareGenesis(p)
    \/ \E p \in Pods : CommitGenesis(p)
    \/ \E c \in Clients : ClientDisconnect(c)
    \/ \E c \in Clients : ClientEditOffline(c)
    \/ \E p \in Pods, c \in Clients : ClientReconnect(p, c)
    \/ \E p \in Pods, c \in Clients : ClientSyncWrite(p, c)
    \/ \E p \in Pods, c \in Clients : ClientUnauthorizedWrite(p, c)
    \/ \E p \in Pods : PodBroadcastToClients(p)
    \/ \E p \in Pods : AgentBlockWrite(p)
    \/ \E c \in Clients : RevokePermission(c)
    \/ \E p \in Pods, op \in Ops : PodBusDeliver(p, op)
    \/ \E p \in Pods, op \in Ops : PodBusDuplicateDeliver(p, op)
    \/ \E p \in Pods : StartCompact(p)
    \/ \E p \in Pods : CommitCompact(p)
    \/ \E p \in Pods : StartProject(p)
    \/ \E p \in Pods : CommitProject(p)
    \/ \E p \in Pods : ForwardRollback(p)

\* Fairness on background drain / delivery / sync / projection actions
\* (SF_vars for client broadcast/flush ensures convergence even under repeated disconnect/reconnect flapping)
Fairness ==
    /\ \A p \in Pods : WF_vars(CommitGenesis(p))
    /\ \A p \in Pods, op \in Ops : WF_vars(PodBusDeliver(p, op))
    /\ \A p \in Pods : SF_vars(PodBroadcastToClients(p))
    /\ \A p \in Pods, c \in Clients :
           SF_vars(ClientOp(c) \in clientPending[c] /\ ClientSyncWrite(p, c))
    /\ \A p \in Pods : WF_vars(CommitCompact(p))
    /\ \A p \in Pods : WF_vars(StartProject(p))
    /\ \A p \in Pods : WF_vars(CommitProject(p))

Spec == Init /\ [][Next]_vars /\ Fairness

(***************************************************************************)
(* 6 Core Safety Invariants                                                *)
(***************************************************************************)

\* Invariant 1: Structural & Log Domain Soundness
TypeOK ==
    /\ genesisSet \subseteq GenOps
    /\ snapshotSet \subseteq Ops
    /\ headSeq \in 0..MaxWrites
    /\ compactedSeq \in 0..MaxWrites
    /\ projectedSeq \in 0..MaxWrites
    /\ maxProjectedSeq \in 0..MaxWrites
    /\ derivedIndex \subseteq Ops
    /\ committedOps \subseteq Ops
    /\ forbiddenOps \subseteq Ops
    /\ \A e \in updateLog :
           /\ e.seq \in 1..MaxWrites
           /\ e.seq > compactedSeq
           /\ e.seq <= headSeq
           /\ seqOp[e.seq] = e.op
    /\ \A p \in Pods :
           /\ podRoom[p] \subseteq Ops
           /\ podBus[p] \subseteq Ops
           /\ podGenesisJob[p] \in { "idle", "prepared" }
    /\ \A c \in Clients :
           /\ clientPerm[c] \in { "write", "read", "revoked" }
           /\ clientPod[c] \in Pods \cup { "offline" }
           /\ clientDoc[c] \subseteq Ops
           /\ clientPending[c] \subseteq Ops

\* Invariant 2 (I6): SingleGenesis — at most one genesis ever persists
SingleGenesis ==
    /\ Cardinality(genesisSet) <= 1
    /\ genesisSet \subseteq snapshotSet

\* Invariant 3 (I7a): WatermarkBounds — 0 <= compactedSeq <= headSeq /\ 0 <= projectedSeq <= headSeq
WatermarkBounds ==
    /\ 0 <= compactedSeq
    /\ compactedSeq <= headSeq
    /\ 0 <= projectedSeq
    /\ projectedSeq <= headSeq

\* Invariant 4 (I7b): NoLostCommittedUpdate — zero lost writes across arbitrary compaction
NoLostCommittedUpdate ==
    /\ DbDocState = committedOps
    /\ committedOps = CommittedPrefix(headSeq)

\* Invariant 5 (I8): MonotonicProjection — projectedSeq never regresses & matches exact prefix
MonotonicProjection ==
    /\ projectedSeq = maxProjectedSeq
    /\ derivedIndex = CommittedPrefix(projectedSeq)

\* Invariant 6 (I9a): ReadOnlyCannotMutate — unauthorized ops never enter DB, Rooms, or index
ReadOnlyCannotMutate ==
    /\ forbiddenOps \cap snapshotSet = {}
    /\ forbiddenOps \cap AllLogOps = {}
    /\ forbiddenOps \cap UnionPodRooms = {}
    /\ forbiddenOps \cap derivedIndex = {}
    /\ forbiddenOps \cap committedOps = {}

\* Temporal action property reinforcing I8 on every step
MonotonicProjectionAction ==
    [][projectedSeq' >= projectedSeq]_vars

(***************************************************************************)
(* 2 Core Liveness Theorems (I9b: Quiescence & Strong Eventual Consistency)*)
(***************************************************************************)

\* Quiescence predicate: all network queues, in-flight jobs, and connected client syncs drained
IsQuiescent ==
    /\ \A p \in Pods :
           /\ podBus[p] = {}
           /\ podGenesisJob[p] = "idle"
           /\ podCompactJob[p] = "idle"
           /\ podProjJob[p] = "idle"
    /\ \A c \in Clients :
           clientPod[c] # "offline" =>
             /\ clientPending[c] = {}
             /\ podRoom[clientPod[c]] \subseteq clientDoc[c]

\* Quiescent Safety Corollary (checked whenever network/queues settle)
QuiescentSEC ==
    (IsQuiescent /\ projectedSeq = headSeq) =>
        /\ \A p \in Pods : podRoom[p] = DbDocState
        /\ \A c \in Clients : clientPod[c] # "offline" => clientDoc[c] = DbDocState
        /\ derivedIndex = DbDocState

\* Liveness Theorem 1 (I9b-1): Eventual Strong Eventual Consistency across Pods & online Clients
EventualConvergence ==
    <>(\A p \in Pods : podRoom[p] = DbDocState
       /\ \A c \in Clients : (clientPod[c] # "offline" => clientDoc[c] = DbDocState))

\* Liveness Theorem 2 (I9b-2): Eventual Projection Catch-up to headSeq
EventualProjection ==
    <>(projectedSeq = headSeq /\ derivedIndex = DbDocState)

=============================================================================
