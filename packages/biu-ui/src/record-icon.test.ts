import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  RECORD_ICON_COLORS,
  RECORD_ICON_DEFS,
  formatRecordImageIcon,
  formatRecordSvgIcon,
  isRecordImageIcon,
  isSafeRecordIconUrl,
  normalizeRecordIconValue,
  parseRecordIcon,
} from './record-icon.tsx'

test('record icon library covers 48 vector icons and 10 Notion-style colors', () => {
  assert.ok(RECORD_ICON_DEFS.length >= 48)
  assert.equal(RECORD_ICON_COLORS.length, 10)
  const ids = new Set<string>()
  for (const def of RECORD_ICON_DEFS) {
    assert.equal(ids.has(def.id), false, def.id)
    ids.add(def.id)
    assert.ok(def.paths.length > 0, def.id)
  }
})

test('parseRecordIcon and normalizeRecordIconValue preserve emoji, vector icons, and avatars', () => {
  assert.deepEqual(parseRecordIcon(''), { kind: 'empty' })
  assert.equal(normalizeRecordIconValue(' 🔥 '), '🔥')
  assert.equal(normalizeRecordIconValue('⭐🚀💥'), '⭐🚀')
  // Compound ZWJ emoji stays intact as one grapheme
  assert.equal(normalizeRecordIconValue('👩‍💻'), '👩‍💻')

  const svgVal = formatRecordSvgIcon('rocket', 'blue')
  assert.equal(svgVal, 'icon:rocket:blue')
  assert.equal(normalizeRecordIconValue(svgVal), 'icon:rocket:blue')
  const parsedSvg = parseRecordIcon(svgVal)
  assert.equal(parsedSvg.kind, 'icon')
  if (parsedSvg.kind === 'icon') {
    assert.equal(parsedSvg.iconId, 'rocket')
    assert.equal(parsedSvg.colorId, 'blue')
  }

  const rounded = formatRecordImageIcon('https://example.com/avatar.png', 'rounded')
  assert.equal(rounded, 'img:https://example.com/avatar.png')
  assert.equal(normalizeRecordIconValue(rounded), rounded)
  assert.equal(isRecordImageIcon(rounded), true)

  const circle = formatRecordImageIcon('/api/db/file/avatar-123.webp', 'circle')
  assert.equal(circle, 'img-circle:/api/db/file/avatar-123.webp')
  assert.equal(normalizeRecordIconValue(circle), circle)
  const parsedCircle = parseRecordIcon(circle)
  assert.deepEqual(parsedCircle, {
    kind: 'image',
    url: '/api/db/file/avatar-123.webp',
    shape: 'circle',
  })

  // Unsafe schemes are rejected
  assert.equal(isSafeRecordIconUrl('javascript:alert(1)'), false)
  assert.equal(formatRecordImageIcon('javascript:alert(1)'), '')
  assert.deepEqual(parseRecordIcon('img:javascript:alert(1)'), { kind: 'empty' })
})
