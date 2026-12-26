// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { parseArgs } from '../args.ts'
import { createContext } from '../context.ts'
import { run } from '../index.ts'
import { createTestIO, startMockHost, type MockHost } from '../test-utils/mock-host.ts'
import {
  cmdSpawn,
  normalizeAgentId,
  normalizePipelineWorktreeKey,
  normalizeRaceBranch,
  parseWorktreeListPorcelain,
  resolveWorktree,
  slugifyBranch,
  type GitRunResult,
  type GitRunner,
} from './orchestrate.ts'

let host: MockHost
let home: string

beforeAll(async () => {
  host = await startMockHost()
  home = mkdtempSync(join(tmpdir(), 'biu-cli-orch-'))
})

afterAll(async () => {
  await host.close()
  rmSync(home, { recursive: true, force: true })
})

beforeEach(() => {
  host.requests.length = 0
  host.routes.clear()
})

async function cli(argv: string[], stdin?: string) {
  const io = createTestIO({ homeDir: home, env: { BIU_HOST_URL: host.url }, stdin })
  const code = await run(argv, io)
  return { code, out: io.out(), err: io.err() }
}

async function runSpawnWithGit(
  argv: string[],
  options: { runGit?: GitRunner; cwd?: string; stdin?: string } = {},
) {
  const io = createTestIO({ homeDir: home, env: { BIU_HOST_URL: host.url }, stdin: options.stdin })
  const args = parseArgs(['spawn', ...argv])
  const ctx = createContext(io, args)
  const code = await cmdSpawn(ctx, { runGit: options.runGit, cwd: options.cwd })
  return { code, out: io.out(), err: io.err() }
}

describe('orchestrate helpers', () => {
  it('normalizes agent ids and rejects invalid shapes', () => {
    expect(normalizeAgentId('agent-1')).toBe('agent-1')
    expect(normalizeAgentId('/agents/agent-1')).toBe('agent-1')
    expect(normalizeAgentId('agents/agent-1/')).toBe('agent-1')
    expect(normalizeAgentId('biu://agents/agent-1')).toBe('agent-1')
    expect(() => normalizeAgentId('')).toThrow(/invalid agentId/)
    expect(() => normalizeAgentId('/agents/')).toThrow(/invalid agentId/)
    expect(() => normalizeAgentId('/agents/a/b')).toThrow(/invalid agentId/)
  })

  it('normalizes race branches without doubling the race/ prefix', () => {
    expect(normalizeRaceBranch('topic/v1')).toBe('race/topic/v1')
    expect(normalizeRaceBranch('race/topic/v1')).toBe('race/topic/v1')
    expect(normalizeRaceBranch('/race/auth/minimal/')).toBe('race/auth/minimal')
    expect(() => normalizeRaceBranch('')).toThrow(/--race requires/)
    expect(() => normalizeRaceBranch('race/')).toThrow(/--race requires/)
  })

  it('slugifies branch names safely', () => {
    expect(slugifyBranch('feat-test-spawn')).toBe('feat-test-spawn')
    expect(slugifyBranch('race/topic/v1')).toBe('race-topic-v1')
    expect(slugifyBranch('feat/auth..refactor///v2')).toBe('feat-auth-refactor-v2')
    expect(slugifyBranch('///')).toBe('worktree')
  })

  it('parses git worktree list --porcelain output', () => {
    const entries = parseWorktreeListPorcelain([
      'worktree /repo/main',
      'HEAD 1111111',
      'branch refs/heads/main',
      '',
      'worktree /repo/main/.worktrees/feat-a',
      'HEAD 2222222',
      'branch refs/heads/feat/a',
      '',
      'worktree /repo/main/.worktrees/detached',
      'HEAD 3333333',
      'detached',
    ].join('\n'))
    expect(entries).toEqual([
      { path: '/repo/main', head: '1111111', branch: 'main' },
      { path: '/repo/main/.worktrees/feat-a', head: '2222222', branch: 'feat/a' },
      { path: '/repo/main/.worktrees/detached', head: '3333333', detached: true },
    ])
  })
})

