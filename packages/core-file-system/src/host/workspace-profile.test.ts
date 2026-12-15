import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asPublicProfile,
  asPublicProfileAsync,
  readWorkspaceProfile,
  readWorkspaceProfileAsync,
  writeWorkspaceProfile,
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
    assert.equal(readWorkspaceProfile().name, '')
    const saved = writeWorkspaceProfile({ name: '  蓝团  ', avatar: '' })
    assert.equal(saved.name, '蓝团')
    assert.equal(saved.theme, 'light')
    assert.equal(asPublicProfile(saved).displayName, '蓝团')
    assert.equal(writeWorkspaceProfile({ theme: 'dark' }).theme, 'dark')
    assert.equal(readWorkspaceProfile().name, '蓝团')
    assert.equal(asPublicProfile().theme, 'dark')
    assert.deepEqual(asPublicProfile().pagePrefs, {
      wide: false,
      outlineExpand: true,
      outlinePin: false,
      navPin: false,
      bodySize: 'md',
      bodyGap: 'md',
    })
    assert.equal(writeWorkspaceProfile({ pagePrefs: { wide: true, bodySize: 'lg' } }).pagePrefs.wide, true)
    assert.equal(readWorkspaceProfile().pagePrefs.bodySize, 'lg')
    assert.equal(writeWorkspaceProfile({ theme: 'light' }).pagePrefs.wide, true)
    assert.equal(writeWorkspaceProfile({ pagePrefs: { navPin: true } }).pagePrefs.navPin, true)
    assert.equal(writeWorkspaceProfile({ pagePrefs: { wide: false } }).pagePrefs.navPin, true)
    assert.equal((asPublicProfile().pagePrefs as { navPin?: boolean }).navPin, true)
    assert.throws(() => writeWorkspaceProfile({ avatar: `data:image/jpeg;base64,${'a'.repeat(240_001)}` }))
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
    assert.equal(readWorkspaceProfile().name, '')
    assert.equal(readWorkspaceProfile().theme, 'light')
    assert.equal((await readWorkspaceProfileAsync()).name, '')
    assert.equal(asPublicProfile().name, '')
    assert.equal(asPublicProfile().displayName, '用户')
    assert.equal((await asPublicProfileAsync()).name, '')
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
    assert.throws(() => writeWorkspaceProfile({ name: 'ShouldFail' }), /Cloud mode/)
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
