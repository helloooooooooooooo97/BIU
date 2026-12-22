import { afterEach, describe, expect, it } from 'vitest'
import { ensureNamespaceLoaded, resetI18nForTesting, setLocalePreference } from '@biu/public-i18n'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'
import {
  formatCompactRelativeTime,
  formatFullDateTime,
  formatRelativeTime,
  formatShortDateTime,
} from './time-format.ts'

afterEach(() => {
  resetI18nForTesting()
})

describe('time-format (i18n)', () => {
  const now = new Date(2026, 4, 15, 14, 30).getTime()

  it('formats relative time in zh-CN by default', () => {
    setLocalePreference('zh-CN')
    expect(formatRelativeTime(undefined, now)).toBe('')
    expect(formatRelativeTime(0, now)).toBe('')
    expect(formatRelativeTime(new Date(2026, 4, 15, 0, 5).getTime(), now)).toBe('00:05')
    expect(formatRelativeTime(new Date(2026, 4, 15, 9, 5).getTime(), now)).toBe('09:05')
    expect(formatRelativeTime(new Date(2026, 4, 14, 23, 59).getTime(), now)).toBe('昨天')
    expect(formatRelativeTime(new Date(2026, 0, 7, 8, 0).getTime(), now)).toBe('01/07')
    expect(formatRelativeTime(new Date(2025, 11, 31, 8, 0).getTime(), now)).toBe('2025/12/31')
  })

  it('formats relative time in en-US when active locale switches or locale param is passed', () => {
    setLocalePreference('en-US')
    expect(formatRelativeTime(new Date(2026, 4, 15, 0, 5).getTime(), now)).toBe('00:05')
    expect(formatRelativeTime(new Date(2026, 4, 14, 23, 59).getTime(), now)).toBe('Yesterday')
    expect(formatRelativeTime(new Date(2026, 0, 7, 8, 0).getTime(), now)).toBe('01/07')
    expect(formatRelativeTime(new Date(2025, 11, 31, 8, 0).getTime(), now)).toBe('12/31/2025')

    // Explicit locale override works regardless of active store locale
    expect(formatRelativeTime(new Date(2026, 4, 14, 23, 59).getTime(), now, 'zh-CN')).toBe('昨天')
  })

  it('formats short date-time across locales', () => {
    setLocalePreference('zh-CN')
    expect(formatShortDateTime(undefined, now)).toBe('')
    expect(formatShortDateTime(new Date(2026, 4, 15, 9, 5).getTime(), now)).toBe('09:05')
    expect(formatShortDateTime(new Date(2026, 4, 10, 9, 5).getTime(), now)).toBe('5/10 09:05')

    setLocalePreference('en-US')
    expect(formatShortDateTime(new Date(2026, 4, 15, 0, 5).getTime(), now)).toBe('00:05')
    expect(formatShortDateTime(new Date(2026, 4, 10, 9, 5).getTime(), now)).toBe('5/10 09:05')
  })

  it('formats compact relative time boundaries in zh-CN', () => {
    setLocalePreference('zh-CN')
    const base = new Date(2026, 11, 22, 14, 30, 0).getTime()
    expect(formatCompactRelativeTime(undefined, base)).toBe('')
    expect(formatCompactRelativeTime(0, base)).toBe('')
    expect(formatCompactRelativeTime(Number.NaN, base)).toBe('')
    expect(formatCompactRelativeTime(base + 5_000, base)).toBe('刚刚')
    expect(formatCompactRelativeTime(base, base)).toBe('刚刚')
    expect(formatCompactRelativeTime(base - 59_999, base)).toBe('刚刚')
    expect(formatCompactRelativeTime(base - 60_000, base)).toBe('1分钟')
    expect(formatCompactRelativeTime(base - 5 * 60_000, base)).toBe('5分钟')
    expect(formatCompactRelativeTime(base - 59 * 60_000 - 59_999, base)).toBe('59分钟')
    expect(formatCompactRelativeTime(base - 60 * 60_000, base)).toBe('1小时')
    expect(formatCompactRelativeTime(base - 2 * 60 * 60_000, base)).toBe('2小时')
    expect(formatCompactRelativeTime(base - 23 * 60 * 60_000 - 59 * 60_000, base)).toBe('23小时')
    expect(formatCompactRelativeTime(base - 24 * 60 * 60_000, base)).toBe('1天')
    expect(formatCompactRelativeTime(base - 3 * 24 * 60 * 60_000, base)).toBe('3天')
    expect(formatCompactRelativeTime(base - 29 * 24 * 60 * 60_000 - 23 * 60 * 60_000, base)).toBe('29天')
    expect(formatCompactRelativeTime(base - 30 * 24 * 60 * 60_000, base)).toBe('11-22')
    expect(formatCompactRelativeTime(new Date(2026, 0, 7, 8, 0).getTime(), base)).toBe('01-07')
    expect(formatCompactRelativeTime(new Date(2025, 11, 31, 23, 59).getTime(), base)).toBe('2025-12-31')
  })

  it('formats compact relative time in en-US both before and after lazy locale load', async () => {
    setLocalePreference('en-US')
    const base = new Date(2026, 11, 22, 14, 30, 0).getTime()
    // Synchronous call before lazy en-US chunk finishes still returns English tokens
    expect(formatCompactRelativeTime(base - 10_000, base, 'en-US')).toBe('now')
    expect(formatCompactRelativeTime(base - 5 * 60_000, base, 'en-US')).toBe('5m')
    expect(formatCompactRelativeTime(base - 2 * 60 * 60_000, base, 'en-US')).toBe('2h')
    expect(formatCompactRelativeTime(base - 3 * 24 * 60 * 60_000, base, 'en-US')).toBe('3d')
    expect(formatCompactRelativeTime(base - 30 * 24 * 60 * 60_000, base, 'en-US')).toBe('11-22')
    expect(formatCompactRelativeTime(new Date(2025, 11, 31, 8, 0).getTime(), base, 'en-US')).toBe('2025-12-31')

    // Loaded biuUi en-US dictionary matches the exact same compact tokens
    ensureBiuUiLocales()
    await ensureNamespaceLoaded(BIU_UI_I18N_NS, 'en-US')
    expect(formatCompactRelativeTime(base - 10_000, base)).toBe('now')
    expect(formatCompactRelativeTime(base - 5 * 60_000, base)).toBe('5m')
    expect(formatCompactRelativeTime(base - 2 * 60 * 60_000, base)).toBe('2h')
    expect(formatCompactRelativeTime(base - 3 * 24 * 60 * 60_000, base)).toBe('3d')
  })

  it('formats full localized date-time for hover tooltips', () => {
    expect(formatFullDateTime(undefined)).toBe('')
    expect(formatFullDateTime(0)).toBe('')
    const sample = new Date(2026, 11, 22, 14, 5, 9).getTime()
    const zh = formatFullDateTime(sample, 'zh-CN')
    expect(zh).toContain('2026')
    expect(zh).toContain('12')
    expect(zh).toContain('22')
    expect(zh).toContain('14:05:09')
    const en = formatFullDateTime(sample, 'en-US')
    expect(en).toContain('2026')
    expect(en).toContain('14:05:09')
  })
})
