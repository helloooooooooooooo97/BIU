import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  artifactMime,
  artifactsDir,
  extractImagePathCandidates,
  findRecentImageFiles,
  ingestSessionImages,
  isVisionArtifactUrl,
  MAX_DROPPED_FILE_BYTES,
  parseArtifactUrl,
  persistDroppedFile,
  persistPastedImages,
  pastedImagePickText,
  readArtifactFile,
  resolveArtifactFile,
  withPastedImagePicks,
} from './artifacts.ts'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('extractImagePathCandidates finds relative and absolute image paths', () => {
  const text = 'saved shot.png\nalso ./shots/a.jpg and /tmp/out.webp done public/favicon.svg'
  assert.deepEqual(extractImagePathCandidates(text), ['shot.png', './shots/a.jpg', '/tmp/out.webp'])
})

test('ingestSessionImages copies workspace images into .biu/artifacts', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-art-'))
  const workspace = join(baseDir, 'ws')
  await mkdir(join(workspace, 'shots'), { recursive: true })
  await writeFile(join(workspace, 'shots', 'demo.png'), TINY_PNG)

  const artifacts = await ingestSessionImages({
    sessionId: 'sess-1',
    candidates: ['shots/demo.png', '../escape.png', 'missing.png'],
    workspaceRoot: workspace,
    baseDir,
  })
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0]?.name, 'demo.png')
  assert.equal(artifacts[0]?.mime, 'image/png')
  assert.equal(artifacts[0]?.url, '/api/agents/sess-1/artifacts/demo.png')

  const file = await readArtifactFile('sess-1', 'demo.png', baseDir)
  assert.ok(file)
  assert.equal(file.mime, 'image/png')
  assert.deepEqual(file.data, TINY_PNG)
})

test('ingestSessionImages skips svg bytes even when the file is named png', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-art-svg-'))
  const workspace = join(baseDir, 'ws')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, 'logo.png'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))

  const artifacts = await ingestSessionImages({
    sessionId: 'sess-svg',
    candidates: ['logo.png'],
    workspaceRoot: workspace,
    baseDir,
  })
  assert.equal(artifacts.length, 0)
})

test('ingestSessionImages accepts absolute paths outside workspace', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'cordis-art-abs-'))
  const workspace = join(baseDir, 'ws')
  const outside = join(baseDir, 'outside.png')
  await mkdir(workspace, { recursive: true })
  await writeFile(outside, TINY_PNG)

  const artifacts = await ingestSessionImages({
    sessionId: 'sess-abs',
    candidates: [outside],
    workspaceRoot: workspace,
    baseDir,
  })
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0]?.name, 'outside.png')
  const file = await readArtifactFile('sess-abs', 'outside.png', baseDir)
  assert.deepEqual(file?.data, TINY_PNG)
})

test('findRecentImageFiles picks up newly written workspace images and skips .local-data', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'cordis-art-recent-'))
  const since = Date.now() - 1000
  await writeFile(join(workspace, 'fresh.png'), TINY_PNG)
  await mkdir(join(workspace, '.local-data', '.biu', 'artifacts', 'sess-1'), { recursive: true })
  await writeFile(join(workspace, '.local-data', 'ignored-top.png'), TINY_PNG)
  await writeFile(join(workspace, '.local-data', '.biu', 'artifacts', 'sess-1', 'image-3.png'), TINY_PNG)
  const found = await findRecentImageFiles(workspace, since)
  assert.ok(found.some((path) => path.endsWith('fresh.png')))
  assert.equal(found.some((path) => path.includes('.local-data')), false)
})

test('ingestSessionImages skips files already inside the session artifacts directory', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'biu-art-skip-self-'))
  const baseDir = join(workspace, '.local-data')
  const sessionId = 'sess-self'
  const selfDir = artifactsDir(sessionId, baseDir)
  await mkdir(selfDir, { recursive: true })
  const existingArtifact = join(selfDir, 'image-3.png')
  await writeFile(existingArtifact, TINY_PNG)
  const freshPath = join(workspace, 'fresh.png')
  await writeFile(freshPath, TINY_PNG)

  const artifacts = await ingestSessionImages({
    sessionId,
    candidates: [
      '.local-data/.biu/artifacts/sess-self/image-3.png',
      existingArtifact,
      'fresh.png',
    ],
    workspaceRoot: workspace,
    baseDir,
  })
  assert.deepEqual(
    artifacts.map((a) => a.name),
    ['fresh.png'],
  )
})

