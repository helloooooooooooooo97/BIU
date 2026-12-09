/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { setLocalePreference } from '@biu/public-i18n'
import { DockHoverTip } from './browser-row-title.tsx'
import { PropertyDescriptionPop, PropertyRow } from './property-row.tsx'
import { TagPackEditor } from './schema-field.tsx'
import { hydrateTagsFromBootstrap } from './tag-catalog.ts'

afterEach(async () => {
  cleanup()
  localStorage.clear()
  await setLocalePreference('zh-CN')
})

describe('PropertyRow description popover', () => {
  it('shows description via a right-aligned info icon button + HeadlessPopover instead of hovering the property name', async () => {
    const view = render(
      createElement(PropertyRow, {
        field: { type: 'string', label: '优先级', description: '用于决定排期先后' },
        fieldKey: 'priority',
        children: 'P0',
      }),
    )

    // PropertyRow does not attach description hover tooltip to the property name
    const label = view.container.querySelector('.fsdb-proprow-label')
    expect(label?.textContent).toBe('优先级')
    expect(label?.getAttribute('data-dock-tip')).toBeNull()
    expect(label?.getAttribute('title')).toBe('优先级')

    const infoBtn = view.container.querySelector<HTMLButtonElement>('button.fsdb-prop-desc-btn')
    expect(infoBtn).not.toBeNull()
    expect(infoBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(infoBtn?.querySelector('svg')).not.toBeNull()

    // Pointer hover opens the description popover
    fireEvent.pointerEnter(infoBtn!)
    const pop = document.body.querySelector('.fsdb-prop-desc-pop[role="dialog"]')
    expect(pop?.textContent).toBe('用于决定排期先后')

    // Click pins and unpins the description popover
    fireEvent.click(infoBtn!)
    expect(infoBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(infoBtn?.classList.contains('is-on')).toBe(true)

    fireEvent.click(infoBtn!)
    expect(infoBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(document.body.querySelector('.fsdb-prop-desc-pop')).toBeNull()
    cleanup()

    // TagPackEditor (SchemaPropName) also renders PropertyDescriptionPop instead of hovering the name
    hydrateTagsFromBootstrap([
      {
        id: 'prop-desc-tag',
        title: '需求',
        fields: [{ key: 'priority', label: '优先级', type: 'string', description: '字段说明文本' }],
      },
    ])
    const schemaView = render(createElement(TagPackEditor, { tagId: 'prop-desc-tag' }))
    const schemaLabel = schemaView.container.querySelector('.fsdb-schema-prop-name')
    expect(schemaLabel).not.toBeNull()
    expect(schemaLabel?.getAttribute('data-dock-tip')).toBeNull()
    const schemaInfoBtn = schemaView.container.querySelector<HTMLButtonElement>('button.fsdb-prop-desc-btn')
    expect(schemaInfoBtn).not.toBeNull()
    fireEvent.click(schemaInfoBtn!)
    expect(document.body.querySelector('.fsdb-prop-desc-pop')?.textContent).toBe('字段说明文本')
    cleanup()

    // Standalone PropertyDescriptionPop renders nothing when description is empty
    const emptyPop = render(createElement(PropertyDescriptionPop, { label: '空', description: '   ' }))
    expect(emptyPop.container.innerHTML).toBe('')
    cleanup()

    // DockHoverTip suppresses and clears hover tips when a popover trigger is clicked or expanded
    const tipView = render(
      createElement(
        'div',
        { className: 'fsdb-page' },
        createElement('button', {
          type: 'button',
          'data-testid': 'tip-trigger',
          'data-dock-tip': '悬停提示',
          'aria-expanded': 'false',
        }, '触发'),
        createElement(DockHoverTip),
      ),
    )
    const trigger = tipView.getByTestId('tip-trigger')
    trigger.getBoundingClientRect = () => new DOMRect(40, 40, 80, 28)
    fireEvent.focusIn(trigger)
    await waitFor(() => {
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('悬停提示')
    })

    // Expanding the trigger clears the hover tip via MutationObserver
    await act(async () => {
      trigger.setAttribute('aria-expanded', 'true')
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
    })

    // Clicking a trigger also clears any visible hover tip
    trigger.setAttribute('aria-expanded', 'false')
    fireEvent.focusIn(trigger)
    await waitFor(() => {
      expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull()
    })
    fireEvent.click(trigger)
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()

    // CSS right-aligns the icon button inside the property name cell and styles the popover
    const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
    expect(css).toContain('.fsdb-detail-aside .fsdb-proprow-k{display:flex;width:100%}')
    expect(css).toMatch(/\.fsdb-prop-desc-btn\{[^}]*margin-left:auto/)
    expect(css).toMatch(/\.fsdb-prop-desc-pop\{[^}]*--biu-color-bg-popover/)
  })

  it('localizes built-in field labels and descriptions reactively when switching to en-US', async () => {
    await setLocalePreference('zh-CN')
    const view = render(
      createElement(
        'div',
        null,
        createElement(PropertyRow, {
          field: { type: 'person', label: '创建人' },
          fieldKey: 'createdBy',
          children: 'Alice',
        }),
        createElement(PropertyRow, {
          field: {
            type: 'select',
            label: '分享',
            description: '计算属性。Notion 对齐三态内部访问范围：私人 / 共享 / 空间（公开外链与外部协作者以独立角标呈现）。',
          },
          fieldKey: 'shareScope',
          children: 'Private',
        }),
      ),
    )

    const labels = () => [...view.container.querySelectorAll('.fsdb-proprow-label')].map((el) => el.textContent)
    expect(labels()).toEqual(['创建人', '分享'])

    await act(async () => {
      setLocalePreference('en-US')
    })

    await waitFor(() => {
      expect(labels()).toEqual(['Created by', 'Share'])
    })

    const infoBtn = view.container.querySelector<HTMLButtonElement>('button.fsdb-prop-desc-btn')
    expect(infoBtn).not.toBeNull()
    fireEvent.click(infoBtn!)
    expect(document.body.querySelector('.fsdb-prop-desc-pop')?.textContent).toContain('Internal access scope')
  })
})
