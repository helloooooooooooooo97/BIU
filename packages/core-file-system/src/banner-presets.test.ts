import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  BANNER_PRESETS,
  BANNER_STYLE_IDS,
  findBannerPreset,
  isBannerPreset,
  presetsByStyle,
  presetsOf,
  searchCuratedPhotoPresets,
} from './banner-presets.ts'

test('banner presets cover five curated Notion-grade families without legacy text-heavy posters', () => {
  const ids = new Set<string>()
  for (const item of BANNER_PRESETS) {
    assert.equal(ids.has(item.id), false, item.id)
    ids.add(item.id)
    assert.ok(item.title.trim())
    assert.ok(item.note.trim().length >= 4)
    if (item.kind === 'image') {
      assert.ok(
        item.url?.startsWith('https://images.unsplash.com/') ||
          item.url?.startsWith('https://upload.wikimedia.org/'),
        item.id,
      )
      assert.ok(item.fallbackBg?.includes('gradient'), item.id)
    } else {
      assert.ok((item.html?.length ?? 0) > 60, item.id)
    }
  }

  assert.deepEqual([...BANNER_STYLE_IDS], ['epic', 'history', 'photo', 'gradient', 'solid', 'minimal', 'ambient'])
  assert.ok(presetsByStyle('epic').length >= 8)
  assert.ok(presetsByStyle('history').length >= 8)
  assert.ok(presetsByStyle('photo').length >= 10)
  assert.ok(presetsByStyle('gradient').length >= 8)
  assert.ok(presetsByStyle('solid').length >= 8)
  assert.ok(presetsByStyle('minimal').length >= 6)
  assert.ok(presetsByStyle('ambient').length >= 6)

  assert.ok(presetsOf('image').length >= 25)
  assert.ok(presetsOf('html').length >= 20)
  assert.ok(presetsOf('htmlframe').length >= 6)

  // Retired loud text-heavy presets are gone.
  for (const retired of ['jp-tokyo-chrome', 'us-cranbrook', 'eu-weingart', 'cn-shanghai-mode']) {
    assert.equal(ids.has(retired), false, retired)
  }

  // Preset matching works for both image and HTML banners.
  const photoSample = presetsByStyle('photo')[0]!
  assert.equal(isBannerPreset({ kind: 'image', url: photoSample.url! }), true)
  assert.equal(findBannerPreset({ kind: 'image', url: photoSample.url!, positionY: 35 })?.id, photoSample.id)

  const htmlSample = presetsByStyle('gradient')[0]!
  assert.equal(isBannerPreset({ kind: 'html', html: htmlSample.html! }), true)
  assert.equal(isBannerPreset({ kind: 'html', html: '<div>custom</div>' }), false)
  assert.equal(isBannerPreset({ kind: 'image', url: 'https://example.com/custom.jpg' }), false)
})

test('searchCuratedPhotoPresets matches Chinese and English photography keywords', () => {
  const all = searchCuratedPhotoPresets('')
  assert.equal(all.length, presetsOf('image').length)

  const mountain = searchCuratedPhotoPresets('雪山')
  assert.ok(mountain.length >= 1)
  assert.ok(mountain.some((item) => item.id === 'photo-misty-peaks'))

  const night = searchCuratedPhotoPresets('stars')
  assert.ok(night.length >= 1)
  assert.ok(night.some((item) => item.id === 'photo-aurora-night'))

  const spacex = searchCuratedPhotoPresets('spacex')
  assert.ok(spacex.some((item) => item.id === 'epic-falcon-liftoff'))

  const history = searchCuratedPhotoPresets('历史')
  assert.ok(history.some((item) => item.id === 'history-harmonia-1660'))
})
