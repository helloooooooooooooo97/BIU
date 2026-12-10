import { test } from 'vitest'
import assert from 'node:assert/strict'
import { runWithPromptLocale } from '@biu/host-runtime/data-paths'
import { posixShellArgv, posixShellBin, hostShellKind, describeHostRuntime } from './posix-shell.ts'

test('unix uses /bin/sh -c', () => {
  assert.equal(posixShellBin('darwin'), '/bin/sh')
  assert.deepEqual(posixShellArgv('echo hi', 'linux'), ['/bin/sh', '-c', 'echo hi'])
  assert.equal(hostShellKind('darwin'), 'sh')
  assert.match(describeHostRuntime('darwin'), /macOS/)
})

test('windows without git bash uses cmd /c', () => {
  const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
  assert.equal(posixShellBin('win32', env), 'C:\\Windows\\System32\\cmd.exe')
  assert.deepEqual(posixShellArgv('echo hi', 'win32', env), [
    'C:\\Windows\\System32\\cmd.exe',
    '/d',
    '/s',
    '/c',
    'echo hi',
  ])
  assert.equal(hostShellKind('win32', env), 'cmd')
  assert.match(describeHostRuntime('win32', env), /cmd\.exe/)
})

test('describeHostRuntime renders English guidance for en-US locale and scoped prompt locale', () => {
  const macEn = describeHostRuntime('darwin', process.env, 'en-US')
  assert.match(macEn, /Current host is running on macOS/)
  assert.doesNotMatch(macEn, /[\u4e00-\u9fff]/)

  const scopedLinuxEn = runWithPromptLocale('en-US', () => describeHostRuntime('linux', process.env))
  assert.match(scopedLinuxEn, /Current host is running on Linux/)
  assert.doesNotMatch(scopedLinuxEn, /[\u4e00-\u9fff]/)

  const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
  const cmdEn = describeHostRuntime('win32', env, 'en-US')
  assert.match(cmdEn, /falls back to cmd\.exe \/c/)
  assert.doesNotMatch(cmdEn, /[\u4e00-\u9fff]/)
})