describe('biu send (AC-14)', () => {
  it('sends asynchronously by default (wait: false) in both human and --json modes', async () => {
    host.route('POST /api/db/action', (req) => ({
      body: { ok: true, agentId: 'agent-1', queued: true, wait: false, echo: req.body },
    }))

    const human = await cli(['send', 'agent-1', 'check', 'status'])
    expect(human.code).toBe(0)
    expect(human.out.trim()).toContain('Queued message to agent-1')
    expect(host.find('POST', '/api/db/action')[0]!.body).toEqual({
      path: '/agents/agent-1',
      action: 'send',
      args: { text: 'check status', wait: false },
    })

    const jsonRes = await cli(['send', '/agents/agent-1', 'hello', '--json'])
    expect(jsonRes.code).toBe(0)
    expect(JSON.parse(jsonRes.out)).toMatchObject({
      ok: true,
      agentId: 'agent-1',
      queued: true,
      wait: false,
    })
    expect(host.find('POST', '/api/db/action')[1]!.body).toEqual({
      path: '/agents/agent-1',
      action: 'send',
      args: { text: 'hello', wait: false },
    })
  })

  it('waits synchronously with --wait and prints the reply text cleanly', async () => {
    host.route('POST /api/db/action', () => ({
      body: { ok: true, agentId: 'agent-1', queued: false, wait: true, text: 'All tests passed.', steps: 2 },
    }))

    const human = await cli(['send', 'agent-1', 'run tests', '--wait'])
    expect(human.code).toBe(0)
    expect(human.out).toBe('All tests passed.\n')
    expect(host.find('POST', '/api/db/action')[0]!.body).toEqual({
      path: '/agents/agent-1',
      action: 'send',
      args: { text: 'run tests', wait: true },
    })

    const jsonRes = await cli(['send', 'agent-1', 'run tests', '--wait', '--json'])
    expect(jsonRes.code).toBe(0)
    expect(JSON.parse(jsonRes.out)).toMatchObject({
      ok: true,
      agentId: 'agent-1',
      queued: false,
      wait: true,
      text: 'All tests passed.',
      steps: 2,
    })
  })

  it('reads prompt from --file, --stdin, and piped stdin', async () => {
    const promptFile = join(home, 'send-prompt.txt')
    writeFileSync(promptFile, 'Prompt from file\n')

    const fromFile = await cli(['send', '/agents/a1', '--file', promptFile])
    expect(fromFile.code).toBe(0)
    expect(host.find('POST', '/api/db/action')[0]!.body).toEqual({
      path: '/agents/a1',
      action: 'send',
      args: { text: 'Prompt from file', wait: false },
    })

    const fromStdinFlag = await cli(['send', 'a1', '--stdin'], 'Prompt via --stdin\n')
    expect(fromStdinFlag.code).toBe(0)
    expect(host.find('POST', '/api/db/action')[1]!.body).toEqual({
      path: '/agents/a1',
      action: 'send',
      args: { text: 'Prompt via --stdin', wait: false },
    })

    const fromPiped = await cli(['send', 'a1'], 'Prompt via pipe\n')
    expect(fromPiped.code).toBe(0)
    expect(host.find('POST', '/api/db/action')[2]!.body).toEqual({
      path: '/agents/a1',
      action: 'send',
      args: { text: 'Prompt via pipe', wait: false },
    })
  })

  it('validates missing agentId, empty prompt, and conflicting prompt sources', async () => {
    expect((await cli(['send'])).code).toBe(2)
    expect((await cli(['send', '/agents/'])).code).toBe(2)

    const empty = await cli(['send', 'agent-1'])
    expect(empty.code).toBe(2)
    expect(empty.err).toContain('empty prompt')

    const promptFile = join(home, 'conflict.txt')
    writeFileSync(promptFile, 'file text')
    const conflict = await cli(['send', 'agent-1', 'inline text', '--file', promptFile])
    expect(conflict.code).toBe(2)
    expect(conflict.err).toContain('conflicting prompt')
  })
})