test('persistPastedImages writes data URLs into session artifacts and names picks', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-paste-'))
  const png = TINY_PNG.toString('base64')
  const saved = await persistPastedImages(
    'sess-paste',
    [
      { name: 'shot.png', mime: 'image/png', url: `data:image/png;base64,${png}` },
      { name: 'shot.png', mime: 'image/png', url: `data:image/png;base64,${png}` },
    ],
    baseDir,
  )
  assert.equal(saved.length, 2)
  assert.equal(saved[0]?.name, 'shot.png')
  assert.equal(saved[1]?.name, 'shot-1.png')
  assert.equal(saved[0]?.url, '/api/agents/sess-paste/artifacts/shot.png')
  assert.equal(saved[1]?.url, '/api/agents/sess-paste/artifacts/shot-1.png')
  assert.equal(saved[0]?.url.startsWith('data:'), false)
  assert.ok(saved[0]?.path?.includes(`${join('artifacts', 'sess-paste')}`))
  const file = await readArtifactFile('sess-paste', 'shot.png', baseDir)
  assert.deepEqual(file?.data, TINY_PNG)
  const picks = pastedImagePickText(saved)
  assert.match(picks, /"kind":"file"/)
  assert.match(picks, /shot\.png/)
  assert.equal(withPastedImagePicks('看看', saved).startsWith('看看\n<pick>'), true)
})

test('persistDroppedFile writes bytes and rejects files over 32MB', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-drop-'))
  const saved = await persistDroppedFile(
    'sess-drop',
    { name: 'spec.pdf', mime: 'application/pdf', data: Buffer.from('hello') },
    baseDir,
  )
  assert.equal(saved.name, 'spec.pdf')
  assert.ok(saved.path.endsWith(join('artifacts', 'sess-drop', 'spec.pdf')))
  const file = await readArtifactFile('sess-drop', 'spec.pdf', baseDir)
  assert.equal(file?.data.toString(), 'hello')
  assert.equal(MAX_DROPPED_FILE_BYTES, 32 * 1024 * 1024)
  const oversized = { byteLength: MAX_DROPPED_FILE_BYTES + 1 } as Buffer
  await assert.rejects(
    () => persistDroppedFile('sess-drop', { name: 'huge.bin', data: oversized }, baseDir),
    /file too large/,
  )
})

test('persistPastedImages rejects non data URLs', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-paste-bad-'))
  await assert.rejects(
    () => persistPastedImages('sess-bad', [{ name: 'a.png', mime: 'image/png', url: '/tmp/a.png' }], baseDir),
    /data URL/,
  )
})

test('resolveArtifactFile rejects path traversal', () => {
  assert.equal(resolveArtifactFile('s1', '../x.png'), null)
  assert.equal(resolveArtifactFile('s1', 'a/b.png'), null)
  assert.equal(resolveArtifactFile('../escape', 'ok.png'), null)
  assert.equal(resolveArtifactFile('s1', 'ok.png')?.endsWith('ok.png'), true)
})

test('ingestSessionImages, persistPastedImages, persistDroppedFile, and readArtifactFile route through BlobStorePort when supplied', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-art-blob-'))
  const workspace = join(baseDir, 'ws')
  await mkdir(join(workspace, 'shots'), { recursive: true })
  await writeFile(join(workspace, 'shots', 'demo.png'), TINY_PNG)

  const stored = new Map<string, { data: Buffer; contentType?: string }>()
  const blob: import('@biu/host-runtime/ports').BlobStorePort = {
    driver: 'mock-blob',
    async put(key, data, opts) {
      const fullKey = `${opts?.rootDir ?? ''}::${key}`
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
      stored.set(fullKey, { data: buf, contentType: opts?.contentType })
      return { key, size: buf.length, contentType: opts?.contentType }
    },
    async get(key, opts) {
      return stored.get(`${opts?.rootDir ?? ''}::${key}`)?.data ?? null
    },
    async head(key, opts) {
      const hit = stored.get(`${opts?.rootDir ?? ''}::${key}`)
      return hit ? { key, size: hit.data.length, contentType: hit.contentType } : null
    },
    async delete(key, opts) {
      return stored.delete(`${opts?.rootDir ?? ''}::${key}`)
    },
    async list(_prefix, opts) {
      const prefix = `${opts?.rootDir ?? ''}::`
      return [...stored.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))
    },
    async putCas(data) {
      const buf = Buffer.from(data)
      return { hash: 'h', name: 'h.png', size: buf.length }
    },
    async getCas() {
      return null
    },
    signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
    verifyAssetTicket: () => null,
    resolveDownloadUrl: (name) => `/api/db/file/${name}`,
  }

  const artifacts = await ingestSessionImages({
    sessionId: 'sess-blob',
    candidates: ['shots/demo.png'],
    workspaceRoot: workspace,
    baseDir,
    blob,
  })
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0]?.name, 'demo.png')
  // Read back via blob succeeds, while direct disk read finds nothing
  assert.equal(await readArtifactFile('sess-blob', 'demo.png', baseDir), null)
  const fromBlob = await readArtifactFile('sess-blob', 'demo.png', baseDir, blob)
  assert.deepEqual(fromBlob?.data, TINY_PNG)

  const png = TINY_PNG.toString('base64')
  const pasted = await persistPastedImages(
    'sess-blob',
    [{ name: 'demo.png', mime: 'image/png', url: `data:image/png;base64,${png}` }],
    baseDir,
    blob,
  )
  assert.equal(pasted[0]?.name, 'demo-1.png')
  assert.deepEqual((await readArtifactFile('sess-blob', 'demo-1.png', baseDir, blob))?.data, TINY_PNG)

  const dropped = await persistDroppedFile(
    'sess-blob',
    { name: 'note.pdf', mime: 'application/pdf', data: Buffer.from('pdf-bytes') },
    baseDir,
    blob,
  )
  assert.equal(dropped.name, 'note.pdf')
  assert.equal((await readArtifactFile('sess-blob', 'note.pdf', baseDir, blob))?.data.toString('utf8'), 'pdf-bytes')
})

