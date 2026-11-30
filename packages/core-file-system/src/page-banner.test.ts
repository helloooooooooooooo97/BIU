import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  bannerSrcDoc,
  clampBannerPositionY,
  isSafeBannerImageUrl,
  parsePageBanner,
  parseStoredBanner,
  serializeBannerStorage,
} from './page-banner.ts'

test('parsePageBanner accepts html, htmlframe, and image payloads', () => {
  assert.equal(parsePageBanner(null), null)
  assert.equal(parsePageBanner({ kind: 'html', html: '  ' }), null)
  assert.deepEqual(parsePageBanner('<div>hi</div>'), { kind: 'html', html: '<div>hi</div>' })
  assert.deepEqual(parsePageBanner({ kind: 'htmlframe', html: '<script></script>' }), {
    kind: 'htmlframe',
    html: '<script></script>',
  })
  assert.deepEqual(parsePageBanner('https://images.unsplash.com/photo-123'), {
    kind: 'image',
    url: 'https://images.unsplash.com/photo-123',
    positionY: 50,
  })
  assert.deepEqual(
    parsePageBanner({
      kind: 'image',
      url: '/api/db/file/cover-abc.webp',
      positionY: 142,
      credit: '本地上传',
    }),
    {
      kind: 'image',
      url: '/api/db/file/cover-abc.webp',
      positionY: 100,
      credit: '本地上传',
    },
  )
  // Reject unsafe URLs
  assert.equal(parsePageBanner({ kind: 'image', url: 'javascript:alert(1)' }), null)
  assert.equal(isSafeBannerImageUrl('javascript:alert(1)'), false)
  assert.equal(isSafeBannerImageUrl('https://images.unsplash.com/a.jpg'), true)
  assert.equal(isSafeBannerImageUrl('/api/db/file/abc.png'), true)
  assert.equal(isSafeBannerImageUrl('data:image/png;base64,AAA='), true)

  assert.equal(clampBannerPositionY(-10), 0)
  assert.equal(clampBannerPositionY(125), 100)
  assert.equal(clampBannerPositionY(33.44), 33.4)
  assert.equal(clampBannerPositionY('bad', 50), 50)

  assert.match(bannerSrcDoc('<div>x</div>'), /max-height:100%/)
  assert.match(bannerSrcDoc('<div>x</div>'), /overflow:hidden/)
})

test('serializeBannerStorage and parseStoredBanner round-trip image and html banners', () => {
  const img = {
    kind: 'image' as const,
    url: 'https://images.unsplash.com/photo-1506905925346-21bda4d32df4',
    positionY: 38.5,
    credit: 'Unsplash · 精选摄影',
    fallbackBg: 'linear-gradient(135deg,#0f172a,#334155)',
  }
  const serialized = serializeBannerStorage(img)
  assert.equal(serialized.kind, 'image')
  assert.deepEqual(parseStoredBanner(serialized.kind, serialized.raw), img)

  const html = { kind: 'html' as const, html: '<section>ok</section>' }
  const htmlSer = serializeBannerStorage(html)
  assert.deepEqual(parseStoredBanner(htmlSer.kind, htmlSer.raw), html)
})
