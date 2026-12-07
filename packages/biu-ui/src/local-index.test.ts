import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  LOCAL_INDEX_BROADCAST_CHANNEL,
  LOCAL_INDEX_DB_NAME,
  MAX_ENTRIES_PER_WORKSPACE,
  MAX_SUBTITLE_CHARS,
  MAX_TAGS,
  MAX_TITLE_CHARS,
  clearWorkspaceLocalIndex,
  flushLocalIndexPersistence,
  getLocalIndexStats,
  hydrateWorkspaceLocalIndex,
  removeLocalIndexEntries,
  resetLocalIndexForTest,
  searchLocalIndex,
  subscribeLocalIndex,
  upsertLocalIndexEntries,
  type LocalIndexEntryInput,
  type LocalIndexKind,
} from './local-index.ts'

afterEach(() => {
  resetLocalIndexForTest()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('local-index core search & ranking', () => {
  test('supports ASCII exact, prefix, word-boundary, substring, multi-term, and CJK 1/2/3+ char search', () => {
    const ws = 'ws-search'
    upsertLocalIndexEntries(ws, [
      { id: 'p-1', kind: 'page', collection: '/pages', title: 'Roadmap', updatedAt: 100 },
      { id: 'p-2', kind: 'page', collection: '/pages', title: 'Roadmap 2026 Planning', updatedAt: 200 },
      { id: 'p-3', kind: 'page', collection: '/pages', title: 'Q4 Launch Roadmap', updatedAt: 300 },
      { id: 'p-4', kind: 'page', collection: '/pages', title: 'Microadmap Notes', updatedAt: 400 },
      {
        id: 'p-5',
        kind: 'page',
        collection: '/pages',
        title: '产品路线图规划文档',
        subtitle: '2026 Q4 关键里程碑',
        tags: ['核心', 'roadmap-cn'],
        updatedAt: 500,
      },
      {
        id: 'c-1',
        kind: 'channel',
        collection: '/channels',
        title: '工程周报讨论群',
        tags: ['engineering', '周报'],
        updatedAt: 600,
      },
      {
        id: 'a-1',
        kind: 'agent',
        collection: '/agents',
        title: 'Q4 路线图同步助手',
        updatedAt: 700,
      },
    ])

    // Ranking: exact ("Roadmap") > prefix ("Roadmap 2026 Planning") > word-boundary ("Q4 Launch Roadmap") > substring ("Microadmap Notes") > tag match ("产品路线图规划文档")
    const asciiRanked = searchLocalIndex(ws, 'roadmap')
    expect(asciiRanked.map((e) => e.id)).toEqual(['p-1', 'p-2', 'p-3', 'p-4', 'p-5'])

    // Multi-term ASCII query: title match ("Q4 Launch Roadmap") outranks cross-field subtitle+tag match (p-5)
    const multiTerm = searchLocalIndex(ws, 'q4 roadmap')
    expect(multiTerm.map((e) => e.id)).toEqual(['p-3', 'p-5'])

    // CJK 1-char, 2-char, 3-char, and 4-char queries
    expect(searchLocalIndex(ws, '周').map((e) => e.id)).toContain('c-1')
    expect(searchLocalIndex(ws, '路线').map((e) => e.id)).toEqual(['a-1', 'p-5'])
    expect(searchLocalIndex(ws, '路线图').map((e) => e.id)).toEqual(['a-1', 'p-5'])
    expect(searchLocalIndex(ws, '路线图规划').map((e) => e.id)).toEqual(['p-5'])

    // Mixed ASCII + CJK query: title match (a-1) outranks title+subtitle cross-field match (p-5)
    expect(searchLocalIndex(ws, 'q4 路线图').map((e) => e.id)).toEqual(['a-1', 'p-5'])

    // Kind & collection filtering
    expect(searchLocalIndex(ws, '路线图', { kind: 'page' }).map((e) => e.id)).toEqual(['p-5'])
    expect(searchLocalIndex(ws, '路线图', { kind: 'agent' }).map((e) => e.id)).toEqual(['a-1'])
    expect(searchLocalIndex(ws, '', { kind: 'channel' }).map((e) => e.id)).toEqual(['c-1'])

    // Subtitle & tag matches
    expect(searchLocalIndex(ws, '里程碑').map((e) => e.id)).toEqual(['p-5'])
    expect(searchLocalIndex(ws, 'engineering').map((e) => e.id)).toEqual(['c-1'])
  })

  test('breaks equal-rank ties by updatedAt descending', () => {
    const ws = 'ws-tie'
    upsertLocalIndexEntries(ws, [
      { id: 'older', kind: 'page', collection: '/pages', title: 'Alpha Spec', updatedAt: 100 },
      { id: 'newer', kind: 'page', collection: '/pages', title: 'Alpha Plan', updatedAt: 900 },
      { id: 'middle', kind: 'page', collection: '/pages', title: 'Alpha Docs', updatedAt: 500 },
    ])
    const results = searchLocalIndex(ws, 'alpha')
    expect(results.map((e) => e.id)).toEqual(['newer', 'middle', 'older'])
  })

  test('updates re-index cleanly without stale terms and removals purge postings', () => {
    const ws = 'ws-mutate'
    upsertLocalIndexEntries(ws, [
      { id: 'p-1', kind: 'page', collection: '/pages', title: 'Legacy Phoenix Guide', updatedAt: 100 },
      { id: 'p-2', kind: 'page', collection: '/pages', title: 'Keep Me', updatedAt: 200 },
    ])
    expect(searchLocalIndex(ws, 'phoenix').map((e) => e.id)).toEqual(['p-1'])

    // Rename p-1 -> old term "phoenix" must no longer match
    upsertLocalIndexEntries(ws, [
      { id: 'p-1', kind: 'page', collection: '/pages', title: 'Modern Nebula Handbook', updatedAt: 300 },
    ])
    expect(searchLocalIndex(ws, 'phoenix')).toEqual([])
    expect(searchLocalIndex(ws, 'nebula').map((e) => e.id)).toEqual(['p-1'])

    // Remove p-1 by { id, collection } and p-2 by bare id
    expect(removeLocalIndexEntries(ws, [{ id: 'p-1', collection: '/pages' }])).toBe(1)
    expect(searchLocalIndex(ws, 'nebula')).toEqual([])
    expect(removeLocalIndexEntries(ws, ['p-2'])).toBe(1)
    expect(getLocalIndexStats(ws).entryCount).toBe(0)
  })

  test('enforces strict metadata-only field truncation and strips unknown heavy fields', () => {
    const ws = 'ws-sanitize'
    const hugeBody = 'X'.repeat(50_000)
    const rawWithBody = {
      id: 'doc-1',
      kind: 'page' as const,
      collection: '/pages',
      title: 'A'.repeat(500),
      subtitle: 'B'.repeat(400),
      tags: Array.from({ length: 30 }, (_, i) => `tag-${i}`),
      updatedAt: 1000,
      body: hugeBody,
      messages: [hugeBody],
    } as LocalIndexEntryInput

    upsertLocalIndexEntries(ws, [rawWithBody])
    const [stored] = searchLocalIndex(ws, 'aaa')
    expect(stored).toBeDefined()
    expect(stored!.title.length).toBe(MAX_TITLE_CHARS)
    expect(stored!.subtitle?.length).toBe(MAX_SUBTITLE_CHARS)
    expect(stored!.tags?.length).toBe(MAX_TAGS)
    expect('body' in stored!).toBe(false)
    expect('messages' in stored!).toBe(false)
  })

  test('isolates workspaces completely', () => {
    upsertLocalIndexEntries('ws-a', [
      { id: 'shared-id', kind: 'page', collection: '/pages', title: 'Alpha Workspace Secret', updatedAt: 100 },
    ])
    upsertLocalIndexEntries('ws-b', [
      { id: 'shared-id', kind: 'page', collection: '/pages', title: 'Beta Workspace Doc', updatedAt: 200 },
    ])

    expect(searchLocalIndex('ws-a', 'secret').map((e) => e.title)).toEqual(['Alpha Workspace Secret'])
    expect(searchLocalIndex('ws-b', 'secret')).toEqual([])
    expect(searchLocalIndex('ws-b', 'beta').map((e) => e.title)).toEqual(['Beta Workspace Doc'])

    clearWorkspaceLocalIndex('ws-a')
    expect(getLocalIndexStats('ws-a').entryCount).toBe(0)
    expect(getLocalIndexStats('ws-b').entryCount).toBe(1)
  })

  test('enforces MAX_ENTRIES_PER_WORKSPACE LRU eviction cap by updatedAt', () => {
    const ws = 'ws-cap'
    const total = MAX_ENTRIES_PER_WORKSPACE + 250
    const batch: LocalIndexEntryInput[] = new Array(total)
    for (let i = 0; i < total; i++) {
      batch[i] = {
        id: `rec-${i}`,
        kind: 'record',
        collection: '/records',
        title: `Item ${i}`,
        updatedAt: i + 1,
      }
    }
    upsertLocalIndexEntries(ws, batch, { broadcast: false, persist: false })

    const stats = getLocalIndexStats(ws)
    expect(stats.entryCount).toBe(MAX_ENTRIES_PER_WORKSPACE)
    // Oldest entries (updatedAt 1..250 -> rec-0..rec-249) must be evicted (note: rec-2490..2499 are newer)
    expect(searchLocalIndex(ws, 'rec-0').some((e) => e.id === 'rec-0')).toBe(false)
    expect(searchLocalIndex(ws, 'rec-249').some((e) => e.id === 'rec-249')).toBe(false)
    // Entry 250 (updatedAt 251) and newest entry must remain searchable
    expect(searchLocalIndex(ws, 'rec-250').map((e) => e.id)).toContain('rec-250')
    expect(searchLocalIndex(ws, `rec-${total - 1}`).map((e) => e.id)).toContain(`rec-${total - 1}`)
  })
})

describe('local-index cross-tab sync & IndexedDB persistence', () => {
  test('syncs upsert, remove, and clear deltas across tabs via BroadcastChannel', () => {
    const peers = new Set<MockBroadcastChannel>()

    class MockBroadcastChannel {
      readonly name: string
      onmessage: ((event: MessageEvent) => void) | null = null
      closed = false

      constructor(name: string) {
        this.name = name
        peers.add(this)
      }

      postMessage(data: unknown): void {
        if (this.closed) return
        for (const peer of peers) {
          if (peer === this || peer.closed || peer.name !== this.name) continue
          peer.onmessage?.({ data } as MessageEvent)
        }
      }

      close(): void {
        this.closed = true
        peers.delete(this)
      }
    }

    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)

    const notified: string[] = []
    const unsub = subscribeLocalIndex((wsId) => notified.push(wsId))

    // Initialize local tab channel via an upsert
    const remotePeer = new MockBroadcastChannel(LOCAL_INDEX_BROADCAST_CHANNEL)
    const receivedByRemote: unknown[] = []
    remotePeer.onmessage = (ev) => receivedByRemote.push(ev.data)

    upsertLocalIndexEntries('ws-sync', [
      { id: 'local-1', kind: 'page', collection: '/pages', title: 'Local Originated Page', updatedAt: 100 },
    ])
    expect(receivedByRemote.length).toBe(1)
    expect((receivedByRemote[0] as { type: string }).type).toBe('upsert')

    // Simulate another tab broadcasting an upsert delta
    remotePeer.postMessage({
      type: 'upsert',
      sourceId: 'other-tab-42',
      workspaceId: 'ws-sync',
      seq: 5,
      entries: [
        {
          id: 'remote-tab-1',
          kind: 'page',
          collection: '/pages',
          title: 'Synced From Tab B',
          updatedAt: 500,
          workspaceId: 'ws-sync',
        },
      ],
    })
    expect(searchLocalIndex('ws-sync', 'Synced From Tab B').map((e) => e.id)).toEqual(['remote-tab-1'])
    expect(getLocalIndexStats('ws-sync').seq).toBe(5)

    // Simulate remote remove delta
    remotePeer.postMessage({
      type: 'remove',
      sourceId: 'other-tab-42',
      workspaceId: 'ws-sync',
      seq: 6,
      keys: [{ id: 'remote-tab-1', collection: '/pages' }],
    })
    expect(searchLocalIndex('ws-sync', 'Synced From Tab B')).toEqual([])

    // Simulate remote clear delta
    remotePeer.postMessage({
      type: 'clear',
      sourceId: 'other-tab-42',
      workspaceId: 'ws-sync',
      seq: 7,
    })
    expect(getLocalIndexStats('ws-sync').entryCount).toBe(0)
    expect(notified.filter((id) => id === 'ws-sync').length).toBeGreaterThanOrEqual(3)

    unsub()
    remotePeer.close()
  })

  test('degrades gracefully to memory-only when indexedDB is unavailable or throws', async () => {
    vi.stubGlobal('indexedDB', undefined)

    upsertLocalIndexEntries('ws-no-idb', [
      { id: 'p-1', kind: 'page', collection: '/pages', title: 'Offline Safe Note', updatedAt: 123 },
    ])
    const hydrated = await hydrateWorkspaceLocalIndex('ws-no-idb')
    expect(hydrated).toBe(false)
    expect(searchLocalIndex('ws-no-idb', 'offline').map((e) => e.id)).toEqual(['p-1'])

    // Also test throwing indexedDB (e.g. private browsing SecurityError)
    resetLocalIndexForTest()
    vi.stubGlobal('indexedDB', {
      open() {
        throw new Error('SecurityError: IDB disabled in private mode')
      },
    })
    upsertLocalIndexEntries('ws-private', [
      { id: 'p-2', kind: 'page', collection: '/pages', title: 'Private Mode Page', updatedAt: 456 },
    ])
    await expect(flushLocalIndexPersistence('ws-private')).resolves.toBeUndefined()
    expect(await hydrateWorkspaceLocalIndex('ws-private')).toBe(false)
    expect(searchLocalIndex('ws-private', 'private').map((e) => e.id)).toEqual(['p-2'])
  })

  test('persists chunked snapshots to IndexedDB and hydrates cleanly on reload', async () => {
    // Minimal in-memory IndexedDB fake implementing the subset used by local-index
    const stores = new Map<string, Map<string, unknown>>()

    const makeReq = <T,>(getVal: () => T): IDBRequest<T> => {
      const req = { result: undefined as unknown as T, onsuccess: null, onerror: null } as unknown as IDBRequest<T>
      queueMicrotask(() => {
        try {
          ;(req as unknown as { result: T }).result = getVal()
          req.onsuccess?.({} as Event)
        } catch {
          req.onerror?.({} as Event)
        }
      })
      return req
    }

    const fakeDb = {
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
      },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) stores.set(name, new Map())
        return {} as IDBObjectStore
      },
      transaction: (names: string | string[]) => {
        const list = Array.isArray(names) ? names : [names]
        const tx = {
          oncomplete: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onabort: null as ((ev: Event) => void) | null,
          objectStore: (name: string) => {
            if (!list.includes(name)) throw new Error(`Store ${name} not in tx`)
            let map = stores.get(name)
            if (!map) {
              map = new Map()
              stores.set(name, map)
            }
            return {
              get: (key: string) => makeReq(() => map!.get(key)),
              put: (val: Record<string, unknown>) => {
                const key = String(val.workspaceId && name === 'meta' ? val.workspaceId : val.key)
                map!.set(key, structuredClone(val))
                return makeReq(() => key)
              },
              delete: (key: string) => {
                map!.delete(key)
                return makeReq(() => undefined)
              },
            }
          },
        }
        queueMicrotask(() => {
          tx.oncomplete?.({} as Event)
        })
        return tx as unknown as IDBTransaction
      },
      close: () => {},
    } as unknown as IDBDatabase

    let openedDbName = ''
    vi.stubGlobal('indexedDB', {
      open: (name: string) => {
        openedDbName = name
        const req = {
          result: fakeDb,
          onupgradeneeded: null as ((ev: Event) => void) | null,
          onsuccess: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onblocked: null as ((ev: Event) => void) | null,
        }
        queueMicrotask(() => {
          req.onupgradeneeded?.({} as Event)
          req.onsuccess?.({} as Event)
        })
        return req
      },
    })

    // Seed 650 entries (> 1 chunk of 500) and flush persistence
    const ws = 'ws-idb-roundtrip'
    const seed: LocalIndexEntryInput[] = Array.from({ length: 650 }, (_, i) => ({
      id: `doc-${i}`,
      kind: i % 2 === 0 ? 'page' : 'session',
      collection: i % 2 === 0 ? '/pages' : '/agents',
      title: i === 612 ? 'Persisted 季度复盘报告' : `Workspace Record ${i}`,
      updatedAt: 10_000 + i,
    }))
    upsertLocalIndexEntries(ws, seed)
    await flushLocalIndexPersistence(ws)

    expect(openedDbName).toBe(LOCAL_INDEX_DB_NAME)
    expect(stores.get('meta')?.has(ws)).toBe(true)
    expect(stores.get('chunks')?.has(`${ws}#0`)).toBe(true)
    expect(stores.get('chunks')?.has(`${ws}#1`)).toBe(true)

    // Simulate page reload by resetting in-memory index, then hydrating from IndexedDB
    resetLocalIndexForTest()
    expect(getLocalIndexStats(ws).entryCount).toBe(0)

    const ok = await hydrateWorkspaceLocalIndex(ws)
    expect(ok).toBe(true)
    expect(getLocalIndexStats(ws).entryCount).toBe(650)
    expect(getLocalIndexStats(ws).hydrated).toBe(true)
    expect(searchLocalIndex(ws, '季度复盘').map((e) => e.id)).toEqual(['doc-612'])
  })
})

