import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asPublicProfileAsync,
  readWorkspaceProfileAsync,
  writeWorkspaceProfileAsync,
} from './workspace-profile.ts'

test('workspace profile stores preferred name and rejects oversized avatars', async () => {
  const prevProfile = process.env.BIU_PROFILE
  const prevUserProfile = process.env.BIU_USER_PROFILE_PATH
  const prevOnline = process.env.BIU_ONLINE
  const dir = await mkdtemp(join(tmpdir(), 'biu-profile-'))
  try {
    delete process.env.BIU_USER_PROFILE_PATH
    delete process.env.BIU_ONLINE
    process.env.BIU_PROFILE = join(dir, 'profile.json')
    assert.equal((await readWorkspaceProfileAsync()).name, '')
    const saved = await writeWorkspaceProfileAsync({ name: '  蓝团  ', avatar: '' })
    assert.equal(saved.name, '蓝团')
    assert.equal(saved.theme, 'light')
    assert.equal((await asPublicProfileAsync(saved)).displayName, '蓝团')
    assert.equal((await writeWorkspaceProfileAsync({ theme: 'dark' })).theme, 'dark')
    assert.equal((await readWorkspaceProfileAsync()).name, '蓝团')
    assert.equal((await asPublicProfileAsync()).theme, 'dark')
    assert.deepEqual((await asPublicProfileAsync()).pagePrefs, {
      wide: false,
      outlineExpand: true,
      outlinePin: false,
      navPin: false,
      bodySize: 'md',
      bodyGap: 'md',
    })
    assert.equal((await writeWorkspaceProfileAsync({ pagePrefs: { wide: true, bodySize: 'lg' } })).pagePrefs.wide, true)
    assert.equal((await readWorkspaceProfileAsync()).pagePrefs.bodySize, 'lg')
    assert.equal((await writeWorkspaceProfileAsync({ theme: 'light' })).pagePrefs.wide, true)
    assert.equal((await writeWorkspaceProfileAsync({ pagePrefs: { navPin: true } })).pagePrefs.navPin, true)
    assert.equal((await writeWorkspaceProfileAsync({ pagePrefs: { wide: false } })).pagePrefs.navPin, true)
    assert.equal(((await asPublicProfileAsync()).pagePrefs as { navPin?: boolean }).navPin, true)
    await assert.rejects(() => writeWorkspaceProfileAsync({ avatar: `data:image/jpeg;base64,${'a'.repeat(240_001)}` }))
    const leftovers = (await readdir(dir)).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevUserProfile === undefined) delete process.env.BIU_USER_PROFILE_PATH
    else process.env.BIU_USER_PROFILE_PATH = prevUserProfile
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(dir, { recursive: true, force: true })
  }
})

test('workspace profile performs zero local disk reads or writes in cloud mode', async () => {
  const prevProfile = process.env.BIU_PROFILE
  const prevUserProfile = process.env.BIU_USER_PROFILE_PATH
  const prevOnline = process.env.BIU_ONLINE
  const prevHome = process.env.BIU_HOME
  const dir = await mkdtemp(join(tmpdir(), 'biu-profile-cloud-'))
  const existingProfileFile = join(dir, 'pod-local-profile.json')
  const freshHome = join(dir, 'fresh-home')
  try {
    writeFileSync(
      existingProfileFile,
      JSON.stringify({ name: 'PodLeak', theme: 'dark', accent: 'red', pagePrefs: { wide: true } }),
    )
    process.env.BIU_PROFILE = 'cloud-api'
    process.env.BIU_USER_PROFILE_PATH = existingProfileFile
    process.env.BIU_HOME = freshHome

    // Reads must ignore pod-local profile.json and return clean defaults in memory
    assert.equal((await readWorkspaceProfileAsync()).name, '')
    assert.equal((await readWorkspaceProfileAsync()).theme, 'light')
    assert.equal((await asPublicProfileAsync()).name, '')
    assert.equal((await asPublicProfileAsync()).displayName, '用户')
    assert.equal((await asPublicProfileAsync()).theme, 'light')

    // Explicit in-memory profile formatting still works without touching disk
    const formatted = await asPublicProfileAsync({
      name: 'Cloud User',
      avatar: '',
      theme: 'dark',
      accent: 'purple',
      pagePrefs: { wide: true, outlineExpand: true, outlinePin: false, navPin: false, bodySize: 'md', bodyGap: 'md' },
    })
    assert.equal(formatted.displayName, 'Cloud User')
    assert.equal(formatted.theme, 'dark')

    // Writes must refuse and never create/overwrite pod-local profile.json or .biu
    const targetFile = join(dir, 'must-not-be-created.json')
    process.env.BIU_USER_PROFILE_PATH = targetFile
    await assert.rejects(() => writeWorkspaceProfileAsync({ name: 'ShouldFail' }), /Cloud mode/)
    assert.equal(existsSync(targetFile), false)
    assert.equal(existsSync(freshHome), false)
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevUserProfile === undefined) delete process.env.BIU_USER_PROFILE_PATH
    else process.env.BIU_USER_PROFILE_PATH = prevUserProfile
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    await rm(dir, { recursive: true, force: true })
  }
})
