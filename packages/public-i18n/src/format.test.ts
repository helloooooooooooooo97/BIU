import { describe, expect, it } from 'vitest'
import {
  flattenMessages,
  formatDateTimeIntl,
  formatNumberIntl,
  formatRelativeTimeIntl,
  formatRelativeUnitIntl,
  interpolate,
} from './index.ts'

describe('flattenMessages', () => {
  it('flattens nested dictionaries and preserves flat dot-keys', () => {
    const flat = flattenMessages({
      nav: {
        home: 'Home',
        settings: {
          title: 'Settings',
        },
      },
      'direct.key': 'Direct',
    })
    expect(flat).toEqual({
      'nav.home': 'Home',
      'nav.settings.title': 'Settings',
      'direct.key': 'Direct',
    })
  })
})

describe('interpolate', () => {
  it('replaces {key} placeholders and preserves missing keys', () => {
    expect(interpolate('Hello, {name}!', { name: 'Biu' })).toBe('Hello, Biu!')
    expect(interpolate('Items: {count}, missing: {other}', { count: 3 })).toBe(
      'Items: 3, missing: {other}',
    )
    expect(interpolate('No params here')).toBe('No params here')
  })

  it('supports ICU plural formatting in en-US and zh-CN', () => {
    const enTemplate = '{count, plural, =0 {No items} one {# item} other {# items}}'
    expect(interpolate(enTemplate, { count: 0 }, 'en-US')).toBe('No items')
    expect(interpolate(enTemplate, { count: 1 }, 'en-US')).toBe('1 item')
    expect(interpolate(enTemplate, { count: 5 }, 'en-US')).toBe('5 items')

    const nestedTemplate = '{count, plural, one {{count} file in {folder}} other {{count} files in {folder}}}'
    expect(interpolate(nestedTemplate, { count: 1, folder: 'Docs' }, 'en-US')).toBe('1 file in Docs')
    expect(interpolate(nestedTemplate, { count: 4, folder: 'Docs' }, 'en-US')).toBe('4 files in Docs')

    const zhTemplate = '{count, plural, =0 {暂无项目} other {共 {count} 个项目}}'
    expect(interpolate(zhTemplate, { count: 0 }, 'zh-CN')).toBe('暂无项目')
    expect(interpolate(zhTemplate, { count: 3 }, 'zh-CN')).toBe('共 3 个项目')
  })

  it('supports ICU select formatting', () => {
    const tpl = '{role, select, admin {Administrator} member {Member} other {Guest}}'
    expect(interpolate(tpl, { role: 'admin' }, 'en-US')).toBe('Administrator')
    expect(interpolate(tpl, { role: 'member' }, 'en-US')).toBe('Member')
    expect(interpolate(tpl, { role: 'viewer' }, 'en-US')).toBe('Guest')
  })
})

describe('Intl formatting helpers', () => {
  it('formats relative time and units for zh-CN and en-US', () => {
    const now = new Date(2026, 4, 15, 12, 0, 0).getTime()
    expect(formatRelativeUnitIntl(-1, 'day', { locale: 'zh-CN', numeric: 'auto' })).toBe('昨天')
    expect(formatRelativeUnitIntl(-1, 'day', { locale: 'en-US', numeric: 'auto' })).toBe('yesterday')

    const twoHoursAgo = now - 2 * 3600 * 1000
    expect(formatRelativeTimeIntl(twoHoursAgo, { now, locale: 'zh-CN' })).toContain('2')
    expect(formatRelativeTimeIntl(twoHoursAgo, { now, locale: 'en-US' })).toContain('2 hours ago')
    expect(formatRelativeTimeIntl(undefined, { now, locale: 'en-US' })).toBe('')
  })

  it('formats dates and numbers with locale awareness', () => {
    const dt = new Date(2026, 0, 7, 9, 5)
    expect(
      formatDateTimeIntl(dt, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, 'en-US'),
    ).toBe('09:05')
    expect(
      formatDateTimeIntl(dt, { year: 'numeric', month: '2-digit', day: '2-digit' }, 'zh-CN'),
    ).toBe('2026/01/07')
    expect(formatDateTimeIntl(null)).toBe('')

    expect(formatNumberIntl(12345.6, undefined, 'en-US')).toBe('12,345.6')
    expect(formatNumberIntl(12345.6, undefined, 'zh-CN')).toBe('12,345.6')
    expect(formatNumberIntl(Number.NaN)).toBe('')
  })
})
