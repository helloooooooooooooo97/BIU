import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import {
  extractUiAnchorAssetNames,
  extractUiRoutePath,
  formatUiAnchorSummary,
  formatUiStylesPreview,
  isUiElementCommentAnchor,
  listUiAnchorScreenshots,
  normalizeUiRoute,
  parseUiElementCommentAnchor,
  sanitizeUiScreenshotUrl,
  serializeUiElementCommentAnchor,
  type UiElementCommentAnchor,
} from './comment-anchor.ts'

describe('UI element comment anchor serialization and parsing', () => {
  it('round-trips a full UiElementCommentAnchor cleanly', () => {
    const input: UiElementCommentAnchor = {
      kind: 'ui-element',
      route: '/agents/s-1/?tab=chat#top',
      selector: '[data-testid="chrome-settings"]',
      testId: 'chrome-settings',
      tagName: 'BUTTON',
      textPreview: '  设置  ',
      rect: { x: 12.4, y: 88.6, width: 210.2, height: 32.8, viewportW: 1440, viewportH: 900 },
      computedStyles: {
        fontSize: '14px',
        fontWeight: '500',
        lineHeight: '1.2',
        color: 'rgb(20, 20, 20)',
        backgroundColor: 'rgba(0, 0, 0, 0)',
        padding: '8px',
        margin: '0px',
        gap: '6px',
        borderRadius: '8px',
        border: 'none',
        display: 'flex',
        width: '210px',
        height: '33px',
      },
      offsetRatioX: 0.42345,
      offsetRatioY: 0.75,
      screenshotUrl: '/api/db/file/sha256-shot1.png',
      screenshots: ['/api/db/file/sha256-shot1.png', '/api/db/file/sha256-shot2.png'],
    }

    const serialized = serializeUiElementCommentAnchor(input)
    const parsed = parseUiElementCommentAnchor(serialized)
    assert.ok(parsed)
    assert.equal(parsed.kind, 'ui-element')
    assert.equal(parsed.route, '/agents/s-1?tab=chat')
    assert.equal(parsed.tagName, 'button')
    assert.equal(parsed.textPreview, '设置')
    assert.deepEqual(parsed.rect, {
      x: 12,
      y: 89,
      width: 210,
      height: 33,
      viewportW: 1440,
      viewportH: 900,
    })
    assert.equal(parsed.offsetRatioX, 0.423)
    assert.equal(parsed.offsetRatioY, 0.75)
    assert.equal(parsed.screenshotUrl, '/api/db/file/sha256-shot1.png')
    assert.deepEqual(listUiAnchorScreenshots(parsed), [
      '/api/db/file/sha256-shot1.png',
      '/api/db/file/sha256-shot2.png',
    ])
    assert.deepEqual(extractUiAnchorAssetNames(serialized), ['sha256-shot1.png', 'sha256-shot2.png'])
    assert.equal(formatUiAnchorSummary(parsed), '[data-testid="chrome-settings"] 210×33')
    assert.ok(formatUiStylesPreview(parsed.computedStyles).some((s) => s.key === 'fontSize' && s.value === '14px'))
  })

  it('rejects non-ui anchors and strips base64 data URLs from screenshots', () => {
    assert.equal(parseUiElementCommentAnchor('{"blockId":"b1","quote":"hi"}'), null)
    assert.equal(isUiElementCommentAnchor('{"blockId":"b1","quote":"hi"}'), false)
    assert.equal(sanitizeUiScreenshotUrl('data:image/png;base64,AAAA'), undefined)
    assert.equal(sanitizeUiScreenshotUrl('/api/db/file/ok.png'), '/api/db/file/ok.png')

    const parsed = parseUiElementCommentAnchor({
      kind: 'ui-element',
      route: 'pages/',
      selector: '.card',
      tagName: 'div',
      rect: { x: 0, y: 0, width: 100, height: 40, viewportW: 1280, viewportH: 720 },
      computedStyles: { fontSize: '13px' },
      screenshotUrl: 'data:image/png;base64,HUGE',
      screenshots: ['data:image/png;base64,HUGE', '/api/db/file/clean.png'],
    })
    assert.ok(parsed)
    assert.equal(parsed.route, '/pages')
    assert.equal(parsed.screenshotUrl, '/api/db/file/clean.png')
    assert.equal(parsed.screenshots, undefined)
  })

  it('normalizes routes and extracts route pathname cleanly', () => {
    assert.equal(normalizeUiRoute(''), '/')
    assert.equal(normalizeUiRoute('/pages/p1/?a=1#h'), '/pages/p1?a=1')
    assert.equal(extractUiRoutePath('/pages/p1/?a=1#h'), '/pages/p1')
    assert.equal(extractUiRoutePath('/'), '/')
  })
})