describe('resolveWorktree & git handling (AC-15)', () => {
  it('reuses an existing worktree idempotently when branch is already checked out', async () => {
    const calls: string[][] = []
    const runGit: GitRunner = async (args) => {
      calls.push(args)
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: '/repo\n', stderr: '' }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { code: 0, stdout: '.git\n', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          code: 0,
          stdout: 'worktree /repo\nHEAD aaa\nbranch refs/heads/main\n\nworktree /repo/.worktrees/feat-x\nHEAD bbb\nbranch refs/heads/feat/x\n',
          stderr: '',
        }
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }

    const res = await resolveWorktree('feat/x', { runGit, cwd: '/repo' })
    expect(res).toEqual({
      projectPath: '/repo/.worktrees/feat-x',
      branch: 'feat/x',
      repoRoot: '/repo',
      reused: true,
    })
    expect(calls.some((c) => c[0] === 'worktree' && c[1] === 'add')).toBe(false)
  })

  it('creates a new branch worktree from origin/main even when invoked inside a linked worktree', async () => {
    const calls: Array<{ args: string[]; cwd?: string }> = []
    const runGit: GitRunner = async (args, opts) => {
      calls.push({ args, cwd: opts?.cwd })
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        return { code: 0, stdout: '/main-repo/.worktrees/existing-wt\n', stderr: '' }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
        return { code: 0, stdout: '/main-repo/.git\n', stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { code: 0, stdout: 'worktree /main-repo\nHEAD aaa\nbranch refs/heads/main\n', stderr: '' }
      }
      if (args[0] === 'show-ref') return { code: 1, stdout: '', stderr: '' }
      if (args[0] === 'rev-parse' && args[3] === 'origin/main') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'add') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'config') return { code: 0, stdout: '', stderr: '' }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }

    const res = await resolveWorktree('feat/new-branch', { runGit, cwd: '/main-repo/.worktrees/existing-wt/packages/cli' })
    expect(res).toEqual({
      projectPath: join('/main-repo', '.worktrees', 'feat-new-branch'),
      branch: 'feat/new-branch',
      repoRoot: '/main-repo',
      reused: false,
      base: 'origin/main',
    })
    expect(calls[calls.length - 2]).toEqual({
      args: ['worktree', 'add', '-b', 'feat/new-branch', join('/main-repo', '.worktrees', 'feat-new-branch'), 'origin/main'],
      cwd: '/main-repo',
    })
    expect(calls[calls.length - 1]).toEqual({
      args: ['config', 'branch.feat/new-branch.biuBase', 'origin/main'],
      cwd: '/main-repo',
    })
  })

  it('falls back to HEAD when origin/main is absent and honors explicit --base', async () => {
    const addArgs: string[][] = []
    const configArgs: string[][] = []
    const runGit: GitRunner = async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: '/repo\n', stderr: '' }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { code: 0, stdout: '.git\n', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'list') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'show-ref') return { code: 1, stdout: '', stderr: '' }
      if (args[0] === 'rev-parse' && args[3] === 'origin/main') return { code: 1, stdout: '', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'add') {
        addArgs.push(args)
        return { code: 0, stdout: '', stderr: '' }
      }
      if (args[0] === 'config') {
        configArgs.push(args)
        return { code: 0, stdout: '', stderr: '' }
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }

    const headFallback = await resolveWorktree('feat-local', { runGit })
    expect(headFallback.base).toBe('HEAD')
    expect(addArgs[0]).toEqual(['worktree', 'add', '-b', 'feat-local', join('/repo', '.worktrees', 'feat-local'), 'HEAD'])
    expect(configArgs).toEqual([])

    const customBase = await resolveWorktree('feat-release', { runGit, base: 'release/v2' })
    expect(customBase.base).toBe('release/v2')
    expect(addArgs[1]).toEqual([
      'worktree',
      'add',
      '-b',
      'feat-release',
      join('/repo', '.worktrees', 'feat-release'),
      'release/v2',
    ])
    expect(configArgs).toEqual([['config', 'branch.feat-release.biuBase', 'release/v2']])
  })

  it('attaches an existing branch without -b when it has no worktree yet', async () => {
    const addArgs: string[][] = []
    const runGit: GitRunner = async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: '/repo\n', stderr: '' }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { code: 0, stdout: '.git\n', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'list') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'show-ref' && args[3] === 'refs/heads/existing-branch') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'add') {
        addArgs.push(args)
        return { code: 0, stdout: '', stderr: '' }
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }

    const res = await resolveWorktree('existing-branch', { runGit })
    expect(res.reused).toBe(false)
    expect(addArgs[0]).toEqual(['worktree', 'add', join('/repo', '.worktrees', 'existing-branch'), 'existing-branch'])
  })

  it('surfaces raw git stderr cleanly on failure and NEVER deletes existing directories', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'biu-cli-wt-fail-'))
    const dirtyDir = join(repoDir, '.worktrees', 'dirty-branch')
    mkdirSync(dirtyDir, { recursive: true })
    const sentinel = join(dirtyDir, 'keep.txt')
    writeFileSync(sentinel, 'do not delete')

    const runGit: GitRunner = async (args): Promise<GitRunResult> => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: `${repoDir}\n`, stderr: '' }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { code: 0, stdout: '.git\n', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'list') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'show-ref') return { code: 1, stdout: '', stderr: '' }
      if (args[0] === 'rev-parse' && args[3] === 'origin/main') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'add') {
        return {
          code: 128,
          stdout: '',
          stderr: `fatal: '${dirtyDir}' already exists\n`,
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }

    try {
      await expect(resolveWorktree('dirty-branch', { runGit, cwd: repoDir })).rejects.toThrow(
        `fatal: '${dirtyDir}' already exists`,
      )
      expect(existsSync(sentinel)).toBe(true)
    } finally {
      rmSync(repoDir, { recursive: true, force: true })
    }
  })
})

