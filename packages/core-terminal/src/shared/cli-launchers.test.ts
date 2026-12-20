import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  augmentClaudeCommandWithMcpConfig,
  augmentCliCommandWithResume,
  detectTerminalShellKind,
  findTerminalCliLauncher,
  isInstallTerminalTitle,
  resolveInteractiveCliCommand,
  resolveTerminalLaunchCommand,
  shellFileReadArg,
} from './cli-launchers.ts'

describe('cli-launchers shell quoting and Windows cmd.exe safety', () => {
  test('detectTerminalShellKind identifies cmd.exe, PowerShell, and POSIX shells', () => {
    assert.equal(detectTerminalShellKind('C:\\Windows\\System32\\cmd.exe', 'win32'), 'cmd')
    assert.equal(detectTerminalShellKind('cmd.exe', 'win32'), 'cmd')
    assert.equal(detectTerminalShellKind('powershell.exe', 'win32'), 'powershell')
    assert.equal(detectTerminalShellKind('C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'win32'), 'powershell')
    assert.equal(detectTerminalShellKind('/bin/zsh', 'darwin'), 'posix')
    assert.equal(detectTerminalShellKind('/bin/bash', 'linux'), 'posix')
    assert.equal(detectTerminalShellKind(undefined, 'darwin'), 'posix')
    assert.equal(detectTerminalShellKind(undefined, 'linux'), 'posix')
  })

  test('shellFileReadArg emits POSIX cat, PowerShell Get-Content, and returns null for cmd.exe', () => {
    assert.equal(
      shellFileReadArg('/tmp/handoff.md', { platform: 'darwin', shell: '/bin/zsh' }),
      '"$(cat "/tmp/handoff.md")"',
    )
    assert.equal(
      shellFileReadArg("C:\\Users\\O'Neil\\handoff.md", { platform: 'win32', shell: 'powershell.exe' }),
      "\"$(Get-Content -Raw 'C:\\Users\\O''Neil\\handoff.md')\"",
    )
    assert.equal(
      shellFileReadArg('C:\\Temp\\handoff.md', { platform: 'win32', shell: 'C:\\Windows\\System32\\cmd.exe' }),
      null,
    )
    assert.equal(
      shellFileReadArg('C:\\Temp\\handoff.md', { platform: 'win32', shell: 'cmd.exe' }),
      null,
    )
  })

  test('augmentCliCommandWithResume never emits PowerShell $(Get-Content ...) when target shell is cmd.exe', () => {
    const cmdOpts = {
      remoteSessionId: 'sess-123',
      handoffFilePath: 'C:\\Users\\dev\\AppData\\Local\\Temp\\handoff.md',
      platform: 'win32' as const,
      shell: 'C:\\Windows\\System32\\cmd.exe',
    }

    const agyCmd = augmentCliCommandWithResume('agy', 'agy', cmdOpts)
    assert.equal(agyCmd, 'agy --resume "sess-123"')
    assert.equal(agyCmd.includes('Get-Content'), false)

    const geminiCmd = augmentCliCommandWithResume('gemini', 'gemini', cmdOpts)
    assert.equal(geminiCmd, 'gemini --resume "sess-123"')
    assert.equal(geminiCmd.includes('Get-Content'), false)

    const codexCmd = augmentCliCommandWithResume('codex', 'codex', cmdOpts)
    assert.equal(codexCmd, 'codex resume "sess-123"')
    assert.equal(codexCmd.includes('Get-Content'), false)

    // Claude uses --append-system-prompt-file directly without shell command substitution, preserving Windows backslashes
    const claudeCmd = augmentCliCommandWithResume('claude', 'claude-code', cmdOpts)
    assert.equal(
      claudeCmd,
      'claude --resume "sess-123" --append-system-prompt-file "C:\\Users\\dev\\AppData\\Local\\Temp\\handoff.md"',
    )
    const mcpCmd = augmentClaudeCommandWithMcpConfig(
      'claude',
      'C:\\Users\\dev\\AppData\\Local\\Temp\\mcp.json',
      { platform: 'win32', shell: 'cmd.exe' },
    )
    assert.equal(mcpCmd, 'claude --mcp-config "C:\\Users\\dev\\AppData\\Local\\Temp\\mcp.json"')
  })

  test('augmentCliCommandWithResume uses PowerShell Get-Content when target shell is powershell.exe', () => {
    const psOpts = {
      remoteSessionId: 'sess-ps',
      handoffFilePath: 'C:\\Temp\\handoff.md',
      platform: 'win32' as const,
      shell: 'powershell.exe',
    }
    assert.equal(
      augmentCliCommandWithResume('agy', 'agy', psOpts),
      'agy --resume "sess-ps" -i "$(Get-Content -Raw \'C:\\Temp\\handoff.md\')"',
    )
    assert.equal(
      augmentCliCommandWithResume('gemini', 'gemini', psOpts),
      'gemini --resume "sess-ps" -i "$(Get-Content -Raw \'C:\\Temp\\handoff.md\')"',
    )
    assert.equal(
      augmentCliCommandWithResume('codex', 'codex', psOpts),
      'codex resume "sess-ps" "$(Get-Content -Raw \'C:\\Temp\\handoff.md\')"',
    )
  })

  test('isInstallTerminalTitle identifies English/Chinese install tab titles without matching normal interactive tabs', () => {
    const gemini = findTerminalCliLauncher('gemini')!
    const claude = findTerminalCliLauncher('claude-code')!
    assert.equal(isInstallTerminalTitle('Install Gemini CLI', gemini), true)
    assert.equal(isInstallTerminalTitle('安装 Gemini CLI', gemini), true)
    assert.equal(isInstallTerminalTitle('安装Claude Code', claude), true)
    assert.equal(isInstallTerminalTitle('Gemini CLI', gemini), false)
    assert.equal(isInstallTerminalTitle('Claude Code', claude), false)
    assert.equal(isInstallTerminalTitle('Install Claude Code', gemini), false)
  })

  test('resolveInteractiveCliCommand & resolveTerminalLaunchCommand support fallbackRunCommand when binary is missing', () => {
    const gemini = findTerminalCliLauncher('gemini')!
    const codex = findTerminalCliLauncher('codex')!
    assert.equal(resolveInteractiveCliCommand(gemini, true), 'gemini')
    assert.equal(resolveInteractiveCliCommand(gemini, false), 'npx -y @google/gemini-cli')
    assert.equal(resolveInteractiveCliCommand(codex, false), 'codex')
    assert.equal(resolveTerminalLaunchCommand('gemini', 'interactive', undefined, { useFallback: true }), 'npx -y @google/gemini-cli')
    assert.equal(resolveTerminalLaunchCommand('gemini', 'interactive', undefined, { useFallback: false }), 'gemini')
  })
})
