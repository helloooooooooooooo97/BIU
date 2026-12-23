import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { SessionEvent } from '@biu/types/session'
import {
  rewriteUrlsInText,
  safeArchiveAssetName,
  sanitizePickTags,
  sanitizeSecretText,
  sanitizeSessionConfig,
  sanitizeSessionEventsForExport,
  sanitizeSessionProjectHint,
} from './export-sanitize.ts'

test('S2: sanitizeSecretText redacts tokens, vendor API keys, PEM keys, env assignments, and signed URLs', () => {
  const fakeOpenAi = ['sk', 'proj', 'abcdef1234567890abcdef1234567890'].join('-')
  const fakeAnthropic = ['sk', 'ant', 'api03', 'abcdef1234567890abcdef'].join('-')
  const fakeGoogle = ['AIza', 'SyA1234567890abcdefGHIJKLMNOP'].join('')
  const fakeGh = ['ghp', '1234567890abcdefghij1234567890'].join('_')
  const fakeGhPat = ['github', 'pat', '1234567890abcdefghij123456'].join('_')
  const fakeSlack = ['xoxb', '123456789012', '123456789012', 'abcdefghijklmnop'].join('-')
  const fakeAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('')
  const input = [
    'BIU_TOKEN=biu_live_supersecret123',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
    `openai=${fakeOpenAi}`,
    `anthropic=${fakeAnthropic}`,
    `google=${fakeGoogle}`,
    `github=${fakeGh}`,
    `github2=${fakeGhPat}`,
    `slack=${fakeSlack}`,
    `aws=${fakeAws}`,
    'OPENAI_API_KEY="my-secret-val"',
    'url=https://host/api/db/file/a.png?sig=deadbeef12345&token=xyz999',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQE...\n-----END RSA PRIVATE KEY-----',
  ].join('\n')

  const output = sanitizeSecretText(input)
  for (const leaked of [
    'biu_live_supersecret123',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    fakeOpenAi,
    fakeAnthropic,
    fakeGoogle,
    fakeGh,
    fakeGhPat,
    fakeSlack,
    fakeAws,
    'my-secret-val',
    'deadbeef12345',
    'xyz999',
    'MIIEowIBAAKCAQE',
  ]) {
    assert.equal(output.includes(leaked), false, `expected secret to be redacted: ${leaked}`)
  }
  assert.match(output, /\[REDACTED\]/)
  assert.match(output, /\[REDACTED PRIVATE KEY\]/)
})

test('S1 & S3: sanitizeSessionConfig and sanitizeSessionProjectHint strip acp.env, remoteSessionId, inspector, dependsOn, and host paths', () => {
  const clean = sanitizeSessionConfig({
    title: 'My Agent',
    runtime: 'acp',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    systemPrompt: 'Use BIU_TOKEN=secret_xyz carefully',
    acp: {
      preset: 'claude-code',
      command: '/Users/alice/.local/bin/claude',
      args: ['--api-key', 'sk-1234567890abcdefghij', '--acp'],
      env: { OPENAI_API_KEY: 'sk-secret-env-value', BIU_TOKEN: 'tok_secret' },
      remoteSessionId: 'remote-123',
      syncedEventSeq: 42,
      model: 'claude-opus-4',
    },
    acpRemoteSessions: { claude: { sessionId: 'remote-123', syncedEventSeq: 42 } },
    inspector: { tab: '/database/pages', opened: ['a'] },
    dependsOn: ['ag_parent'],
    handoffTriggeredFrom: { ag_parent: 1700000000000 },
  })

  assert.equal(clean.title, 'My Agent')
  assert.equal((clean.acp as Record<string, unknown>).command, 'claude')
  assert.equal((clean.acp as Record<string, unknown>).env, undefined)
  assert.equal((clean.acp as Record<string, unknown>).remoteSessionId, undefined)
  assert.equal((clean.acp as Record<string, unknown>).syncedEventSeq, undefined)
  assert.equal(clean.acpRemoteSessions, undefined)
  assert.equal(clean.inspector, undefined)
  assert.equal(clean.dependsOn, undefined)
  assert.equal(clean.handoffTriggeredFrom, undefined)
  assert.equal(JSON.stringify(clean).includes('sk-secret-env-value'), false)
  assert.equal(JSON.stringify(clean).includes('sk-1234567890abcdefghij'), false)
  assert.equal(JSON.stringify(clean).includes('secret_xyz'), false)
  assert.equal(JSON.stringify(clean).includes('/Users/alice'), false)

  const hint = sanitizeSessionProjectHint({
    name: 'biu',
    path: '/Users/alice/Desktop/biu',
    repoRoot: '/Users/alice/Desktop/biu',
    worktreeName: 'wt-1',
    branch: 'feat/export',
    boundAt: 1,
  })
  assert.deepEqual(hint, { name: 'biu', branch: 'feat/export' })
  assert.equal(JSON.stringify(hint).includes('/Users/alice'), false)
})

