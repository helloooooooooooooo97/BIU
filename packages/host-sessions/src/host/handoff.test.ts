import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { SessionEvent } from '@biu/types/session'
import { buildAcpHandoffPrefix } from './handoff.ts'

describe('AC-11: buildAcpHandoffPrefix biu-orchestrate pointer and templateSkills', () => {
  test('appends 1-line biu-orchestrate pointer in full mode for zh-CN and en-US without dumping full skill body', () => {
    const zhCli = buildAcpHandoffPrefix({
      priorEvents: [],
      biuMcpAttached: false,
      biuCliAttached: true,
      locale: 'zh-CN',
      mode: 'full',
    })
    assert.match(
      zhCli,
      /多代理协同\/派活\/赛马\/流水线编排请先按需读取内置技能：`biu content \/skills\/biu-orchestrate`（或 `skill_read\(\{ id: "biu-orchestrate" \}\)`）。/,
    )
    assert.match(
      zhCli,
      /默认通过 `biu create \/pages` 创建为 BIU 页面并在回复中贴出 `\[标题\]\(\/pages\/<id>\)`/,
    )
    assert.doesNotMatch(zhCli, /Worktree 隔离铁律/)
    assert.doesNotMatch(zhCli, /agent-state-notifier/)

    const enMcp = buildAcpHandoffPrefix({
      priorEvents: [],
      biuMcpAttached: true,
      biuCliAttached: false,
      locale: 'en-US',
      mode: 'full',
    })
    assert.match(
      enMcp,
      /For multi-agent delegation, racing, or DAG pipelines, read the built-in guide on demand first: `biu content \/skills\/biu-orchestrate` \(or `skill_read\(\{ id: "biu-orchestrate" \}\)`\)\./,
    )
    assert.match(
      enMcp,
      /default to creating a BIU page via `biu create \/pages` and linking `\[Title\]\(\/pages\/<id>\)`/,
    )
    assert.doesNotMatch(enMcp, /[\u4e00-\u9fff]/)

    const bothEn = buildAcpHandoffPrefix({
      priorEvents: [],
      biuMcpAttached: true,
      biuCliAttached: true,
      locale: 'en-US',
      mode: 'full',
    })
    assert.match(bothEn, /biu content \/skills\/biu-orchestrate/)
    // Keep the pointer strictly 1 line inside [BIU Workbench]
    const matches = bothEn.match(/biu-orchestrate/g) ?? []
    assert.equal(matches.length, 2) // once in `biu content /skills/biu-orchestrate`, once in `skill_read({ id: "biu-orchestrate" })`
  })

  test('omits biu-orchestrate pointer when neither CLI nor MCP is attached or in delta mode', () => {
    const neither = buildAcpHandoffPrefix({
      priorEvents: [],
      biuMcpAttached: false,
      biuCliAttached: false,
      locale: 'zh-CN',
      mode: 'full',
    })
    assert.equal(neither, '')

    const events: SessionEvent[] = [
      { type: 'user/message', kind: 'wake', text: 'turn 1', seq: 1, ts: 10 },
      { type: 'assistant/message', text: 'reply 1', seq: 2, ts: 20 },
      { type: 'user/message', kind: 'wake', text: 'turn 2', seq: 3, ts: 30 },
    ]
    const delta = buildAcpHandoffPrefix({
      priorEvents: events,
      biuMcpAttached: true,
      biuCliAttached: true,
      locale: 'zh-CN',
      mode: 'delta',
      sinceSeq: 2,
      templateSkills: [{ id: 'code-review', name: '代码审查', description: '审查 PR 质量' }],
    })
    assert.doesNotMatch(delta, /biu-orchestrate/)
    assert.doesNotMatch(delta, /<biu_template_skills>/)
    assert.match(delta, /<biu_conversation_handoff>/)
  })

  test('renders compact <biu_template_skills> summary block in full mode (zh-CN and en-US) and deduplicates entries', () => {
    const zh = buildAcpHandoffPrefix({
      priorEvents: [],
      biuMcpAttached: false,
      biuCliAttached: true,
      locale: 'zh-CN',
      mode: 'full',
      templateSkills: [
        { id: 'code-review', name: '代码审查', description: '检查架构、边界条件与单测' },
        { id: 'code-review', name: '重复项', description: '应被去重' },
        { id: 'release-check', name: '发布核对' },
      ],
    })
    assert.match(zh, /<biu_template_skills>/)
    assert.match(zh, /<\/biu_template_skills>/)
    assert.match(zh, /biu content \/skills\/<id>/)
    assert.match(zh, /skill_read/)
    assert.match(zh, /- code-review（代码审查）：检查架构、边界条件与单测/)
    assert.match(zh, /- release-check（发布核对）/)
    assert.doesNotMatch(zh, /应被去重/)

    const en = buildAcpHandoffPrefix({
      priorEvents: [],
      biuMcpAttached: true,
      biuCliAttached: false,
      locale: 'en-US',
      mode: 'full',
      templateSkills: [
        { id: 'code-review', name: 'Code Review', description: 'Check edge cases\nand tests' },
      ],
    })
    assert.match(en, /<biu_template_skills>/)
    assert.match(en, /- code-review \(Code Review\): Check edge cases and tests/)
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/)
  })

  test('omits <biu_template_skills> when templateSkills is empty or undefined', () => {
    const empty = buildAcpHandoffPrefix({
      priorEvents: [],
      biuMcpAttached: true,
      locale: 'en-US',
      mode: 'full',
      templateSkills: [],
    })
    assert.doesNotMatch(empty, /<biu_template_skills>/)
  })
})
