import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { DatabaseQueryEngine, type DatabaseQueryHost } from './db-query-engine.ts'
import { DatabaseService } from './index.ts'

type FakeRecord = Record<string, unknown>

function createPreviewStatusHarness(options: {
  actorId: string
  workspaceId: string
  pages: Record<string, FakeRecord>
  blocks?: Record<string, FakeRecord>
  deletedKeys?: string[]
  workspaceMineKeys: string[]
  workspaceAnyKeys: string[]
  allowedRecordIds: Set<string>
}) {
  const deletedSet = new Set(options.deletedKeys ?? [])
  const pagesMap = new Map(Object.entries(options.pages))
  const blocksMap = new Map(Object.entries(options.blocks ?? {}))
  const probedBlockIds: string[] = []

  const fakeDb = {
    collection(path: string) {
      if (path === '/pages') {
        return {
          path: '/pages',
          get: async (id: string) => pagesMap.get(id) ?? null,
        }
      }
      if (path === '/editor-blocks') {
        return {
          path: '/editor-blocks',
          get: async (id: string) => {
            probedBlockIds.push(id)
            return blocksMap.get(id) ?? null
          },
        }
      }
      return undefined
    },
    tags: {
      isDeleted: (col: string, id: string) => deletedSet.has(`${col}\t${id}`),
    },
    access: {
      workspaceMembership: () => ({
        active: options.workspaceId,
        home: 'ws-home',
        mine: new Set(options.workspaceMineKeys),
        any: new Set(options.workspaceAnyKeys),
      }),
    },
    authorization: () => ({
      currentActorAsync: async () => ({
        type: 'account' as const,
        accountId: options.actorId,
        workspaceId: options.workspaceId,
      }),
      authorizeAsync: async (
        _actor: unknown,
        _action: string,
        resource: { collection?: string; recordId?: string },
      ) => ({
        allowed: options.allowedRecordIds.has(`${resource.collection}\t${resource.recordId}`),
      }),
    }),
    queryEngine: undefined as unknown as DatabaseQueryEngine,
  }
  fakeDb.queryEngine = new DatabaseQueryEngine(fakeDb as unknown as DatabaseQueryHost)

  return {
    previewStatus: (path: string) =>
      DatabaseService.prototype.previewStatus.call(fakeDb as unknown as DatabaseService, path),
    probedBlockIds,
  }
}

describe('DatabaseService.previewStatus', () => {
  it('distinguishes accessible, forbidden, deleted, trashed, and cross-workspace pages without leaking metadata', async () => {
    const harness = createPreviewStatusHarness({
      actorId: 'bob',
      workspaceId: 'ws-1',
      pages: {
        'page-ok': { id: 'page-ok', title: '公开页' },
        'page-private': { id: 'page-private', title: '机密标题' },
        'page-trashed': { id: 'page-trashed', title: '已删页' },
        'page-other-ws': { id: 'page-other-ws', title: '其他空间机密' },
      },
      deletedKeys: ['/pages\tpage-trashed'],
      workspaceMineKeys: ['/pages\tpage-ok', '/pages\tpage-private', '/pages\tpage-trashed'],
      workspaceAnyKeys: [
        '/pages\tpage-ok',
        '/pages\tpage-private',
        '/pages\tpage-trashed',
        '/pages\tpage-other-ws',
      ],
      allowedRecordIds: new Set(['/pages\tpage-ok']),
    })

    assert.deepEqual(await harness.previewStatus('/pages/page-ok'), { status: 'accessible' })
    assert.deepEqual(await harness.previewStatus('/pages/page-private'), {
      status: 'forbidden',
      canRequest: true,
    })
    assert.deepEqual(await harness.previewStatus('/pages/page-missing'), { status: 'deleted' })
    assert.deepEqual(await harness.previewStatus('/pages/page-trashed'), { status: 'deleted' })
    // Cross-workspace page must appear deleted (never forbidden) so there is zero cross-tenant leakage.
    assert.deepEqual(await harness.previewStatus('/pages/page-other-ws'), { status: 'deleted' })
  })

  it('distinguishes forbidden source page vs removed block vs alive block without probing blocks of private pages', async () => {
    const harness = createPreviewStatusHarness({
      actorId: 'bob',
      workspaceId: 'ws-1',
      pages: {
        'page-ok': { id: 'page-ok', title: '可访问页' },
        'page-private': { id: 'page-private', title: '私人页' },
      },
      blocks: {
        '/pages::page-ok::blk-alive': { id: '/pages::page-ok::blk-alive', blockKind: 'whiteboard', data: { nodes: [] } },
        // Synthetic empty record returned by page-blocks-collection when block was removed from page content
        '/pages::page-ok::blk-removed': { id: '/pages::page-ok::blk-removed' },
        '/pages::page-private::blk-secret': { id: '/pages::page-private::blk-secret', blockKind: 'whiteboard' },
      },
      workspaceMineKeys: ['/pages\tpage-ok', '/pages\tpage-private'],
      workspaceAnyKeys: ['/pages\tpage-ok', '/pages\tpage-private'],
      allowedRecordIds: new Set(['/pages\tpage-ok']),
    })

    assert.deepEqual(await harness.previewStatus('/editor-blocks//pages::page-ok::blk-alive'), {
      status: 'accessible',
      sourcePageStatus: 'accessible',
    })
    assert.deepEqual(await harness.previewStatus('/editor-blocks//pages::page-ok::blk-removed'), {
      status: 'deleted',
      sourcePageStatus: 'accessible',
    })
    assert.deepEqual(await harness.previewStatus('/editor-blocks//pages::page-missing::blk-1'), {
      status: 'deleted',
      sourcePageStatus: 'deleted',
    })
    assert.deepEqual(await harness.previewStatus('/editor-blocks//pages::page-private::blk-secret'), {
      status: 'forbidden',
      canRequest: true,
      sourcePageStatus: 'forbidden',
    })
    assert.equal(
      harness.probedBlockIds.includes('/pages::page-private::blk-secret'),
      false,
      'must not probe block payload inside a forbidden source page',
    )
  })
})
