// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { createTestIO, startMockHost, type MockHost } from './test-utils/mock-host.ts'

let host: MockHost
let home: string

beforeAll(async () => {
  host = await startMockHost()
  home = mkdtempSync(join(tmpdir(), 'biu-cli-db-'))
})

afterAll(async () => {
  await host.close()
  rmSync(home, { recursive: true, force: true })
})

beforeEach(() => {
  host.requests.length = 0
})

async function cli(argv: string[], stdin?: string) {
  const io = createTestIO({ homeDir: home, env: { BIU_HOST_URL: host.url }, stdin })
  const code = await run(argv, io)
  return { code, out: io.out(), err: io.err() }
}

describe('biu ls', () => {
  it('maps flags onto GET /api/db/list and prints a table', async () => {
    const res = await cli(['ls', 'pages', '-q', 'hello', '--limit', '2', '--offset', '0', '--tag', 'tag-10', '--sort', 'title', '--dir', 'desc'])
    expect(res.code).toBe(0)
    const req = host.find('GET', '/api/db/list')[0]!
    expect(req.query).toMatchObject({ path: '/pages', q: 'hello', limit: '2', offset: '0', sort: 'title', dir: 'desc', includeSchema: '0' })
    expect(JSON.parse(req.query.filter!)).toEqual({ tag: 'tag-10' })
    expect(res.out).toContain('PATH')
    expect(res.out).toContain('/pages/p1')
    expect(res.out).toContain('First page')
    expect(res.out).toContain('2m ago')
    expect(res.err).toContain('showing 1-2 of 5')
  })

  it('defaults to / without a limit and supports --json', async () => {
    const res = await cli(['ls', '--json'])
    expect(res.code).toBe(0)
    const req = host.find('GET', '/api/db/list')[0]!
    expect(req.query.path).toBe('/')
    expect(req.query.limit).toBeUndefined()
    expect(JSON.parse(res.out)).toMatchObject({ total: 5, items: [{ id: 'p1' }, { id: 'p2' }] })
  })

  it('merges --filter JSON and validates --dir', async () => {
    await cli(['ls', '/tasks', '--filter', '{"status":"todo"}', '-t', 'tag-2'])
    expect(JSON.parse(host.find('GET', '/api/db/list')[0]!.query.filter!)).toEqual({ status: 'todo', tag: 'tag-2' })
    const bad = await cli(['ls', '/tasks', '--dir', 'up'])
    expect(bad.code).toBe(2)
    expect(bad.err).toContain('--dir must be asc or desc')
  })
})

describe('biu stat / read', () => {
  it('stat summarizes schema fields', async () => {
    const res = await cli(['stat', '/pages'])
    expect(res.code).toBe(0)
    expect(host.find('GET', '/api/db/stat')[0]!.query.path).toBe('/pages')
    expect(res.out).toContain('2 fields: title, tag')
    expect(res.out).toContain('Pages')
  })

  it('read prints record fields or raw JSON', async () => {
    const res = await cli(['read', 'biu://pages/p1'])
    expect(host.find('GET', '/api/db/read')[0]!.query.path).toBe('/pages/p1')
    expect(res.out).toContain('/pages/p1')
    expect(res.out).toMatch(/status\s+draft/)
    const json = await cli(['read', '/pages/p1', '--json'])
    expect(JSON.parse(json.out)).toMatchObject({ kind: 'record', value: { title: 'First page' } })
    const missing = await cli(['read'])
    expect(missing.code).toBe(2)
    expect(missing.err).toContain('missing <path>')
  })
})

describe('biu content', () => {
  it('prints the markdown body (and --raw verbatim)', async () => {
    const res = await cli(['content', '/pages/p1'])
    expect(host.find('GET', '/api/db/content')[0]!.query.path).toBe('/pages/p1')
    expect(res.out).toBe('# Hello\n\nBody text\n')
    const raw = await cli(['content', '/pages/p1', '--raw'])
    expect(raw.out).toBe('# Hello\n\nBody text')
  })

  it('overwrites the body from --set, --file and --stdin', async () => {
    const set = await cli(['content', '/pages/p1', '--set', '# New'])
    expect(set.code).toBe(0)
    expect(host.find('POST', '/api/db/content')[0]!.body).toEqual({ path: '/pages/p1', value: '# New' })
    expect(set.out).toContain('wrote 5 chars to /pages/p1 (v4)')

    const file = join(home, 'body.md')
    writeFileSync(file, 'from file\n')
    await cli(['content', '/pages/p1', '--file', file])
    expect(host.find('POST', '/api/db/content')[1]!.body).toEqual({ path: '/pages/p1', value: 'from file\n' })

    const piped = await cli(['content', '/pages/p1', '--stdin', '--json'], 'from stdin')
    expect(host.find('POST', '/api/db/content')[2]!.body).toEqual({ path: '/pages/p1', value: 'from stdin' })
    expect(JSON.parse(piped.out)).toMatchObject({ ok: true, version: 4 })
  })
})