test('S3 & T6: sanitizeSessionEventsForExport strips liveContext, image host paths, pick host paths, trims long tool outputs preserving URLs, and redacts secrets even in raw mode', () => {
  const middleArtifactUrl = '/api/agents/ag1/artifacts/chart-9.png'
  const longDetail = `${'A'.repeat(1400)} see ${middleArtifactUrl} and key sk-1234567890abcdefghij1234 ${'B'.repeat(1400)}`
  const events: SessionEvent[] = [
    { seq: 0, ts: 1, type: 'session/open', version: 1 },
    {
      seq: 1,
      ts: 2,
      type: 'user/message',
      kind: 'wake',
      text: 'Check <pick>{"kind":"file","label":"shot.png","path":"/Users/alice/shot.png"}</pick>',
      liveContext: 'SECRET LIVE CONTEXT',
      images: [
        {
          name: 'shot.png',
          mime: 'image/png',
          url: '/api/agents/ag1/artifacts/shot.png',
          path: '/Users/alice/.biu/artifacts/ag1/shot.png',
        },
      ],
    },
    { seq: 2, ts: 3, type: 'assistant/chunk', text: 'partial chunk' },
    { seq: 3, ts: 4, type: 'tool/result', id: 't1', name: 'bash', ok: true, detail: 'partial', partial: true },
    { seq: 4, ts: 5, type: 'tool/result', id: 't1', name: 'bash', ok: true, detail: longDetail },
    { seq: 5, ts: 6, type: 'assistant/message', text: 'Done!' },
  ]

  const trimmed = sanitizeSessionEventsForExport(events, { includeRawToolOutput: false })
  assert.equal(trimmed.truncatedTools, 1)
  // Chunk and partial tool result are dropped
  assert.equal(trimmed.events.some((e) => e.type === 'assistant/chunk'), false)
  assert.equal(trimmed.events.filter((e) => e.type === 'tool/result').length, 1)

  const userEv = trimmed.events.find((e) => e.type === 'user/message')!
  assert.equal('liveContext' in userEv, false)
  assert.equal(userEv.images?.[0]?.path, undefined)
  assert.equal(userEv.text.includes('/Users/alice'), false)

  const toolEv = trimmed.events.find((e) => e.type === 'tool/result')!
  assert.equal(toolEv.detail.includes('已精简省略'), true)
  assert.equal(toolEv.detail.includes(middleArtifactUrl), true, 'artifact URL in omitted middle must be preserved')
  assert.equal(toolEv.detail.includes('sk-1234567890abcdefghij1234'), false)

  // Raw mode preserves full length but STILL redacts secrets
  const raw = sanitizeSessionEventsForExport(events, { includeRawToolOutput: true })
  assert.equal(raw.truncatedTools, 0)
  const rawToolEv = raw.events.find(
    (e): e is Extract<SessionEvent, { type: 'tool/result' }> => e.type === 'tool/result' && !e.partial,
  )!
  assert.equal(rawToolEv.detail.includes('已精简省略'), false)
  assert.equal(rawToolEv.detail.includes('sk-1234567890abcdefghij1234'), false)
  assert.equal(rawToolEv.detail.includes('[REDACTED]'), true)
})

test('safeArchiveAssetName deduplicates safely and rewriteUrlsInText replaces longest prefixes first', () => {
  const used = new Set<string>()
  assert.equal(safeArchiveAssetName('photo.png', used), 'photo.png')
  assert.equal(safeArchiveAssetName('photo.png', used), 'photo-1.png')
  assert.equal(safeArchiveAssetName('../../weird name?.png', used), 'weird_name_.png')

  assert.equal(
    sanitizePickTags('<pick>{"kind":"file","path":"/tmp/a/b.txt"}</pick>'),
    '<pick>{"kind":"file","label":"b.txt","title":"b.txt"}</pick>',
  )

  const map = new Map([
    ['/api/db/file/a.png', './assets/a.png'],
    ['assets/a.png', './assets/a.png'],
    ['/api/db/file/a.png.bak', './assets/a-bak.png'],
  ])
  assert.equal(
    rewriteUrlsInText('![1](/api/db/file/a.png.bak) ![2](/api/db/file/a.png) ![3](assets/a.png)', map),
    '![1](./assets/a-bak.png) ![2](./assets/a.png) ![3](./assets/a.png)',
  )
})
