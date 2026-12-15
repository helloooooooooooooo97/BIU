import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import { S3BlobDriver } from '../../../host-drivers-cloud/src/host/s3-blob.ts'
import { LocalFsBlobDriver } from '../../../host-drivers-local/src/host/blob-fs.ts'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { ChannelAttachmentStore } from './channel-attachments.ts'
import { ChannelService } from './channels.ts'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function createMockS3Client() {
  const objects = new Map<string, { body: Buffer; contentType: string }>()
  const makeNotFound = () => {
    const err = new Error('NoSuchKey') as Error & { name: string; $metadata: { httpStatusCode: number } }
    err.name = 'NoSuchKey'
    err.$metadata = { httpStatusCode: 404 }
    return err
  }
  const client = {
    async send(cmd: unknown) {
      if (cmd instanceof PutObjectCommand) {
        const raw = cmd.input.Body
        const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array)
        objects.set(cmd.input.Key!, { body, contentType: cmd.input.ContentType ?? 'application/octet-stream' })
        return {}
      }
      if (cmd instanceof GetObjectCommand) {
        const hit = objects.get(cmd.input.Key!)
        if (!hit) throw makeNotFound()
        return { Body: { transformToByteArray: async () => new Uint8Array(hit.body) }, ContentType: hit.contentType }
      }
      if (cmd instanceof HeadObjectCommand) {
        const hit = objects.get(cmd.input.Key!)
        if (!hit) throw makeNotFound()
        return { ContentLength: hit.body.length, ContentType: hit.contentType }
      }
      if (cmd instanceof DeleteObjectCommand) {
        if (!objects.delete(cmd.input.Key!)) throw makeNotFound()
        return {}
      }
      if (cmd instanceof ListObjectsV2Command) {
        const prefix = cmd.input.Prefix ?? ''
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        return { Contents: keys.map((Key) => ({ Key, Size: objects.get(Key)!.body.length })), IsTruncated: false }
      }
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    },
    destroy() {},
  } as unknown as S3Client
  return { client, objects }
}

const origEnv = {
  BIU_ONLINE: process.env.BIU_ONLINE,
  BIU_HOME: process.env.BIU_HOME,
  BIU_DATA_DIR: process.env.BIU_DATA_DIR,
}