describe('biu spawn (AC-15)', () => {
  it('spawns an ACP agent with worktree, preset lookup, and async initial dispatch', async () => {
    host.route('GET /api/chat/acp/presets', () => ({
      body: {
        supported: true,
        presets: [
          { id: 'agy', label: 'Antigravity', command: 'agy', args: ['acp'], available: true },
          { id: 'gemini', label: 'Gemini', command: 'gemini', args: ['--acp'], available: true },
        ],
      },
    }))
    host.route('POST /api/db/action', () => ({
      body: { ok: true, queued: true, wait: false },
    }))

    const runGit: GitRunner = async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: '/repo\n', stderr: '' }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { code: 0, stdout: '.git\n', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'list') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'show-ref') return { code: 1, stdout: '', stderr: '' }
      if (args[0] === 'rev-parse' && args[3] === 'origin/main') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'add') return { code: 0, stdout: '', stderr: '' }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }

    const res = await runSpawnWithGit(
      ['Test Task', '--worktree', 'feat-test-spawn', '--model', 'agy', '--prompt', 'Inspect code', '--json'],
      { runGit },
    )
    expect(res.code).toBe(0)

    const createReq = host.find('POST', '/api/agents')[0]!
    expect(createReq.body).toEqual({
      title: 'Test Task',
      projectPath: join('/repo', '.worktrees', 'feat-test-spawn'),
      runtime: 'acp',
      acp: {
        preset: 'agy',
        command: 'agy',
        args: ['acp'],
      },
    })

    const sendReq = host.find('POST', '/api/db/action')[0]!
    expect(sendReq.body).toEqual({
      path: `/agents/${(JSON.parse(res.out) as { agentId: string }).agentId}`,
      action: 'send',
      args: { text: 'Inspect code', wait: false },
    })

    expect(JSON.parse(res.out)).toMatchObject({
      title: 'Test Task',
      projectPath: join('/repo', '.worktrees', 'feat-test-spawn'),
      branch: 'feat-test-spawn',
      runtime: 'acp',
      model: 'agy',
      sent: true,
      queued: true,
    })
  })

  it('supports --model agy:gemini-helium with repeatable --acp-option and fallback presets', async () => {
    // Deliberately do not register GET /api/chat/acp/presets (returns 404) so fallback command map is exercised.
    const res = await cli([
      'spawn',
      'Deep Reasoner',
      '--model',
      'agy:gemini-helium',
      '--acp-option',
      'thought_level=high',
      '--acp-option',
      'mode=fast',
      '--json',
    ])
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/agents')[0]!.body).toEqual({
      title: 'Deep Reasoner',
      runtime: 'acp',
      acp: {
        preset: 'agy',
        command: 'agy',
        args: ['acp'],
        model: 'gemini-helium',
        configOptions: {
          model: 'gemini-helium',
          thought_level: 'high',
          mode: 'fast',
        },
      },
    })
    expect(JSON.parse(res.out)).toMatchObject({
      runtime: 'acp',
      model: 'agy:gemini-helium',
      sent: false,
      queued: false,
    })
  })

  it('resolves native models via GET /api/chat/config modelCatalog provider lookup', async () => {
    host.route('GET /api/chat/config', () => ({
      body: {
        provider: 'deepseek',
        model: 'deepseek-chat',
        modelCatalog: [
          { id: 'deepseek:deepseek-chat', provider: 'deepseek', model: 'deepseek-chat', endpointConfigured: true },
          { id: 'openai:gpt-4.1', provider: 'openai', model: 'gpt-4.1', endpointConfigured: true },
        ],
      },
    }))

    const res = await cli(['spawn', 'Native Worker', '--model', 'deepseek-chat', '--json'])
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/agents')[0]!.body).toEqual({
      title: 'Native Worker',
      runtime: 'native',
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    expect(JSON.parse(res.out)).toMatchObject({
      runtime: 'native',
      model: 'deepseek-chat',
      sent: false,
      queued: false,
    })
  })

  it('supports --race topic/v1 and avoids doubling race/ prefix', async () => {
    const createdBranches: string[] = []
    const runGit: GitRunner = async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: '/repo\n', stderr: '' }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { code: 0, stdout: '.git\n', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'list') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'show-ref') return { code: 1, stdout: '', stderr: '' }
      if (args[0] === 'rev-parse' && args[3] === 'origin/main') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'add') {
        createdBranches.push(args[3]!)
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }

    const r1 = await runSpawnWithGit(['Race A', '--race', 'topic/v1', '--json'], { runGit })
    expect(r1.code).toBe(0)
    expect(JSON.parse(r1.out)).toMatchObject({
      branch: 'race/topic/v1',
      projectPath: join('/repo', '.worktrees', 'race-topic-v1'),
    })

    const r2 = await runSpawnWithGit(['Race B', '--race', 'race/topic/v2', '--json'], { runGit })
    expect(r2.code).toBe(0)
    expect(JSON.parse(r2.out)).toMatchObject({
      branch: 'race/topic/v2',
      projectPath: join('/repo', '.worktrees', 'race-topic-v2'),
    })

    expect(createdBranches).toEqual(['race/topic/v1', 'race/topic/v2'])
  })

  it('supports --template, --depends-on, --handoff-mode, --pipeline-title, and defers --prompt as pipelinePrompt unless --send-now', async () => {
    const deferred = await cli([
      'spawn',
      'Stage 2 Reviewer',
      '--template',
      'tpl_reviewer',
      '--depends-on',
      'agent-a',
      '--depends-on',
      '/agents/agent-b,agent-c',
      '--handoff-mode',
      'manual',
      '--pipeline-title',
      'Release Pipeline',
      '--prompt',
      'Review upstream diff',
      '--json',
    ])
    expect(deferred.code).toBe(0)
    expect(host.find('POST', '/api/agents')[0]!.body).toEqual({
      title: 'Stage 2 Reviewer',
      templateId: 'tpl_reviewer',
      dependsOn: ['agent-a', 'agent-b', 'agent-c'],
      handoffMode: 'manual',
      pipelineTitle: 'Release Pipeline',
      pipelinePrompt: 'Review upstream diff',
    })
    expect(host.find('POST', '/api/db/action')).toHaveLength(0)
    expect(JSON.parse(deferred.out)).toMatchObject({
      templateId: 'tpl_reviewer',
      dependsOn: ['agent-a', 'agent-b', 'agent-c'],
      handoffMode: 'manual',
      pipelinePrompt: 'Review upstream diff',
      sent: false,
      queued: false,
    })

    host.route('POST /api/db/action', () => ({
      body: { ok: true, queued: false, wait: true, text: 'Started immediately.' },
    }))
    const immediate = await cli([
      'spawn',
      'Stage 2 Eager',
      '--depends-on',
      'agent-a',
      '--handoff-mode',
      'auto',
      '--prompt',
      'Warm up now',
      '--send-now',
      '--wait',
      '--json',
    ])
    expect(immediate.code).toBe(0)
    expect(host.find('POST', '/api/agents')[1]!.body).toEqual({
      title: 'Stage 2 Eager',
      dependsOn: ['agent-a'],
      handoffMode: 'auto',
    })
    expect(host.find('POST', '/api/db/action')[0]!.body).toMatchObject({
      action: 'send',
      args: { text: 'Warm up now', wait: true },
    })
    expect(JSON.parse(immediate.out)).toMatchObject({
      sent: true,
      queued: false,
      reply: 'Started immediately.',
    })
  })

  it('includes spawnedBy and createdByAgent in --json output when host returns agent lineage', async () => {
    host.route('POST /api/agents', (req) => ({
      status: 201,
      body: {
        id: 'ag-child-lineage',
        title: (req.body as { title?: string }).title,
        spawnedBy: 'ag-parent-1',
        spawnDepth: 1,
        createdByAgent: { kind: 'agent', agentId: 'ag-parent-1', name: 'Lead Agent' },
        config: { spawnedBy: 'ag-parent-1', spawnDepth: 1 },
      },
    }))
    const res = await cli(['spawn', 'Worker Child', '--json'])
    expect(res.code).toBe(0)
    expect(JSON.parse(res.out)).toMatchObject({
      agentId: 'ag-child-lineage',
      title: 'Worker Child',
      spawnedBy: 'ag-parent-1',
      createdByAgent: { kind: 'agent', agentId: 'ag-parent-1', name: 'Lead Agent' },
    })
  })

  it('binds --cwd as resolved projectPath and rejects mutually exclusive path flags', async () => {
    const ok = await runSpawnWithGit(['Local Worker', '--cwd', './sub/dir', '--json'], { cwd: '/workspace/root' })
    expect(ok.code).toBe(0)
    expect(host.find('POST', '/api/agents')[0]!.body).toEqual({
      title: 'Local Worker',
      projectPath: resolve('/workspace/root', './sub/dir'),
    })

    const conflict1 = await cli(['spawn', 'Bad', '--worktree', 'feat-a', '--cwd', '/tmp'])
    expect(conflict1.code).toBe(2)
    expect(conflict1.err).toContain('mutually exclusive')

    const conflict2 = await cli(['spawn', 'Bad', '--race', 't/v1', '--cwd', '/tmp'])
    expect(conflict2.code).toBe(2)
    expect(conflict2.err).toContain('mutually exclusive')

    const conflict3 = await cli(['spawn', 'Bad', '--worktree', 'feat-a', '--race', 't/v1'])
    expect(conflict3.code).toBe(2)
    expect(conflict3.err).toContain('mutually exclusive')

    const badBase = await cli(['spawn', 'Bad', '--base', 'main'])
    expect(badBase.code).toBe(2)
    expect(badBase.err).toContain('--base can only be used with')

    const badHandoff = await cli(['spawn', 'Bad', '--handoff-mode', 'yolo'])
    expect(badHandoff.code).toBe(2)
    expect(badHandoff.err).toContain('--handoff-mode must be manual or auto')

    const badAcpOpt = await cli(['spawn', 'Bad', '--model', 'deepseek-chat', '--acp-option', 'k=v'])
    expect(badAcpOpt.code).toBe(2)
    expect(badAcpOpt.err).toContain('--acp-option can only be used with an ACP')
  })

  it('normalizes pipeline worktree keys consistently with pipeline-dag.ts', () => {
    expect(normalizePipelineWorktreeKey('/repo/.worktrees/wt-a/')).toBe('/repo/.worktrees/wt-a')
    expect(normalizePipelineWorktreeKey('  /repo/.worktrees/wt-a///  ')).toBe('/repo/.worktrees/wt-a')
    expect(normalizePipelineWorktreeKey('/')).toBe('/')
    expect(normalizePipelineWorktreeKey('')).toBe('__ungrouped__')
    expect(normalizePipelineWorktreeKey(undefined)).toBe('__ungrouped__')
  })

  it('inherits upstream projectPath and pipelineTitle when --depends-on is passed without path flags', async () => {
    host.route('GET /api/agents/up-1', () => ({
      body: {
        id: 'up-1',
        title: 'Stage 1 Plan',
        project: { path: '/repo/.worktrees/feat-dag' },
        config: { pipelineTitle: 'Auth Revamp Pipeline' },
      },
    }))

    const res = await cli(['spawn', 'Stage 2 Impl', '--depends-on', 'up-1', '--json'])
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/agents')[0]!.body).toEqual({
      title: 'Stage 2 Impl',
      projectPath: '/repo/.worktrees/feat-dag',
      dependsOn: ['up-1'],
      pipelineTitle: 'Auth Revamp Pipeline',
    })
    expect(JSON.parse(res.out)).toMatchObject({
      projectPath: '/repo/.worktrees/feat-dag',
      pipelineTitle: 'Auth Revamp Pipeline',
      dependsOn: ['up-1'],
    })

    const overrideTitle = await cli([
      'spawn',
      'Stage 3 Verify',
      '--depends-on',
      'up-1',
      '--pipeline-title',
      'Custom Pipeline',
      '--json',
    ])
    expect(overrideTitle.code).toBe(0)
    expect(host.find('POST', '/api/agents')[1]!.body).toEqual({
      title: 'Stage 3 Verify',
      projectPath: '/repo/.worktrees/feat-dag',
      dependsOn: ['up-1'],
      pipelineTitle: 'Custom Pipeline',
    })
  })

  it('allows explicit --cwd matching upstream projectPath after trailing-slash normalization', async () => {
    host.route('GET /api/agents/up-1', () => ({
      body: {
        id: 'up-1',
        project: { path: '/repo/.worktrees/feat-dag/' },
      },
    }))

    const res = await runSpawnWithGit(['Stage 2 Impl', '--depends-on', 'up-1', '--cwd', '/repo/.worktrees/feat-dag', '--json'])
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/agents')[0]!.body).toMatchObject({
      projectPath: '/repo/.worktrees/feat-dag',
      dependsOn: ['up-1'],
    })
  })

  it('fails fast when explicit --cwd or --worktree differs from upstream projectPath', async () => {
    host.route('GET /api/agents/up-1', () => ({
      body: {
        id: 'up-1',
        project: { path: '/repo/.worktrees/feat-dag' },
      },
    }))

    const badCwd = await cli(['spawn', 'Stage 2', '--depends-on', 'up-1', '--cwd', '/repo/.worktrees/other'])
    expect(badCwd.code).toBe(2)
    expect(badCwd.err).toContain('同一 worktree/projectPath')
    expect(badCwd.err).toContain('DAG 连线与自动交接')
    expect(badCwd.err).toContain('/repo/.worktrees/feat-dag')
    expect(host.find('POST', '/api/agents')).toHaveLength(0)

    const fakeGit: GitRunner = async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, stdout: '/repo\n', stderr: '' }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { code: 0, stdout: '.git\n', stderr: '' }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          code: 0,
          stdout: 'worktree /repo/.worktrees/wrong\nbranch refs/heads/feat/wrong\n\n',
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    await expect(
      runSpawnWithGit(['Stage 2', '--depends-on', 'up-1', '--worktree', 'feat/wrong'], {
        runGit: fakeGit,
        cwd: '/repo',
      }),
    ).rejects.toThrow(/跨 worktree 依赖被拒绝[\s\S]*\/repo\/\.worktrees\/wrong[\s\S]*\/repo\/\.worktrees\/feat-dag/)
    expect(host.find('POST', '/api/agents')).toHaveLength(0)
  })

  it('fails fast when multiple --depends-on upstreams reside in different projectPaths', async () => {
    host.route('GET /api/agents/up-a', () => ({
      body: { id: 'up-a', project: { path: '/repo/.worktrees/wt-a' } },
    }))
    host.route('GET /api/agents/up-b', () => ({
      body: { id: 'up-b', project: { path: '/repo/.worktrees/wt-b' } },
    }))

    const res = await cli(['spawn', 'Stage 2', '--depends-on', 'up-a,up-b'])
    expect(res.code).toBe(2)
    expect(res.err).toContain('不同 worktree/projectPath')
    expect(res.err).toContain('up-a')
    expect(res.err).toContain('up-b')
    expect(host.find('POST', '/api/agents')).toHaveLength(0)
  })

  it('lists send, spawn, and loop in biu --help', async () => {
    const help = await cli(['--help'])
    expect(help.code).toBe(0)
    expect(help.out).toContain('send <agentId> [prompt]')
    expect(help.out).toContain('spawn <title> [options]')
    expect(help.out).toContain('loop <start|status|continue|stop>')
    expect(help.out).toContain('--depends-on <id>...')
    expect(help.out).toContain('inherits projectPath/pipelineTitle')
    expect(help.out).toContain('--handoff-mode manual|auto')
    expect(help.out).toContain('--pipeline-title <title>')
    expect(help.out).toContain('shared name for the whole pipeline')
  })

  it('supports biu loop start, status, continue, and stop with --json', async () => {
    host.route('POST /api/agents/a1/pipeline/loop', (req) => ({
      status: 201,
      body: {
        ok: true,
        loop: {
          loopRunId: 'loop-cli-1',
          title: 'pipeline/demo',
          status: 'running',
          currentIteration: 1,
          maxIterations: (req.body as { maxIterations?: number })?.maxIterations ?? 3,
          loopMode: (req.body as { loopMode?: string })?.loopMode ?? 'manual',
        },
      },
    }))
    host.route('GET /api/pipeline-loops/loop-cli-1', () => ({
      body: {
        loop: {
          loopRunId: 'loop-cli-1',
          title: 'pipeline/demo',
          status: 'paused_manual',
          currentIteration: 1,
          maxIterations: 5,
          loopMode: 'manual',
        },
      },
    }))
    host.route('POST /api/pipeline-loops/loop-cli-1/continue', () => ({
      body: {
        ok: true,
        loop: {
          loopRunId: 'loop-cli-1',
          status: 'running',
          currentIteration: 2,
          maxIterations: 5,
        },
      },
    }))
    host.route('POST /api/pipeline-loops/loop-cli-1/stop', () => ({
      body: {
        ok: true,
        loop: {
          loopRunId: 'loop-cli-1',
          status: 'stopped',
          stopReason: 'user_stopped',
          currentIteration: 2,
          maxIterations: 5,
        },
      },
    }))

    const startRes = await cli([
      'loop',
      'start',
      'a1',
      '--max-iterations',
      '5',
      '--mode',
      'auto',
      '--prompt',
      'Iteratively refine',
      '--no-stop-on-no-change',
      '--json',
    ])
    expect(startRes.code).toBe(0)
    expect(host.find('POST', '/api/agents/a1/pipeline/loop')[0]!.body).toEqual({
      maxIterations: 5,
      loopMode: 'auto',
      stopOnNoChange: false,
      seedPrompt: 'Iteratively refine',
    })
    expect(JSON.parse(startRes.out)).toMatchObject({ loopRunId: 'loop-cli-1', maxIterations: 5 })

    const statusRes = await cli(['loop', 'status', 'loop-cli-1', '--json'])
    expect(statusRes.code).toBe(0)
    expect(JSON.parse(statusRes.out)).toMatchObject({ status: 'paused_manual' })

    const contRes = await cli(['loop', 'continue', 'loop-cli-1', '--json'])
    expect(contRes.code).toBe(0)
    expect(JSON.parse(contRes.out)).toMatchObject({ currentIteration: 2, status: 'running' })

    const stopRes = await cli(['loop', 'stop', 'loop-cli-1', '--json'])
    expect(stopRes.code).toBe(0)
    expect(JSON.parse(stopRes.out)).toMatchObject({ status: 'stopped', stopReason: 'user_stopped' })

    const badMax = await cli(['loop', 'start', 'a1', '--max-iterations', '99'])
    expect(badMax.code).toBe(2)
  })
})
