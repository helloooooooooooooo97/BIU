import { test } from 'vitest'
import assert from 'node:assert/strict'
import { parseAppPath } from '@biu/web-session-view'
import { DATA_MODULE, databaseAllViewPath, databaseRecordPath, databaseViewPath, isBatchPermissionsCollection, isIndexCollection, isOverviewCreatableCollection, isRecordTreeCollection, isShareableCollection, isSystemCollection, sortDataCollections, viewsCatalogSource } from './database-path.ts'

const plugins = [DATA_MODULE]

test('view and record helpers match the database URL scheme', () => {
  assert.equal(databaseViewPath('/pages', 'default'), '/database/pages/view/default')
  assert.equal(databaseViewPath('/agents'), '/database/agents')
  assert.equal(databaseRecordPath('/pages', 'rec-1'), '/database/pages/record/rec-1')
  assert.equal(databaseRecordPath('/pages', 'rec-1', 'board'), '/database/pages/view/board/record/rec-1')
  assert.equal(parseAppPath(databaseViewPath('/pages', 'default'), plugins).kind, 'collection-view')
  assert.equal(parseAppPath(databaseViewPath('/agents'), plugins).kind, 'collection-view')
  assert.equal(parseAppPath(databaseRecordPath('/pages', 'rec-1'), plugins).kind, 'record')
  const nested = parseAppPath(databaseRecordPath('/pages', 'rec-1', 'board'), plugins)
  assert.equal(nested.kind, 'record')
  if (nested.kind === 'record') assert.equal(nested.viewId, 'board')
})

test('default all-view helpers keep the database URL scheme', () => {
  assert.equal(databaseAllViewPath('/agents'), '/database/agents/view/all')
  assert.equal(databaseAllViewPath('/pages'), '/database/pages/view/all')
  assert.equal(databaseAllViewPath('/plugins'), '/database/plugins/view/all')
  assert.equal(databaseAllViewPath('/data'), '/database/data/view/all')
  const parsed = parseAppPath(databaseAllViewPath('/agents'), plugins)
  assert.equal(parsed.kind, 'collection-view')
  if (parsed.kind === 'collection-view') {
    assert.equal(parsed.collection, '/agents')
    assert.equal(parsed.viewId, 'all')
  }
})

test('table path without view still parses as a collection-view URL', () => {
  const parsed = parseAppPath(databaseViewPath('/pages'), plugins)
  assert.equal(parsed.kind, 'collection-view')
  if (parsed.kind === 'collection-view') {
    assert.equal(parsed.collection, '/pages')
    assert.equal(parsed.viewId, undefined)
  }
})

test('only pages nest records in the data sidebar', () => {
  assert.equal(isRecordTreeCollection('/pages'), true)
  assert.equal(isRecordTreeCollection('/pages/'), true)
  assert.equal(isRecordTreeCollection('/agents'), false)
  assert.equal(isRecordTreeCollection('/editor-blocks'), false)
  assert.equal(isRecordTreeCollection('/plugins'), false)
})

test('views catalog source is a query filter', () => {
  assert.equal(viewsCatalogSource('?source=%2Fevents'), '/events')
  assert.equal(viewsCatalogSource(''), '')
})

test('members and views are system collections; blocks and comments are index data while tags are shareable public data', () => {
  assert.equal(isSystemCollection('/workspace-members'), true)
  assert.equal(isSystemCollection('/views'), true)
  assert.equal(isSystemCollection('/automations'), true)
  assert.equal(isSystemCollection('/tags'), false)
  assert.equal(isIndexCollection('/tags'), false)
  assert.equal(isIndexCollection('/editor-blocks'), true)
  assert.equal(isIndexCollection('/comments'), true)
  assert.equal(isIndexCollection('/pages'), false)
  assert.equal(isSystemCollection('/events'), false)
  assert.equal(isSystemCollection('/notices'), true)
  assert.equal(isSystemCollection('/trash'), true)
  assert.equal(isSystemCollection('/agents'), false)
  const { user, system, public: publicTables } = sortDataCollections([
    { path: '/workspace-members' },
    { path: '/plugins' },
    { path: '/views' },
    { path: '/automations' },
    { path: '/notices' },
    { path: '/comments' },
    { path: '/trash' },
    { path: '/tags' },
    { path: '/agents' },
    { path: '/pages' },
    { path: '/editor-blocks' },
    { path: '/mcp' },
    { path: '/skills' },
    { path: '/data' },
  ])
  assert.deepEqual(
    user.map((item) => item.path),
    ['/agents', '/pages'],
  )
  assert.deepEqual(
    system.map((item) => item.path),
    ['/workspace-members', '/views', '/automations', '/notices', '/comments', '/editor-blocks', '/trash'],
  )
  assert.deepEqual(
    publicTables.map((item) => item.path),
    ['/tags', '/plugins', '/skills', '/mcp'],
  )
})

test('data overview create menu excludes plugins, comments, system and index collections', () => {
  assert.equal(isOverviewCreatableCollection('/plugins'), false)
  assert.equal(isOverviewCreatableCollection('/comments'), false)
  assert.equal(isOverviewCreatableCollection('/data'), false)
  assert.equal(isOverviewCreatableCollection('/tags'), true)
  assert.equal(isOverviewCreatableCollection('/editor-blocks'), false)
  assert.equal(isOverviewCreatableCollection('/trash'), false)
  assert.equal(isOverviewCreatableCollection('/pages'), true)
  assert.equal(isOverviewCreatableCollection('/agents'), true)
  assert.equal(isOverviewCreatableCollection('/mcp'), true)
  assert.equal(isOverviewCreatableCollection('/skills'), true)
  assert.equal(isOverviewCreatableCollection({ path: '/custom-readonly', caps: { create: false, overviewCreate: false } }), false)
  assert.equal(isOverviewCreatableCollection({ path: '/custom-hidden', caps: { create: true }, view: { sidebar: false } }), false)
  assert.equal(isOverviewCreatableCollection({ path: '/custom-creatable', caps: { create: true, overviewCreate: true } }), true)
})

test('isShareableCollection and isBatchPermissionsCollection honor records/caps flags and path defaults', () => {
  assert.equal(isShareableCollection('/pages'), true)
  assert.equal(isBatchPermissionsCollection('/pages'), true)
  assert.equal(isShareableCollection('/channels'), false)
  assert.equal(isBatchPermissionsCollection('/channels'), false)
  assert.equal(isShareableCollection('/workspace-members'), false)
  assert.equal(isBatchPermissionsCollection('/workspace-members'), false)

  // Explicit records/caps flags override path defaults cleanly
  assert.equal(isShareableCollection('/pages', { records: { share: false } }), false)
  assert.equal(isBatchPermissionsCollection('/pages', { records: { share: false } }), false)
  assert.equal(isShareableCollection('/pages', { records: { share: true, batchPermissions: false } }), true)
  assert.equal(isBatchPermissionsCollection('/pages', { records: { share: true, batchPermissions: false } }), false)
  assert.equal(isShareableCollection('/custom', { caps: { share: false, batchPermissions: false } }), false)
  assert.equal(isBatchPermissionsCollection('/custom', { caps: { share: false, batchPermissions: false } }), false)
  assert.equal(isShareableCollection('/custom', { caps: { share: true, batchPermissions: true } }), true)
  assert.equal(isBatchPermissionsCollection('/custom', { caps: { share: true, batchPermissions: true } }), true)
})
