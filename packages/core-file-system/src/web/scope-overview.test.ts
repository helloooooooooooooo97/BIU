/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { DataSidebar } from './data-sidebar.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

test('user data section header only folds the section and does not open a home route', () => {
  const openedTables: string[] = []
  const initialHref = window.location.href

  render(
    createElement(DataSidebar, {
      tables: [{ id: 'pages', kind: 'collection', path: '/pages', label: '页面', view: { moduleId: 'pages', route: '/pages', title: '页面' } }],
      collectionPath: '/pages',
      title: '页面',
      views: [],
      activeViewId: null,
      onOpenTable: (path) => openedTables.push(path),
      onApplyView: () => undefined,
      onDeleteView: () => undefined,
      onAddView: () => undefined,
    }),
  )

  const headerBtn = screen.getByTestId('sidebar-user-home')
  const collections = screen.getByTestId('sidebar-user-collections')
  const foldWrapper = collections.closest('.sidebar-fold')
  assert.ok(foldWrapper)
  assert.equal(foldWrapper.classList.contains('is-open'), true)

  fireEvent.click(headerBtn)
  assert.equal(foldWrapper.classList.contains('is-open'), false)
  assert.deepEqual(openedTables, [])
  assert.equal(window.location.href, initialHref)

  fireEvent.click(headerBtn)
  assert.equal(foldWrapper.classList.contains('is-open'), true)
  assert.deepEqual(openedTables, [])
})
