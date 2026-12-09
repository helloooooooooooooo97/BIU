import { afterEach, describe, expect, it } from 'vitest'
import { setLocalePreference } from '@biu/public-i18n'
import { collectionNoun, displayNameForView } from '../../catalog-views.ts'
import { opsForKind, sortDirLabel } from '../../query-logic.ts'
import { displayAccessLabel, displayScopeLabel, roleActionLabel } from '../../shared/authz-labels.ts'
import { summaryOpLabel } from '../../shared/column-summary.ts'
import {
  FS_SHARED_NAMESPACE,
  ensureFsSharedLocaleLoaded,
  fsSharedT,
  localizeBuiltinFieldLabel,
  localizeSystemCollectionName,
} from '../../shared/locales/index.ts'
import { FS_NAMESPACE, ensureFsLocaleLoaded, fsT } from './index.ts'
import { fsZhCN } from './zh-CN.ts'
import { fsEnUS } from './en-US.ts'
import { fsSharedZhCN } from '../../shared/locales/zh-CN.ts'
import { fsSharedEnUS } from '../../shared/locales/en-US.ts'

describe('core-file-system i18n locales', () => {
  afterEach(() => {
    setLocalePreference('zh-CN')
  })

  it('registers zh-CN synchronously and resolves default labels with zero flash', () => {
    expect(FS_NAMESPACE).toBe('fs')
    expect(FS_SHARED_NAMESPACE).toBe('fs-shared')
    expect(fsT('browser.data')).toBe('数据')
    expect(fsSharedT('collection.pages')).toBe('页面')
    expect(localizeBuiltinFieldLabel('title', '标题')).toBe('标题')
    expect(localizeSystemCollectionName('/agents', '代理')).toBe('代理')
    expect(collectionNoun({ path: '/pages', label: '页面' })).toBe('页面')
    expect(displayScopeLabel('workspace')).toBe('空间')
    expect(displayAccessLabel('editor')).toBe('编辑')
    expect(roleActionLabel('viewer')).toBe('可查看')
    expect(summaryOpLabel('sum')).toBe('求和')
    expect(sortDirLabel('number', 'asc')).toBe('升序')
  })

  it('loads en-US lazily and translates shared & web strings cleanly', async () => {
    setLocalePreference('en-US')
    await Promise.all([ensureFsLocaleLoaded('en-US'), ensureFsSharedLocaleLoaded('en-US')])

    expect(fsT('browser.data')).toBe('Data')
    expect(fsSharedT('collection.pages')).toBe('Pages')
    expect(localizeBuiltinFieldLabel('title', '标题')).toBe('Title')
    expect(localizeBuiltinFieldLabel('title', 'Custom Title')).toBe('Custom Title')
    expect(localizeSystemCollectionName('/agents', '代理')).toBe('Agents')
    expect(collectionNoun({ path: '/pages', label: '页面' })).toBe('Pages')
    expect(displayNameForView('all', { path: '/pages', label: '页面' }, '全部页面')).toBe('All Pages')
    expect(displayScopeLabel('workspace')).toBe('Workspace')
    expect(displayAccessLabel('editor')).toBe('Edit')
    expect(roleActionLabel('viewer')).toBe('Can view')
    expect(summaryOpLabel('sum')).toBe('Sum')
    expect(sortDirLabel('number', 'asc')).toBe('Ascending')
    expect(opsForKind('string').map((o) => o.label)).toContain('contains')
  })

  it('maintains 100% key parity between zh-CN and en-US for both fs and fs-shared', () => {
    expect(Object.keys(fsZhCN).sort()).toEqual(Object.keys(fsEnUS).sort())
    expect(Object.keys(fsSharedZhCN).sort()).toEqual(Object.keys(fsSharedEnUS).sort())
  })
})
