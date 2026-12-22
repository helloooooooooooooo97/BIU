import assert from 'node:assert/strict'
import { describe, expect, test } from 'vitest'
import {
  BUILTIN_AGENT_VIEW_TEMPLATE_IDS,
  findReservedAgentBuiltinTemplateIds,
  isBuiltinAgentViewTemplateId,
  parseViewRecordTemplates,
} from './record-templates.ts'

describe('ViewRecordTemplate generic schema & normalization', () => {
  test('parses generic table templates with defaults & body (e.g. /pages, /tasks)', () => {
    const parsed = parseViewRecordTemplates([
      {
        id: 'tpl_rfc',
        title: 'RFC 方案模板',
        emoji: '📝',
        description: '技术方案标准结构',
        defaults: { status: 'draft', priority: 'P1', tags: ['arch'] },
        body: '# 背景\n\n## 方案\n',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ])
    expect(parsed).toEqual([
      {
        id: 'tpl_rfc',
        title: 'RFC 方案模板',
        emoji: '📝',
        description: '技术方案标准结构',
        defaults: { status: 'draft', priority: 'P1', tags: ['arch'] },
        body: '# 背景\n\n## 方案\n',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ])
  })

  test('parses agent templates from both nested agent config and flat legacy fields', () => {
    const parsed = parseViewRecordTemplates(
      JSON.stringify([
        {
          id: 'tpl_nested',
          title: '审查官',
          emoji: '🔍',
          body: '严格审查',
          agent: {
            baseMode: 'minimal',
            tools: ['bash', 'db_read'],
            extraTools: ['db_read'],
            skills: ['biu-orchestrate'],
            runtime: 'acp',
            acpCommand: 'agy acp',
            acpModel: 'gemini-helium',
            acpConfigOptions: { thought_level: 'high' },
          },
        },
        {
          id: 'tpl_flat',
          title: '旧格式兼容',
          baseMode: 'file',
          tools: 'db_list, db_read',
          skills: '["biu-orchestrate"]',
          systemPrompt: '只查表',
          runtime: 'native',
          provider: 'openai',
          model: 'gpt-4o',
        },
      ]),
      { rejectAgentBuiltinIds: true },
    )
    expect(parsed).toHaveLength(2)
    expect(parsed[0]?.agent).toEqual({
      baseMode: 'minimal',
      tools: ['bash', 'db_read'],
      extraTools: ['db_read'],
      skills: ['biu-orchestrate'],
      runtime: 'acp',
      provider: '',
      model: '',
      acpCommand: 'agy acp',
      acpModel: 'gemini-helium',
      acpConfigOptions: '{"thought_level":"high"}',
    })
    expect(parsed[1]?.body).toBe('只查表')
    expect(parsed[1]?.agent).toEqual({
      baseMode: 'file',
      tools: ['db_list', 'db_read'],
      extraTools: [],
      skills: ['biu-orchestrate'],
      runtime: 'native',
      provider: 'openai',
      model: 'gpt-4o',
      acpCommand: '',
      acpModel: '',
      acpConfigOptions: '',
    })
  })

  test('strips builtin items on persistence and detects reserved agent builtin IDs', () => {
    for (const id of BUILTIN_AGENT_VIEW_TEMPLATE_IDS) {
      assert.equal(isBuiltinAgentViewTemplateId(id), true)
    }
    const raw = [
      { id: 'minimal', title: 'Hijack Minimal', builtin: false, baseMode: 'standard' },
      { id: 'tpl_fake_builtin', title: 'Fake Official', builtin: true },
      { id: 'tpl_valid', title: 'Valid Custom', baseMode: 'standard' },
    ]
    expect(findReservedAgentBuiltinTemplateIds(raw)).toEqual(['minimal', 'tpl_fake_builtin'])
    const parsed = parseViewRecordTemplates(raw, { rejectAgentBuiltinIds: true })
    expect(parsed.map((item) => item.id)).toEqual(['tpl_valid'])
  })
})
