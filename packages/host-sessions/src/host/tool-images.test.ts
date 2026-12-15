import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { clearToolImageCache, liftToolImages, toolImageCacheStats } from './tool-images.ts'
import { artifactsDir } from './artifacts.ts'
import type { LlmMessage } from '@biu/host-llm'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`

test('liftToolImages skip leaves tool JSON as text', async () => {
  const lifted = await liftToolImages(
    [
      {
        role: 'tool',
        tool_call_id: '1',
        content: JSON.stringify({
          artifacts: [{ name: 'shot.png', mime: 'image/png', url: '/x/shot.png' }],
        }),
      },
    ],
    'sess-skip-flag',
    { skip: true },
  )
  assert.equal(typeof lifted[0]?.content, 'string')
})

test('liftToolImages turns bash artifacts into image_url blocks', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-lift-'))
  const dir = artifactsDir('sess-1', baseDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'shot.png'), TINY_PNG)

  const messages: LlmMessage[] = [
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: '1', type: 'function', function: { name: 'bash', arguments: '{}' } }],
    },
    {
      role: 'tool',
      tool_call_id: '1',
      content: JSON.stringify({
        stdout: 'wrote shot.png',
        artifacts: [{ name: 'shot.png', mime: 'image/png', url: '/api/agents/sess-1/artifacts/shot.png' }],
      }),
    },
  ]
  const lifted = await liftToolImages(messages, 'sess-1', { baseDir })
  const parts = lifted[1]?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
  assert.equal(parts[0]?.type, 'text')
  assert.equal(parts[1]?.type, 'image_url')
  assert.equal(parts[1]?.image_url?.url, DATA_URL)
})

test('liftToolImages reads web_fetch local image files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-lift-web-'))
  const path = join(dir, 'hero.png')
  await writeFile(path, TINY_PNG)
  const messages: LlmMessage[] = [
    {
      role: 'tool',
      tool_call_id: '2',
      content: JSON.stringify({
        file: { path, mime: 'image/png', bytes: TINY_PNG.length },
        text: `saved image → ${path}`,
      }),
    },
  ]
  const lifted = await liftToolImages(messages, 'sess-web')
  const parts = lifted[0]?.content as Array<{ type: string; image_url?: { url: string } }>
  assert.equal(parts[1]?.image_url?.url, DATA_URL)
})

test('liftToolImages leaves plain tool text alone', async () => {
  const messages: LlmMessage[] = [{ role: 'tool', tool_call_id: '3', content: 'pong' }]
  const lifted = await liftToolImages(messages, 'sess')
  assert.equal(lifted[0]?.content, 'pong')
})

test('liftToolImages does not lift SVG bytes even if named like a png', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-lift-svg-'))
  const dir = artifactsDir('sess-svg', baseDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'shot.png'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))

  const messages: LlmMessage[] = [
    {
      role: 'tool',
      tool_call_id: 'svg',
      content: JSON.stringify({
        artifacts: [{ name: 'shot.png', mime: 'image/png', url: '/api/agents/sess-svg/artifacts/shot.png' }],
      }),
    },
  ]
  const lifted = await liftToolImages(messages, 'sess-svg', { baseDir })
  assert.equal(lifted[0]?.content, messages[0]?.content)
})

test('liftToolImages skips svg refs and still lifts a later png', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-lift-mix-'))
  const dir = artifactsDir('sess-mix', baseDir)
  await mkdir(dir, { recursive: true })
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  for (const name of ['a.svg', 'b.svg', 'c.svg', 'd.svg', 'e.svg', 'f.svg']) {
    await writeFile(join(dir, name), svg)
  }
  await writeFile(join(dir, 'shot.png'), TINY_PNG)

  const messages: LlmMessage[] = [
    {
      role: 'tool',
      tool_call_id: 'mix',
      content: JSON.stringify({
        artifacts: [
          ...['a.svg', 'b.svg', 'c.svg', 'd.svg', 'e.svg', 'f.svg'].map((name) => ({
            name,
            mime: 'image/svg+xml',
            url: `/api/agents/sess-mix/artifacts/${name}`,
          })),
          { name: 'shot.png', mime: 'image/png', url: '/api/agents/sess-mix/artifacts/shot.png' },
        ],
      }),
    },
  ]
  const lifted = await liftToolImages(messages, 'sess-mix', { baseDir })
  const parts = lifted[0]?.content as Array<{ type: string; image_url?: { url: string } }>
  assert.equal(parts[0]?.type, 'text')
  assert.equal(parts.filter((part) => part.type === 'image_url').length, 1)
  assert.equal(parts[1]?.image_url?.url, DATA_URL)
})

test('liftToolImages ignores image paths that are only mentioned in text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-lift-skip-'))
  const path = join(dir, 'hero.png')
  await writeFile(path, TINY_PNG)
  const messages: LlmMessage[] = [
    {
      role: 'tool',
      tool_call_id: '4',
      content: JSON.stringify({
        stdout: `wrote ${path}`,
        images: ['https://cdn.example.com/hero.png'],
        text: 'page has images',
      }),
    },
  ]
  const lifted = await liftToolImages(messages, 'sess-skip')
  assert.equal(lifted[0]?.content, messages[0]?.content)
})

test('liftToolImages unwraps db_action result.channelAttachment without duplicating file', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-lift-ch-'))
  const uploadDir = join(baseDir, '.biu', 'channel-uploads', 'ch_1')
  await mkdir(uploadDir, { recursive: true })
  const filePath = join(uploadDir, 'shot_1.png')
  await writeFile(filePath, TINY_PNG)
  const messages: LlmMessage[] = [
    {
      role: 'tool',
      tool_call_id: '5',
      content: JSON.stringify({
        ok: true,
        path: '/channels/ch_1',
        result: {
          ok: true,
          channelId: 'ch_1',
          fileId: 'shot_1.png',
          name: 'image.png',
          mime: 'image/png',
          kind: 'image',
          channelAttachment: { channelId: 'ch_1', fileId: 'shot_1.png', mime: 'image/png' },
          file: { path: filePath, mime: 'image/png' },
        },
      }),
    },
  ]
  const lifted = await liftToolImages(messages, 'sess-ch', { baseDir })
  const parts = lifted[0]?.content as Array<{ type: string; image_url?: { url: string } }>
  assert.equal(parts[0]?.type, 'text')
  assert.equal(parts.filter((part) => part.type === 'image_url').length, 1)
  assert.equal(parts[1]?.image_url?.url, DATA_URL)
})

test('liftToolImages reads session artifacts, CAS/named DB assets, and channel uploads via BlobStorePort when supplied', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-lift-blob-'))
  const casName = `${'a'.repeat(64)}.png`
  const blob: import('@biu/host-runtime/ports').BlobStorePort = {
    driver: 'mock-blob',
    async put() {
      return { key: '', size: 0 }
    },
    async get(key) {
      if (key === 'shot.png' || key === 'name/doc.png' || key === 'ch_9/upload.png') return TINY_PNG
      return null
    },
    async head() {
      return null
    },
    async delete() {
      return false
    },
    async list() {
      return []
    },
    async putCas() {
      return { hash: 'a'.repeat(64), name: casName, size: TINY_PNG.length }
    },
    async getCas(name) {
      return name === casName ? TINY_PNG : null
    },
    signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
    verifyAssetTicket: () => null,
    resolveDownloadUrl: (name) => `/api/db/file/${name}`,
  }

  const messages: LlmMessage[] = [
    {
      role: 'tool',
      tool_call_id: '1',
      content: JSON.stringify({
        artifacts: [{ name: 'shot.png', mime: 'image/png', url: '/api/agents/sess-b/artifacts/shot.png' }],
      }),
    },
    {
      role: 'tool',
      tool_call_id: '2',
      content: JSON.stringify({ name: casName, mime: 'image/png' }),
    },
    {
      role: 'tool',
      tool_call_id: '3',
      content: JSON.stringify({ name: 'doc.png', mime: 'image/png' }),
    },
    {
      role: 'tool',
      tool_call_id: '4',
      content: JSON.stringify({
        channelAttachment: { channelId: 'ch_9', fileId: 'upload.png', mime: 'image/png' },
      }),
    },
  ]

  const lifted = await liftToolImages(messages, 'sess-b', { baseDir, blob })
  for (let i = 0; i < lifted.length; i += 1) {
    const parts = lifted[i]?.content as Array<{ type: string; image_url?: { url: string } }>
    assert.equal(parts[1]?.type, 'image_url')
    assert.equal(parts[1]?.image_url?.url, DATA_URL)
  }
})

test('liftToolImages hydrates user message artifact URLs from disk and drops missing or svg artifacts', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-lift-user-'))
  const dir = artifactsDir('sess-u1', baseDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'shot.png'), TINY_PNG)
  await writeFile(join(dir, 'fake.png'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))

  const messages: LlmMessage[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: '看看这张图' },
        { type: 'image_url', image_url: { url: '/api/agents/sess-u1/artifacts/shot.png' } },
        { type: 'image_url', image_url: { url: '/api/agents/sess-u1/artifacts/fake.png' } },
        { type: 'image_url', image_url: { url: '/api/agents/sess-u1/artifacts/missing.png' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: '图删了' },
        { type: 'image_url', image_url: { url: '/api/agents/sess-u1/artifacts/missing.png' } },
      ],
    },
  ]

  const lifted = await liftToolImages(messages, 'sess-u1', { baseDir })
  const firstParts = lifted[0]?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
  assert.equal(Array.isArray(firstParts), true)
  assert.equal(firstParts.length, 2)
  assert.equal(firstParts[0]?.text, '看看这张图')
  assert.equal(firstParts[1]?.image_url?.url, DATA_URL)
  // 缺失图不会把相对路径漏给 LLM，退回纯文本
  assert.equal(lifted[1]?.content, '图删了')
})

test('liftToolImages caches unchanged images by path+mtime and invalidates on overwrite', async () => {
  clearToolImageCache()
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-lift-cache-'))
  const dir = artifactsDir('sess-cache', baseDir)
  await mkdir(dir, { recursive: true })
  const imgPath = join(dir, 'shot.png')
  await writeFile(imgPath, TINY_PNG)

  const messages: LlmMessage[] = [
    {
      role: 'tool',
      tool_call_id: 'c1',
      content: JSON.stringify({
        artifacts: [{ name: 'shot.png', mime: 'image/png', url: '/api/agents/sess-cache/artifacts/shot.png' }],
      }),
    },
  ]

  const first = await liftToolImages(messages, 'sess-cache', { baseDir })
  const stats1 = toolImageCacheStats()
  assert.equal(stats1.misses, 1)
  assert.equal(stats1.hits, 0)
  assert.equal(stats1.entries, 1)

  // Second step with unchanged file must hit LRU cache without re-reading/re-encoding
  const second = await liftToolImages(messages, 'sess-cache', { baseDir })
  const stats2 = toolImageCacheStats()
  assert.equal(stats2.misses, 1)
  assert.equal(stats2.hits, 1)
  assert.deepEqual(second, first)

  // Overwrite with different size/mtime -> must invalidate cache and re-read
  const altPng = Buffer.concat([TINY_PNG, Buffer.from([0x00, 0x00, 0x00, 0x00])])
  await writeFile(imgPath, altPng)
  const third = await liftToolImages(messages, 'sess-cache', { baseDir })
  const stats3 = toolImageCacheStats()
  assert.equal(stats3.misses, 2)
  const parts = third[0]?.content as Array<{ type: string; image_url?: { url: string } }>
  assert.equal(parts[1]?.image_url?.url, `data:image/png;base64,${altPng.toString('base64')}`)
})

test('liftToolImages reads real FileSystemAssets, ChannelAttachmentStore, and session artifacts via S3BlobDriver across different pod paths and via LocalFsBlobDriver', async () => {
  clearToolImageCache()
  const { rm } = await import('node:fs/promises')
  const { Context } = await import('cordis')
  const { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } = await import('@aws-sdk/client-s3')
  const { S3BlobDriver } = await import('../../../host-drivers-cloud/src/host/s3-blob.ts')
  const { LocalFsBlobDriver } = await import('../../../host-drivers-local/src/host/blob-fs.ts')
  const { FileSystemAssets } = await import('../../../core-file-system/src/host/assets-store.ts')
  const { ChannelAttachmentStore } = await import('../../../core-channels/src/host/channel-attachments.ts')
  const { persistPastedImages } = await import('./artifacts.ts')

  const podABase = await mkdtemp(join(tmpdir(), 'biu-lift-e2e-pod-a-'))
  const podBBase = await mkdtemp(join(tmpdir(), 'biu-lift-e2e-pod-b-'))
  const localBase = await mkdtemp(join(tmpdir(), 'biu-lift-e2e-local-'))
  const prevHome = process.env.BIU_HOME
  const s3Ctx = new Context()
  const localCtx = new Context()
  const s3Objects = new Map<string, Buffer>()
  const mockClient = {
    async send(cmd: unknown) {
      if (cmd instanceof PutObjectCommand) {
        const raw = cmd.input.Body
        s3Objects.set(cmd.input.Key!, Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array))
        return {}
      }
      if (cmd instanceof GetObjectCommand) {
        const buf = s3Objects.get(cmd.input.Key!)
        if (!buf) {
          const err = new Error('NoSuchKey') as Error & { name: string; $metadata: { httpStatusCode: number } }
          err.name = 'NoSuchKey'
          err.$metadata = { httpStatusCode: 404 }
          throw err
        }
        return { Body: { transformToByteArray: async () => new Uint8Array(buf) } }
      }
      if (cmd instanceof HeadObjectCommand) {
        const buf = s3Objects.get(cmd.input.Key!)
        if (!buf) {
          const err = new Error('NotFound') as Error & { name: string; $metadata: { httpStatusCode: number } }
          err.name = 'NotFound'
          err.$metadata = { httpStatusCode: 404 }
          throw err
        }
        return { ContentLength: buf.length }
      }
      if (cmd instanceof ListObjectsV2Command) {
        const prefix = cmd.input.Prefix ?? ''
        const keys = [...s3Objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        return { Contents: keys.map((Key) => ({ Key, Size: s3Objects.get(Key)!.length })), IsTruncated: false }
      }
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    },
    destroy() {},
  }

  try {
    // 1. S3 multi-pod end-to-end parity: Pod A writes, Pod B lifts with different baseDir
    const s3 = new S3BlobDriver(s3Ctx, { bucket: 'biu-e2e', prefix: 'biu/', client: mockClient as never })
    const podAAssets = new FileSystemAssets(join(podABase, '.biu', 'assets'), s3)
    const cas = await podAAssets.write('cas.png', TINY_PNG)
    await podAAssets.writeDoc('named.png', TINY_PNG)
    const chStore = new ChannelAttachmentStore(() => false, s3)
    const chAtt = await chStore.saveUpload('ch_e2e', { name: 'upload.png', mime: 'image/png', data: TINY_PNG })
    const pasted = await persistPastedImages('sess-e2e', [{ name: 'shot.png', mime: 'image/png', url: DATA_URL }], podABase, s3)

    const s3Msgs: LlmMessage[] = [
      { role: 'tool', tool_call_id: '1', content: JSON.stringify({ name: cas.name, mime: 'image/png' }) },
      { role: 'tool', tool_call_id: '2', content: JSON.stringify({ name: 'named.png', mime: 'image/png' }) },
      { role: 'tool', tool_call_id: '3', content: JSON.stringify({ channelAttachment: { channelId: 'ch_e2e', fileId: chAtt.id, mime: 'image/png' } }) },
      { role: 'tool', tool_call_id: '4', content: JSON.stringify({ artifacts: [{ name: pasted[0]!.name, mime: 'image/png' }] }) },
    ]
    const liftedS3 = await liftToolImages(s3Msgs, 'sess-e2e', { baseDir: podBBase, blob: s3 })
    for (let i = 0; i < liftedS3.length; i += 1) {
      const p = liftedS3[i]?.content as Array<{ type: string; image_url?: { url: string } }>
      assert.equal(p[1]?.image_url?.url, DATA_URL, `S3 lift failed for message #${i + 1}`)
    }

    // 2. LocalFsBlobDriver end-to-end parity
    process.env.BIU_HOME = localBase
    const localBlob = new LocalFsBlobDriver(localCtx)
    const localAssets = new FileSystemAssets(join(localBase, '.biu', 'assets'), localBlob)
    const casLocal = await localAssets.write('cas.png', TINY_PNG)
    await localAssets.writeDoc('named.png', TINY_PNG)
    const chLocalStore = new ChannelAttachmentStore(() => false, localBlob)
    const chLocalAtt = await chLocalStore.saveUpload('ch_local', { name: 'upload.png', mime: 'image/png', data: TINY_PNG })
    const pastedLocal = await persistPastedImages('sess-local', [{ name: 'shot.png', mime: 'image/png', url: DATA_URL }], localBase, localBlob)

    const localMsgs: LlmMessage[] = [
      { role: 'tool', tool_call_id: '1', content: JSON.stringify({ name: casLocal.name, mime: 'image/png' }) },
      { role: 'tool', tool_call_id: '2', content: JSON.stringify({ name: 'named.png', mime: 'image/png' }) },
      { role: 'tool', tool_call_id: '3', content: JSON.stringify({ channelAttachment: { channelId: 'ch_local', fileId: chLocalAtt.id, mime: 'image/png' } }) },
      { role: 'tool', tool_call_id: '4', content: JSON.stringify({ artifacts: [{ name: pastedLocal[0]!.name, mime: 'image/png' }] }) },
    ]
    const liftedLocal = await liftToolImages(localMsgs, 'sess-local', { baseDir: localBase, blob: localBlob })
    for (let i = 0; i < liftedLocal.length; i += 1) {
      const p = liftedLocal[i]?.content as Array<{ type: string; image_url?: { url: string } }>
      assert.equal(p[1]?.image_url?.url, DATA_URL, `LocalFs lift failed for message #${i + 1}`)
    }
  } finally {
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    await s3Ctx.fiber.dispose()
    await localCtx.fiber.dispose()
    await rm(podABase, { recursive: true, force: true })
    await rm(podBBase, { recursive: true, force: true })
    await rm(localBase, { recursive: true, force: true })
  }
})
