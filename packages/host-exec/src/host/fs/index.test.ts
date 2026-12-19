import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import * as tools from '@biu/host-tools'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as fs from './index.ts'
import { runWithAgent } from '@biu/host-sessions/scope'

test('fs stays inside workspace', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(systemPrompt)
  const root = await mkdtemp(join(tmpdir(), 'cordis-fs-'))
  await ctx.plugin(fs, { root })
  await ctx.fs.write('a.txt', 'ok')
  assert.equal(await ctx.fs.read('a.txt'), 'ok')
  await assert.rejects(() => ctx.fs.read('../secret'), /escapes/)
})

test('bound session project path becomes tool cwd', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(systemPrompt)
  const defaultRoot = await mkdtemp(join(tmpdir(), 'cordis-ws-'))
  const projectRoot = await mkdtemp(join(tmpdir(), 'cordis-app-'))
  await writeFile(join(projectRoot, 'app.txt'), 'hello-project', 'utf8')
  await ctx.plugin(fs, { root: defaultRoot })

  const record = await ctx.sessions.create()
  await ctx.sessions.setProject(record.id, { path: projectRoot })

  await runWithAgent(record.id, async () => {
    assert.equal(await ctx.fs.read('app.txt'), 'hello-project')
    await ctx.tools.invoke('str_replace_editor', {
      command: 'str_replace',
      path: 'app.txt',
      old_str: 'hello-project',
      new_str: 'edited-by-tool',
    })
  })

  assert.equal(await (await import('node:fs/promises')).readFile(join(projectRoot, 'app.txt'), 'utf8'), 'edited-by-tool')

  runWithAgent(record.id, () => {
    const zhPrompt = ctx.systemPrompt.assemble(undefined, { locale: 'zh-CN' })
    assert.match(zhPrompt, /当前 Session 绑定 host 工作区/)
    const enPrompt = ctx.systemPrompt.assemble(undefined, { locale: 'en-US' })
    assert.match(enPrompt, /Current session is bound to host workspace/)
    assert.doesNotMatch(enPrompt, /当前 Session 绑定/)
  })
})

test('fs_read and fs_list guard context window with default truncation limits', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(systemPrompt)
  const root = await mkdtemp(join(tmpdir(), 'cordis-fs-guard-'))
  await ctx.plugin(fs, { root })

  const huge = 'a'.repeat(40 * 1024)
  await ctx.fs.write('huge.txt', huge)
  const read = (await ctx.tools.invoke('fs_read', { path: 'huge.txt' })) as string
  assert.ok(read.length < huge.length)
  assert.match(read, /truncated \d+ chars/)

  for (let i = 0; i < 6; i += 1) await ctx.fs.write(`f${i}.txt`, 'x')
  const listed = (await ctx.tools.invoke('fs_list', { path: '.', limit: 3 })) as {
    items: string[]
    total: number
    truncated: boolean
  }
  assert.equal(listed.truncated, true)
  assert.equal(listed.items.length, 3)
  assert.ok(listed.total >= 6)
})

