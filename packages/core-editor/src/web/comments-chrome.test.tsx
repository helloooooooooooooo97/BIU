// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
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
  })
})
