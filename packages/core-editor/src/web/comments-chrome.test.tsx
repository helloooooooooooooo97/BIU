// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { serializeUiElementCommentAnchor } from '@biu/type-file-system'
import { commentsChrome } from './comments-chrome.tsx'

describe('commentsChrome UI annotation rendering', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders UI anchor thumbnail, badge, and summary in /comments list cells and detail pane', () => {
    const anchorJson = serializeUiElementCommentAnchor({
      kind: 'ui-element',
      route: '/agents/s-1?tab=chat',
      selector: '[data-testid="chrome-settings"]',
      testId: 'chrome-settings',
      tagName: 'button',
      textPreview: '设置',
      rect: { x: 12, y: 120, width: 200, height: 32, viewportW: 1440, viewportH: 900 },
      computedStyles: { fontSize: '14px', color: 'rgb(20, 20, 20)', padding: '8px' },
      screenshotUrl: '/api/db/file/shot-preview.png',
    })

    const record = {
      id: 'c1',
      title: '设置按钮间距偏大',
      body: '希望把左右内边距缩到 6px',
      targetPath: '/agents/s-1',
      status: 'open',
      anchor: anchorJson,
    }

    const AnchorCell = commentsChrome.cells?.anchor
    assert.ok(AnchorCell)
    const cellView = render(
      <AnchorCell
        field="anchor"
        spec={{ type: 'string', label: '锚点' }}
        value={anchorJson}
        record={record}
        fallback={anchorJson}
      />,
    )
    assert.ok(cellView.getByTestId('comment-ui-anchor-cell'))
    assert.equal(cellView.getByTestId('comment-ui-anchor-thumb').getAttribute('src'), '/api/db/file/shot-preview.png')
    assert.match(cellView.getByTestId('comment-ui-anchor-cell').textContent ?? '', /chrome-settings.*200×32/)

    const DetailPane = commentsChrome.panes?.[0]?.Pane
    assert.ok(DetailPane)
    const detailView = render(<DetailPane record={record} />)
    assert.match(detailView.getByTestId('comment-detail-body').textContent ?? '', /希望把左右内边距缩到 6px/)
    assert.ok(detailView.getByTestId('comment-detail-screenshots').querySelector('img[src="/api/db/file/shot-preview.png"]'))
    assert.match(detailView.getByTestId('comment-detail-ui-meta').textContent ?? '', /\/agents\/s-1\?tab=chat/)
    assert.match(detailView.getByTestId('comment-detail-ui-styles').textContent ?? '', /fontSize: 14px/)

    const shotBtn = detailView.getByTestId('comment-detail-screenshots').querySelector('button')
    assert.ok(shotBtn, 'expected detail screenshot button to open zoom lightbox')
    fireEvent.click(shotBtn)
    assert.ok(document.body.querySelector('[data-testid="comment-image-lightbox"][role="dialog"]'))
    cleanup()

    const cellView2 = render(
      <AnchorCell
        field="anchor"
        spec={{ type: 'string', label: '锚点' }}
        value={anchorJson}
        record={record}
        fallback={anchorJson}
      />,
    )
    const thumbBtn = cellView2.getByTestId('comment-ui-anchor-thumb').closest('button')
    assert.ok(thumbBtn, 'expected anchor thumbnail button to open zoom lightbox')
    fireEvent.click(thumbBtn)
    assert.ok(document.body.querySelector('[data-testid="comment-image-lightbox"][role="dialog"]'))
  })

  it('renders status badge cell and exposes preset open/resolved/all views for /comments', () => {
    const StatusCell = commentsChrome.cells?.status
    assert.ok(StatusCell)

    const openView = render(
      <StatusCell
        field="status"
        spec={{ type: 'select', label: '状态', enum: ['open', 'resolved'] }}
        value="open"
        record={{ id: 'c1', status: 'open' }}
        fallback="open"
      />,
    )
    const openBadge = openView.getByTestId('comment-status-cell')
    assert.equal(openBadge.getAttribute('data-status'), 'open')
    assert.match(openBadge.textContent ?? '', /未解决|Open/)
    cleanup()

    const resolvedView = render(
      <StatusCell
        field="status"
        spec={{ type: 'select', label: '状态', enum: ['open', 'resolved'] }}
        value="resolved"
        record={{ id: 'c2', status: 'resolved' }}
        fallback="resolved"
      />,
    )
    const resolvedBadge = resolvedView.getByTestId('comment-status-cell')
    assert.equal(resolvedBadge.getAttribute('data-status'), 'resolved')
    assert.match(resolvedBadge.textContent ?? '', /已解决|Resolved/)

    assert.ok(commentsChrome.listViews)
    const views = commentsChrome.listViews([], [{ id: 'custom-1', name: '自定义', filters: {} }]) as Array<{
      id: string
      filters: Record<string, string>
    }>
    assert.deepEqual(
      views.map((v) => v.id),
      ['comments-all', 'comments-open', 'comments-resolved', 'custom-1'],
    )
    assert.deepEqual(views[0]?.filters, {})
    assert.deepEqual(views[1]?.filters, { status: 'open' })
    assert.deepEqual(views[2]?.filters, { status: 'resolved' })
  })
})