describe('biu create / update / delete / action', () => {
  it('create sends one record with title, fields, tags and body', async () => {
    const res = await cli(
      ['create', 'pages', '--title', 'Plan', '--set', 'priority=1', '--data', '{"status":"draft"}', '--tag', 'tag-10', '--stdin'],
      '# Body',
    )
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/db/create')[0]!.body).toEqual({
      path: '/pages',
      records: [{ status: 'draft', priority: 1, title: 'Plan', content: '# Body', tag: { tags: ['tag-10'] } }],
    })
    expect(res.out.trim()).toBe('/pages/new-1')
    const bad = await cli(['create', '/pages/p1'])
    expect(bad.code).toBe(2)
  })

  it('create merges --tag into a --set tag object', async () => {
    await cli(['create', '/pages', '--set', 'tag={"tags":["tag-1"],"values":{"tag-1":{"+":3}}}', '--tag', 'tag-2'])
    expect(host.find('POST', '/api/db/create')[0]!.body).toEqual({
      path: '/pages',
      records: [{ tag: { tags: ['tag-1', 'tag-2'], values: { 'tag-1': { '+': 3 } } } }],
    })
  })

  it('update posts a field patch as content', async () => {
    const res = await cli(['update', '/pages/p1', '--set', 'status=done', '--tag', 'tag-3'])
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/db/update')[0]!.body).toEqual({ path: '/pages/p1', content: { status: 'done', tag: { tags: ['tag-3'] } } })
    expect(res.out).toContain('updated /pages/p1')
    const empty = await cli(['update', '/pages/p1'])
    expect(empty.code).toBe(2)
    expect(empty.err).toContain('nothing to update')
  })

  it('delete / rm posts to /api/db/delete', async () => {
    expect((await cli(['rm', '/pages/p1'])).out).toContain('deleted /pages/p1')
    await cli(['delete', '/pages/p2', '--purge'])
    expect(host.find('POST', '/api/db/delete').map((req) => req.body)).toEqual([
      { path: '/pages/p1' },
      { path: '/pages/p2', purge: true },
    ])
  })

  it('action posts path/action/args', async () => {
    const res = await cli(['action', '/agents/a1', 'compact', '--set', 'text=summary', '--json'])
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/db/action')[0]!.body).toEqual({ path: '/agents/a1', action: 'compact', args: { text: 'summary' } })
    expect(JSON.parse(res.out)).toMatchObject({ ok: true, action: 'compact' })
    await cli(['action', '/pages/p1', 'duplicate'])
    expect(host.find('POST', '/api/db/action')[1]!.body).toEqual({ path: '/pages/p1', action: 'duplicate' })
  })

  it('notify posts to /api/db/notices/notify and validates enum flags', async () => {
    host.route('POST /api/db/notices/notify', (req) => ({
      body: { ok: true, id: 'n-1', noticeId: 'n-1', ...(req.body as Record<string, unknown>) },
    }))
    const res = await cli([
      'notify',
      'Build passed',
      '--body',
      'All checks green',
      '--level',
      'success',
      '--channel',
      'inbox',
      '--kind',
      'task',
      '--href',
      '/pages/p1',
      '--duration',
      '5000',
      '--json',
    ])
    host.routes.clear()
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/db/notices/notify')[0]!.body).toEqual({
      title: 'Build passed',
      body: 'All checks green',
      level: 'success',
      channel: 'inbox',
      kind: 'task',
      href: '/pages/p1',
      durationMs: 5000,
    })
    expect(JSON.parse(res.out)).toMatchObject({ ok: true, noticeId: 'n-1' })

    const badLevel = await cli(['notify', 'Hi', '--level', 'loud'])
    expect(badLevel.code).toBe(2)
    expect(badLevel.err).toContain('--level must be one of')

    const badChannel = await cli(['notify', 'Hi', '--channel', 'email'])
    expect(badChannel.code).toBe(2)
    expect(badChannel.err).toContain('--channel must be one of')

    const badKind = await cli(['notify', 'Hi', '--kind', 'spam'])
    expect(badKind.code).toBe(2)
    expect(badKind.err).toContain('--kind must be one of')
  })

  it('surfaces host errors with exit code 1', async () => {
    host.route('POST /api/db/update', () => ({ status: 403, body: { error: '无权限' } }))
    const res = await cli(['update', '/pages/p1', '--set', 'a=1'])
    host.routes.clear()
    expect(res.code).toBe(1)
    expect(res.err).toContain('403')
    expect(res.err).toContain('无权限')
  })

  it('reports unreachable hosts helpfully', async () => {
    const io = createTestIO({ homeDir: home, env: { BIU_HOST_URL: 'http://127.0.0.1:1' } })
    expect(await run(['ls'], io)).toBe(1)
    expect(io.err()).toContain('cannot reach BIU host at http://127.0.0.1:1')
  })
})

describe('dispatch', () => {
  it('prints help and version, rejects unknown commands/options', async () => {
    expect((await cli(['--help'])).out).toContain('Data plane')
    expect((await cli(['--version'])).out.trim()).toMatch(/^\d+\.\d+\.\d+$/)
    const unknown = await cli(['frobnicate'])
    expect(unknown.code).toBe(2)
    expect(unknown.err).toContain('unknown command')
    const badFlag = await cli(['ls', '--wat'])
    expect(badFlag.code).toBe(2)
    expect(badFlag.err).toContain('unknown option --wat')
  })
})