test('parseArtifactUrl and isVisionArtifactUrl validate artifact image URLs safely', () => {
  assert.deepEqual(parseArtifactUrl('/api/agents/sess-1/artifacts/shot.png'), {
    sessionId: 'sess-1',
    name: 'shot.png',
  })
  assert.deepEqual(parseArtifactUrl('/api/agents/sess-1/artifacts/shot.png?asset_ticket=abc'), {
    sessionId: 'sess-1',
    name: 'shot.png',
  })
  assert.equal(parseArtifactUrl('/api/agents/sess-1/artifacts/..%2Fsecret.png'), null)
  assert.equal(parseArtifactUrl('/api/other/sess-1/artifacts/shot.png'), null)
  assert.equal(isVisionArtifactUrl('/api/agents/sess-1/artifacts/shot.png'), true)
  assert.equal(isVisionArtifactUrl('/api/agents/sess-1/artifacts/logo.svg'), false)
  assert.equal(isVisionArtifactUrl('/api/agents/sess-1/artifacts/notes.md'), false)
  assert.equal(artifactMime('notes.md'), 'text/markdown; charset=utf-8')
  assert.equal(artifactMime('data.json'), 'application/json; charset=utf-8')
})

test('D7: ingestSessionImages blocks cross-tenant absolute paths and escaping symlinks in isolated mode and outside tmpdir', async () => {
  const { symlink, rm } = await import('node:fs/promises')
  const prevProfile = process.env.BIU_PROFILE
  const baseDir = await mkdtemp(join(tmpdir(), 'biu-art-d7-'))
  const wsA = join(baseDir, 'ws-a')
  const wsVictim = join(baseDir, 'ws-victim')
  await mkdir(wsA, { recursive: true })
  await mkdir(wsVictim, { recursive: true })
  const victimPng = join(wsVictim, 'secret.png')
  await writeFile(victimPng, TINY_PNG)
  const ownPng = join(wsA, 'own.png')
  await writeFile(ownPng, TINY_PNG)
  // Relative symlink inside wsA pointing to victim's PNG
  const symlinkInWs = join(wsA, 'stolen-link.png')
  await symlink(victimPng, symlinkInWs)

  try {
    // 1. Cloud / isolated mode: reject BOTH absolute paths outside workspace (even under tmpdir!) AND escaping symlinks
    process.env.BIU_PROFILE = 'cloud-api'
    const cloudRes = await ingestSessionImages({
      sessionId: 'sess-d7-cloud',
      candidates: [victimPng, 'stolen-link.png', 'own.png'],
      workspaceRoot: wsA,
      baseDir,
    })
    assert.deepEqual(
      cloudRes.map((a) => a.name),
      ['own.png'],
      'isolated runtime must only ingest images whose realpath is inside workspaceRoot',
    )

    // 2. Desktop mode: still blocks relative symlinks escaping workspaceRoot, and blocks arbitrary paths outside tmpdir
    process.env.BIU_PROFILE = 'desktop'
    const desktopSymlinkRes = await ingestSessionImages({
      sessionId: 'sess-d7-desktop-sym',
      candidates: ['stolen-link.png'],
      workspaceRoot: wsA,
      baseDir,
    })
    assert.equal(desktopSymlinkRes.length, 0, 'relative symlink escaping workspace must be rejected even in desktop mode')

    // Arbitrary host directory outside both workspaceRoot and os.tmpdir() must be rejected in desktop mode too
    const nonTmpDir = await mkdtemp(join(process.cwd(), '.tmp-d7-test-'))
    try {
      const outsideHostPng = join(nonTmpDir, 'host-secret.png')
      await writeFile(outsideHostPng, TINY_PNG)
      const desktopHostRes = await ingestSessionImages({
        sessionId: 'sess-d7-desktop-host',
        candidates: [outsideHostPng],
        workspaceRoot: wsA,
        baseDir,
      })
      assert.equal(desktopHostRes.length, 0, 'desktop mode must not ingest arbitrary paths outside workspace and os.tmpdir()')
    } finally {
      await rm(nonTmpDir, { recursive: true, force: true })
    }
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    await rm(baseDir, { recursive: true, force: true })
  }
})