describe('local-index 10,000-record performance benchmark', () => {
  test('queries 10,000 mixed English + Chinese metadata records in < 10ms (target < 2ms) and < 6 MB estimated RAM', () => {
    const ws = 'ws-bench-10k'
    const enTopics = [
      'Roadmap',
      'Architecture',
      'Deployment',
      'Incident',
      'Quarterly',
      'Onboarding',
      'Security',
      'Analytics',
      'Billing',
      'Search',
      'Telemetry',
      'Workflow',
      'Design',
      'Backend',
      'Frontend',
      'Database',
    ]
    const cnTopics = [
      '产品路线图',
      '系统架构设计',
      '发布变更清单',
      '故障复盘报告',
      '季度目标规划',
      '新人入职指南',
      '安全审计规范',
      '数据分析看板',
      '搜索性能优化',
      '工作流自动化',
      '接口文档说明',
      '研发周报汇总',
    ]
    const kinds: LocalIndexKind[] = ['page', 'channel', 'session', 'agent', 'record']
    const collections = ['/pages', '/channels', '/agents', '/agents', '/views']

    const records: LocalIndexEntryInput[] = new Array(10_000)
    for (let i = 0; i < 10_000; i++) {
      const kIdx = i % kinds.length
      const en1 = enTopics[i % enTopics.length]!
      const en2 = enTopics[(i * 7 + 3) % enTopics.length]!
      const cn = cnTopics[(i * 5 + 1) % cnTopics.length]!
      const isSpecial = i === 7777
      records[i] = {
        id: isSpecial ? 'needle-7777' : `rec-${i}`,
        kind: kinds[kIdx]!,
        collection: collections[kIdx]!,
        title: isSpecial
          ? 'Quantum LocalFirst 极速索引架构设计'
          : i % 3 === 0
            ? `${en1} ${en2} Spec #${i}`
            : i % 3 === 1
              ? `${cn} 第${i}期`
              : `${en1} ${cn} #${i}`,
        subtitle: i % 4 === 0 ? `Owner team-${i % 20}` : undefined,
        tags: i % 2 === 0 ? [`team-${i % 15}`, i % 6 === 0 ? '核心' : 'prod'] : undefined,
        updatedAt: 1_700_000_000_000 + i * 1000,
      }
    }

    const insertStart = performance.now()
    upsertLocalIndexEntries(ws, records, { broadcast: false, persist: false })
    const insertMs = performance.now() - insertStart

    const stats = getLocalIndexStats(ws)
    expect(stats.entryCount).toBe(10_000)
    const estimatedMb = stats.estimatedBytes / (1024 * 1024)
    expect(estimatedMb).toBeLessThan(6)

    // Warm up JIT
    for (let w = 0; w < 5; w++) {
      searchLocalIndex(ws, 'roadmap', { limit: 10 })
      searchLocalIndex(ws, '路线图', { limit: 10 })
    }

    const queries: Array<{ q: string; kind?: LocalIndexKind }> = [
      { q: 'quantum' },
      { q: '极速索引' },
      { q: 'roadmap' },
      { q: 'architecture deployment' },
      { q: '产品路线图' },
      { q: '故障复盘' },
      { q: '安全审计', kind: 'page' },
      { q: 'telemetry', kind: 'session' },
      { q: 'search 搜索' },
      { q: 'needle-7777' },
      { q: 'team-12' },
      { q: '周报' },
      { q: 'nonexistent-xyz-99999' },
      { q: '' },
    ]

    const samples: number[] = []
    for (let round = 0; round < 5; round++) {
      for (const item of queries) {
        const t0 = performance.now()
        const hits = searchLocalIndex(ws, item.q, { kind: item.kind, limit: 10 })
        const dt = performance.now() - t0
        samples.push(dt)
        if (item.q === 'quantum' || item.q === '极速索引' || item.q === 'needle-7777') {
          expect(hits[0]?.id).toBe('needle-7777')
        }
      }
    }

    samples.sort((a, b) => a - b)
    const medianMs = samples[Math.floor(samples.length / 2)]!
    const p95Ms = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))]!
    const maxMs = samples[samples.length - 1]!

    console.info(
      `[local-index 10k bench] insert=${insertMs.toFixed(1)}ms | median=${medianMs.toFixed(3)}ms | p95=${p95Ms.toFixed(3)}ms | max=${maxMs.toFixed(3)}ms | estRAM=${estimatedMb.toFixed(2)}MB | tokens=${stats.tokenCount} | trigrams=${stats.trigramCount}`,
    )

    expect(medianMs).toBeLessThan(5)
    expect(p95Ms).toBeLessThan(10)
  })
})
