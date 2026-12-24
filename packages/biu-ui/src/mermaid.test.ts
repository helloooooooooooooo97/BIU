/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import {
  buildMermaidConfig,
  getMermaidThemeVariables,
  MERMAID_FONT_FAMILY,
  MERMAID_FONT_SIZE,
  renderMermaidSvg,
  resetMermaidCacheForTests,
  sanitizeMermaidSvg,
  setMermaidLoaderForTests,
  type MermaidApi,
} from './mermaid.ts'

afterEach(() => {
  setMermaidLoaderForTests(null)
  resetMermaidCacheForTests()
  document.documentElement.classList.remove('dark')
})

describe('mermaid config & BIU theme', () => {
  test('uses base theme with explicit CJK-safe fontFamily, 13px fontSize, and diagram spacing', () => {
    const light = buildMermaidConfig('default')
    const dark = buildMermaidConfig('dark')

    assert.equal(light.theme, 'base')
    assert.equal(dark.theme, 'base')
    assert.equal(light.fontFamily, MERMAID_FONT_FAMILY)
    assert.equal(dark.fontFamily, MERMAID_FONT_FAMILY)
    assert.notEqual(light.fontFamily, 'inherit')
    assert.equal(light.fontSize, 13)
    assert.equal(dark.fontSize, 13)

    const lightVars = light.themeVariables as Record<string, string | boolean>
    const darkVars = dark.themeVariables as Record<string, string | boolean>
    assert.equal(lightVars.darkMode, false)
    assert.equal(darkVars.darkMode, true)
    assert.equal(lightVars.fontFamily, MERMAID_FONT_FAMILY)
    assert.equal(darkVars.fontFamily, MERMAID_FONT_FAMILY)
    assert.equal(lightVars.fontSize, MERMAID_FONT_SIZE)
    assert.equal(darkVars.fontSize, MERMAID_FONT_SIZE)

    // BIU neutral dark palette — no legacy purple cluster/node colors
    assert.equal(darkVars.background, '#191919')
    assert.equal(darkVars.primaryColor, '#262626')
    assert.equal(darkVars.clusterBkg, '#1d1d1c')
    assert.equal(darkVars.edgeLabelBackground, '#202020')
    assert.equal(lightVars.background, '#ffffff')
    assert.equal(lightVars.primaryColor, '#f9f8f7')
    assert.equal(lightVars.clusterBkg, '#f5f4f1')

    const flowchart = light.flowchart as Record<string, unknown>
    const state = light.state as Record<string, unknown>
    const sequence = light.sequence as Record<string, unknown>
    assert.equal(flowchart.useMaxWidth, false)
    assert.equal(state.useMaxWidth, false)
    assert.equal(sequence.useMaxWidth, false)
    assert.ok(Number(flowchart.nodeSpacing) >= 48)
    assert.ok(Number(flowchart.rankSpacing) >= 48)
    assert.ok(Number(state.nodeSpacing) >= 48)
    assert.ok(Number(state.rankSpacing) >= 48)
    assert.deepEqual(getMermaidThemeVariables('dark'), darkVars)
  })

  test('passes buildMermaidConfig to mermaid.initialize on render and theme change', async () => {
    const configs: Array<Record<string, unknown>> = []
    const fakeMermaid: MermaidApi = {
      initialize(cfg) {
        configs.push(cfg)
      },
      async render(id) {
        return { svg: `<svg id="${id}"></svg>` }
      },
    }
    setMermaidLoaderForTests(async () => fakeMermaid)

    await renderMermaidSvg('flowchart LR\n  A --> B', { theme: 'default' })
    await renderMermaidSvg('flowchart LR\n  A --> B', { theme: 'dark' })

    assert.equal(configs.length, 2)
    assert.equal(configs[0]?.theme, 'base')
    assert.equal((configs[0]?.themeVariables as Record<string, unknown>)?.darkMode, false)
    assert.equal(configs[1]?.theme, 'base')
    assert.equal((configs[1]?.themeVariables as Record<string, unknown>)?.darkMode, true)
    assert.equal(configs[1]?.fontFamily, MERMAID_FONT_FAMILY)
  })
})