test('artifacts have multi-pod S3BlobDriver and LocalFsBlobDriver key parity with zero local disk writes on S3', async () => {
  const { rm } = await import('node:fs/promises')
  const { Context } = await import('cordis')
  const { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } = await import('@aws-sdk/client-s3')
  const { S3BlobDriver } = await import('../../../host-drivers-cloud/src/host/s3-blob.ts')
  const { LocalFsBlobDriver } = await import('../../../host-drivers-local/src/host/blob-fs.ts')

  const podABase = await mkdtemp(join(tmpdir(), 'biu-art-s3-pod-a-'))
  const podBBase = await mkdtemp(join(tmpdir(), 'biu-art-s3-pod-b-'))
  const localBase = await mkdtemp(join(tmpdir(), 'biu-art-local-'))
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
    const s3 = new S3BlobDriver(s3Ctx, { bucket: 'biu-art', prefix: 'biu/', client: mockClient as never })
    const pngDataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`

    // Pod A writes pasted & dropped artifacts to S3 using its own podABase
    const pasted = await persistPastedImages('sess-cloud-1', [{ name: 'clip.png', mime: 'image/png', url: pngDataUrl }], podABase, s3)
    const pasted2 = await persistPastedImages('sess-cloud-1', [{ name: 'clip.png', mime: 'image/png', url: pngDataUrl }], podABase, s3)
    const dropped = await persistDroppedFile('sess-cloud-1', { name: 'spec.txt', mime: 'text/plain', data: Buffer.from('hi') }, podABase, s3)

    assert.equal(pasted[0]?.name, 'clip.png')
    assert.equal(pasted2[0]?.name, 'clip-1.png', 'S3 list under artifacts/<sessionId>/ must prevent filename collision')
    assert.equal(s3Objects.has('biu/artifacts/sess-cloud-1/clip.png'), true)
    assert.equal(s3Objects.has('biu/artifacts/sess-cloud-1/clip-1.png'), true)
    assert.equal(s3Objects.has('biu/artifacts/sess-cloud-1/spec.txt'), true)
    assert.equal([...s3Objects.keys()].some((k) => k.includes('roots/')), false)

    // Pod B (different local baseDir!) reads all artifacts back from S3 cleanly; local disk remains empty
    assert.equal(await readArtifactFile('sess-cloud-1', 'clip.png', podABase), null)
    assert.deepEqual((await readArtifactFile('sess-cloud-1', 'clip.png', podBBase, s3))?.data, TINY_PNG)
    assert.deepEqual((await readArtifactFile('sess-cloud-1', 'clip-1.png', podBBase, s3))?.data, TINY_PNG)
    assert.equal((await readArtifactFile('sess-cloud-1', dropped.name, podBBase, s3))?.data.toString('utf8'), 'hi')

    // LocalFsBlobDriver parity
    const localBlob = new LocalFsBlobDriver(localCtx)
    await persistPastedImages('sess-local-1', [{ name: 'clip.png', mime: 'image/png', url: pngDataUrl }], localBase, localBlob)
    assert.deepEqual((await readArtifactFile('sess-local-1', 'clip.png', localBase, localBlob))?.data, TINY_PNG)
    assert.deepEqual((await readArtifactFile('sess-local-1', 'clip.png', localBase))?.data, TINY_PNG)
  } finally {
    await s3Ctx.fiber.dispose()
    await localCtx.fiber.dispose()
    await rm(podABase, { recursive: true, force: true })
    await rm(podBBase, { recursive: true, force: true })
    await rm(localBase, { recursive: true, force: true })
  }
})
