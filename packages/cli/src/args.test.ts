// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { ArgError, flagInt, flagList, flagString, parseArgs, parseJsonObjectFlag, parseSetPairs, parseSetValue } from './args.ts'

describe('parseArgs', () => {
  it('parses positionals, long/short flags, inline values and repeatables', () => {
    const args = parseArgs(['ls', '/pages', '--query', 'hello', '-n', '5', '--tag=tag-1', '-t', 'tag-2', '--json'])
    expect(args.positionals).toEqual(['ls', '/pages'])
    expect(flagString(args, 'query')).toBe('hello')
    expect(flagInt(args, 'limit')).toBe(5)
    expect(flagList(args, 'tag')).toEqual(['tag-1', 'tag-2'])
    expect(args.flags.json).toBe(true)
    expect(args.unknown).toEqual([])
  })

  it('treats -p as an optional-value flag', () => {
    expect(flagString(parseArgs(['-p', 'summarize this']), 'print')).toBe('summarize this')
    expect(flagString(parseArgs(['-p', '--output-format', 'json']), 'print')).toBe('')
    expect(flagString(parseArgs(['-p']), 'print')).toBe('')
    const joined = parseArgs(['-p', 'hello', 'world', '-o', 'stream-json'])
    expect(flagString(joined, 'print')).toBe('hello')
    expect(joined.positionals).toEqual(['world'])
    expect(flagString(joined, 'output-format')).toBe('stream-json')
  })

  it('supports --no-<bool>, -- terminator, negative numbers and unknown flags', () => {
    const args = parseArgs(['--no-json', 'action', '/x', 'run', '--', '--set', '-1', '--bogus'])
    expect(args.flags.json).toBe(false)
    expect(args.positionals).toEqual(['action', '/x', 'run', '--set', '-1', '--bogus'])
    expect(parseArgs(['--bogus', 'x']).unknown).toEqual(['--bogus'])
    expect(parseArgs(['read', '-5']).positionals).toEqual(['read', '-5'])
  })

  it('throws when a value flag has no value', () => {
    expect(() => parseArgs(['--host'])).toThrow(ArgError)
  })

  it('rejects invalid integers', () => {
    expect(() => flagInt(parseArgs(['--limit', 'abc']), 'limit')).toThrow(/non-negative integer/)
  })
})

describe('value helpers', () => {
  it('decodes JSON-looking --set values and keeps text otherwise', () => {
    expect(parseSetValue('42')).toBe(42)
    expect(parseSetValue('true')).toBe(true)
    expect(parseSetValue('null')).toBe(null)
    expect(parseSetValue('{"a":1}')).toEqual({ a: 1 })
    expect(parseSetValue('[1,2]')).toEqual([1, 2])
    expect(parseSetValue('hello world')).toBe('hello world')
    expect(parseSetValue('{broken')).toBe('{broken')
    expect(parseSetPairs(['title=Hi', 'count=3', 'expr=a=b'])).toEqual({ title: 'Hi', count: 3, expr: 'a=b' })
    expect(() => parseSetPairs(['novalue'])).toThrow(ArgError)
  })

  it('validates --data objects', () => {
    expect(parseJsonObjectFlag('{"x":1}', 'data')).toEqual({ x: 1 })
    expect(parseJsonObjectFlag(undefined, 'data')).toEqual({})
    expect(() => parseJsonObjectFlag('[1]', 'data')).toThrow(/JSON object/)
    expect(() => parseJsonObjectFlag('{', 'data')).toThrow(/valid JSON/)
  })
})