test('cloud runtime enforces fail-closed tenant workspace isolation and blocks host path binding & symlink escape', async () => {
  const prevProfile = process.env.BIU_PROFILE
  const prevHome = process.env.BIU_HOME
  const cloudHome = await mkdtemp(join(tmpdir(), 'cordis-cloud-home-'))
  const hostSecretDir = await mkdtemp(join(tmpdir(), 'cordis-host-secret-'))
  const defaultRoot = await mkdtemp(join(tmpdir(), 'cordis-default-root-'))

  try {
    process.env.BIU_HOME = cloudHome
    await writeFile(join(hostSecretDir, 'secret.txt'), 'top-secret', 'utf8')

    const ctx = new Context()
    await ctx.plugin(tools)
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    await ctx.plugin(systemPrompt)
    await ctx.plugin(fs, { root: defaultRoot })

    // Create a session with a pre-existing raw host path before enabling cloud mode
    process.env.BIU_PROFILE = 'desktop'
    const rawHostSession = await ctx.sessions.create()
    await ctx.sessions.setProject(rawHostSession.id, { path: hostSecretDir })

    process.env.BIU_PROFILE = 'cloud-api'

    // 1. Fail-closed without tenant scope
    assert.throws(() => ctx.fs.effectiveRoot(), /workspace scope is required in cloud runtime/)

    // 2. Session with raw host path must NOT expose host path in cloud mode
    await runWithRequestWorkspace('ws-cloud-1', () =>
      runWithAccount('acc-user-1', async () => {
        await runWithAgent(rawHostSession.id, async () => {
          assert.equal(ctx.fs.sessionProjectRoot(), null)
          const effective = await realpath(ctx.fs.effectiveRoot())
          const expectedUserRoot = await realpath(join(cloudHome, 'workspaces', 'ws-cloud-1', 'users', 'acc-user-1', 'work'))
          assert.equal(effective, expectedUserRoot)

          // Writes stay inside tenant work root
          await ctx.fs.write('hello.txt', 'isolated-ok')
          assert.equal(await ctx.fs.read('/workspace/hello.txt'), 'isolated-ok')

          // Symlink pointing outside tenant root is rejected
          const escapeLink = join(expectedUserRoot, 'escape-link')
          await symlink(hostSecretDir, escapeLink)
          await assert.rejects(() => ctx.fs.read('escape-link/secret.txt'), /escapes workspace/)

          // D6(a): Dangling symlink write escape (direct, chained, and dangling parent dir) must be rejected
          const danglingTarget = join(hostSecretDir, 'pwned.txt')
          const danglingLink = join(expectedUserRoot, 'dangling-escape')
          await symlink(danglingTarget, danglingLink)
          await assert.rejects(() => ctx.fs.write('dangling-escape', 'EXPLOIT'), /escapes workspace/)
          await assert.rejects(
            () =>
              ctx.tools.invoke('str_replace_editor', {
                command: 'create',
                path: 'dangling-escape',
                file_text: 'EXPLOIT',
              }),
            /escapes workspace/,
          )
          // Chained symlink: chain-a -> dangling-escape -> hostSecretDir/pwned.txt
          await symlink('dangling-escape', join(expectedUserRoot, 'chain-a'))
          await assert.rejects(() => ctx.fs.write('chain-a', 'EXPLOIT'), /escapes workspace/)
          // Dangling directory symlink: dangling-dir -> hostSecretDir/new-subdir
          await symlink(join(hostSecretDir, 'new-subdir'), join(expectedUserRoot, 'dangling-dir'))
          await assert.rejects(() => ctx.fs.write('dangling-dir/pwned.txt', 'EXPLOIT'), /escapes workspace/)
          // Ensure nothing was created outside tenant workspace
          const { existsSync } = await import('node:fs')
          assert.equal(existsSync(danglingTarget), false)
          assert.equal(existsSync(join(hostSecretDir, 'new-subdir')), false)

          // Valid cloud subfolder binding resolves inside tenant work root
          const projDir = join(expectedUserRoot, 'my-proj')
          await mkdir(projDir, { recursive: true })
          await writeFile(join(projDir, 'readme.md'), 'cloud-proj', 'utf8')
          const cloudProjSession = await ctx.sessions.create()
          await ctx.sessions.setProject(cloudProjSession.id, { path: '/workspace/my-proj' })
          await runWithAgent(cloudProjSession.id, async () => {
            assert.equal(ctx.fs.sessionProjectRoot(), null)
            assert.equal(await realpath(ctx.fs.effectiveRoot()), await realpath(projDir))
            assert.equal(await ctx.fs.read('readme.md'), 'cloud-proj')
          })
        })
      }),
    )
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    await rm(cloudHome, { recursive: true, force: true })
    await rm(hostSecretDir, { recursive: true, force: true })
    await rm(defaultRoot, { recursive: true, force: true })
  }
})

test('fs_read, fs_write, and fs_list descriptions clarify .workspace vs host git repo root', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(systemPrompt)
  const root = await mkdtemp(join(tmpdir(), 'cordis-fs-desc-'))
  await ctx.plugin(fs, { root })

  const schemas = new Map(ctx.tools.schemas().map((s) => [s.function.name, s.function]))
  for (const name of ['fs_read', 'fs_write', 'fs_list']) {
    const desc = schemas.get(name)?.description ?? ''
    assert.match(desc, /\.workspace/, `${name} description should mention .workspace`)
    assert.match(desc, /而非宿主 git 仓库根目录/, `${name} description should distinguish from host git repo root`)
  }
})