afterEach(() => {
  for (const [k, v] of Object.entries(origEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

test('ChannelAttachmentStore routes uploads and metadata through S3BlobDriver across stateless pods with ZERO local disk writes', async () => {
  const podADir = await mkdtemp(join(tmpdir(), 'biu-ch-att-pod-a-'))
  const podBDir = await mkdtemp(join(tmpdir(), 'biu-ch-att-pod-b-'))
  const ctx = new Context()
  try {
    process.env.BIU_ONLINE = '1'
    const mock = createMockS3Client()
    const s3 = new S3BlobDriver(ctx, { bucket: 'biu-ch', prefix: 'biu/', client: mock.client })

    // Pod A uploads an image
    process.env.BIU_HOME = podADir
    delete process.env.BIU_DATA_DIR
    const podAStore = new ChannelAttachmentStore(() => false, s3)
    const saved = await podAStore.saveUpload('ch/demo:1', {
      name: 'error-shot.png',
      mime: 'image/png',
      data: TINY_PNG,
    })

    const expectedDataKey = `biu/channel-uploads/ch_demo_1/${saved.id}`
    const expectedMetaKey = `biu/channel-uploads/ch_demo_1/${saved.id}.meta.json`
    assert.equal(mock.objects.has(expectedDataKey), true, 'upload bytes must land at canonical channel-uploads/ key')
    assert.equal(mock.objects.has(expectedMetaKey), true, 'upload metadata must land at canonical .meta.json key')
    assert.deepEqual(readdirSync(podADir), [], 'Pod A local disk must remain completely untouched')

    // Pod B with a completely different BIU_HOME reads back the exact upload + metadata
    process.env.BIU_HOME = podBDir
    const podBStore = new ChannelAttachmentStore(() => false, s3)
    const loaded = await podBStore.readUpload('ch/demo:1', saved.id)
    assert.ok(loaded)
    assert.equal(loaded.name, 'error-shot.png')
    assert.equal(loaded.mime, 'image/png')
    assert.deepEqual(Buffer.from(loaded.data), TINY_PNG)
    assert.equal(await podBStore.uploadFilePath('ch/demo:1', saved.id), null, 'cloud distributed upload must not expose local path')
    assert.deepEqual(readdirSync(podBDir), [], 'Pod B local disk must remain completely untouched')
  } finally {
    await ctx.fiber.dispose()
    await rm(podADir, { recursive: true, force: true })
    await rm(podBDir, { recursive: true, force: true })
  }
})

test('ChannelAttachmentStore refuses local disk fallback in cloud mode when BlobStorePort is missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-ch-att-cloud-failclosed-'))
  try {
    process.env.BIU_ONLINE = '1'
    process.env.BIU_HOME = dir
    delete process.env.BIU_DATA_DIR

    const store = new ChannelAttachmentStore(() => false, () => undefined)
    await assert.rejects(
      () => store.saveUpload('ch_1', { name: 'note.txt', mime: 'text/plain', data: Buffer.from('hello') }),
      /BlobStorePort is required for channel uploads in cloud mode/,
    )
    assert.deepEqual(readdirSync(dir), [], 'cloud mode without BlobStorePort must write zero files to local disk')
    assert.equal(await store.readUpload('ch_1', 'missing.txt'), null)
    assert.equal(await store.uploadFilePath('ch_1', 'missing.txt'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ChannelAttachmentStore works with LocalFsBlobDriver using matching channel-uploads layout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-ch-att-local-'))
  const ctx = new Context()
  try {
    delete process.env.BIU_ONLINE
    process.env.BIU_HOME = dir
    delete process.env.BIU_DATA_DIR

    const localBlob = new LocalFsBlobDriver(ctx)
    const store = new ChannelAttachmentStore(() => false, localBlob)
    const saved = await store.saveUpload('ch_local', {
      name: 'diagram.png',
      mime: 'image/png',
      data: TINY_PNG,
    })

    const expectedPath = join(dir, '.biu', 'channel-uploads', 'ch_local', saved.id)
    assert.equal(existsSync(expectedPath), true)
    assert.equal(existsSync(`${expectedPath}.meta.json`), true)
    assert.equal(await store.uploadFilePath('ch_local', saved.id), expectedPath)

    const loaded = await store.readUpload('ch_local', saved.id)
    assert.ok(loaded)
    assert.equal(loaded.name, 'diagram.png')
    assert.equal(loaded.mime, 'image/png')
    assert.deepEqual(Buffer.from(loaded.data), TINY_PNG)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('ChannelService wires mounted ctx.blob into ChannelAttachmentStore for saveUpload and readUpload', async () => {
  const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
  const ctx = new Context()
  const mock = createMockS3Client()
  const s3 = new S3BlobDriver(ctx, { bucket: 'biu-ch-svc', prefix: 'biu/', client: mock.client })
  const service = new ChannelService(
    ctx,
    () => ({ async chat() { return { content: '', toolCalls: [] } } }),
    { sqlDriver },
  )
  try {
    const ch = await service.createChannelAsync({ name: 'blob-wired' })
    const saved = await service.saveUpload(ch.channel.id, {
      name: 'wire.png',
      mime: 'image/png',
      data: TINY_PNG,
    })
    assert.equal(mock.objects.has(`biu/channel-uploads/${ch.channel.id}/${saved.id}`), true)
    assert.equal(mock.objects.has(`biu/channel-uploads/${ch.channel.id}/${saved.id}.meta.json`), true)

    const loaded = await service.readUpload(ch.channel.id, saved.id)
    assert.ok(loaded)
    assert.equal(loaded.name, 'wire.png')
    assert.deepEqual(Buffer.from(loaded.data), TINY_PNG)
    assert.equal(s3.isDistributed, true)
  } finally {
    service.dispose()
    await ctx.fiber.dispose()
    await sqlDriver.close()
  }
})
