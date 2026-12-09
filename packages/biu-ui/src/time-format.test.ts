import { afterEach, describe, expect, it } from 'vitest'
import { resetI18nForTesting, setLocalePreference } from '@biu/public-i18n'
import { formatRelativeTime, formatShortDateTime } from './time-format.ts'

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
})