describe('sanitizeMermaidSvg', () => {
  test('preserves <style>, inline style CSS variables, and <foreignObject> HTML layout', () => {
    const raw = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80" style="--_ff:sans-serif;--_sbg:#262626;">',
      '<style>#m1 .node rect { fill: #262626; stroke: #454542; }</style>',
      '<g><foreignObject width="120" height="40">',
      '<div xmlns="http://www.w3.org/1999/xhtml" style="display:table-cell;white-space:nowrap;line-height:1.4;">',
      '<span class="nodeLabel"><p>中文测试 🚀</p></span>',
      '</div></foreignObject></g></svg>',
    ].join('')

    const clean = sanitizeMermaidSvg(raw)
    assert.match(clean, /<style>#m1 \.node rect \{ fill: #262626; stroke: #454542; \}<\/style>/)
    assert.match(clean, /--_sbg:#262626/)
    assert.match(clean, /<foreignObject width="120" height="40">/)
    assert.match(clean, /xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/)
    assert.match(clean, /line-height:1\.4/)
    assert.match(clean, /中文测试 🚀/)
  })

  test('blocks script, iframe, inline event handlers, and javascript URLs inside SVG and foreignObject', () => {
    const attack = [
      '<svg xmlns="http://www.w3.org/2000/svg">',
      '<script>alert(1)</script>',
      '<iframe src="https://evil.test"></iframe>',
      '<g onclick="alert(2)" onanimationstart="alert(3)">ok</g>',
      '<a xlink:href="javascript:alert(4)">bad-xlink</a>',
      '<foreignObject width="80" height="30">',
      '<div xmlns="http://www.w3.org/1999/xhtml" onmouseover="alert(5)">',
      '<script>alert(6)</script>',
      '<img src="x" onerror="alert(7)" />',
      '<a href="javascript:alert(8)">bad-link</a>',
      '<span>safe</span>',
      '</div></foreignObject></svg>',
    ].join('')

    const clean = sanitizeMermaidSvg(attack)
    assert.doesNotMatch(clean, /<script/i)
    assert.doesNotMatch(clean, /<iframe/i)
    assert.doesNotMatch(clean, /\bon[a-z]+\s*=/i)
    assert.doesNotMatch(clean, /javascript:/i)
    assert.match(clean, /<g>ok<\/g>/)
    assert.match(clean, /<span>safe<\/span>/)
  })

  test('real mermaid v13 renders stateDiagram-v2 and flowchart with Chinese & Emoji labels using BIU theme', async () => {
    const stateResult = await renderMermaidSvg(
      'stateDiagram-v2\n  [*] --> 待处理: 新建任务 🚀\n  待处理 --> 已完成: 验证通过 ✅',
      { theme: 'dark' },
    )
    assert.match(stateResult.svg, /<svg\b/)
    assert.match(stateResult.svg, /新建任务 🚀/)
    assert.match(stateResult.svg, /验证通过 ✅/)
    assert.match(stateResult.svg, /#262626/)
    assert.doesNotMatch(stateResult.svg, /#1e1a2e/i)

    const flowResult = await renderMermaidSvg(
      'flowchart LR\n  subgraph 核心链路\n    A["网关入口"] -->|"鉴权通过 ✅"| B["推理引擎"]\n  end',
      { theme: 'default' },
    )
    assert.match(flowResult.svg, /<svg\b/)
    assert.match(flowResult.svg, /核心链路/)
    assert.match(flowResult.svg, /鉴权通过 ✅/)
    assert.match(flowResult.svg, /#f9f8f7/)
    assert.match(flowResult.svg, /#f5f4f1/)
  })
})
