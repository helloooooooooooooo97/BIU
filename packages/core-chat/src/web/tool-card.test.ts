/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { ToolCard } from './tool-card.tsx'

afterEach(() => {
  cleanup()
})

test('tool panels match the step bar CSS tokens and render bash/diff/chart/artifact bodies cleanly', () => {
  const css =
    readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './chat-thread.css'), 'utf8')
  assert.match(css, /\.chat-step-bar\s*\{[^}]*background:\s*var\(--biu-color-bg-subtle\)/s)
  assert.doesNotMatch(css, /\.tool-call-head::before/)
  assert.doesNotMatch(css, /\.tool-call-head:hover::before/)
  assert.doesNotMatch(css, /\.tool-call-head\.is-open::before/)
  assert.doesNotMatch(css, /\.tool-call-head\.is-open\.is-ok::before/)
  assert.doesNotMatch(css, /\.tool-call-head\.is-open\.is-fail::before/)
  assert.match(css, /\.tool-call-chevron\.is-ok\s*\{[^}]*color:\s*var\(--biu-color-ink-green\)/s)
  assert.match(css, /\.tool-call-chevron\.is-fail\s*\{[^}]*color:\s*var\(--biu-color-ink-red\)/s)
  assert.match(css, /\.tool-call-head\s*\{[^}]*overflow:\s*hidden/s)
  assert.match(css, /\.tool-call-head\s*\{[^}]*min-height:\s*24px;/s)
  assert.match(css, /\.tool-call-head\s*\{[^}]*padding:\s*0;/s)
  assert.match(css, /\.tool-call-head\s*\{[^}]*gap:\s*0;/s)
  assert.match(css, /\.tool-call \+ \.tool-call\s*\{[^}]*margin-top:\s*calc\(2px - var\(--biu-chat-gap\)\);/s)
  assert.match(
    css,
    /\.tool-call:has\(\.tool-call-head\.is-open\) \+ \.tool-call[\s\S]*?\.tool-call:has\(> \.tool-call-body\) \+ \.tool-call[\s\S]*?\.tool-call \+ \.tool-call:has\(\.tool-call-head\.is-open\)[\s\S]*?margin-top:\s*calc\(6px - var\(--biu-chat-gap\)\);/,
  )
  assert.match(css, /\.tool-call-chars\s*\{[^}]*padding:\s*0 0 0 6px;/s)
  assert.match(css, /\.tool-call-head:hover:not\(\.is-running\) \.tool-call-title[\s\S]*?color:\s*var\(--biu-color-text\)/)
  assert.match(css, /\.tool-call-head:hover \.tool-call-chevron:not\(\.is-ok\):not\(\.is-fail\)[\s\S]*?color:\s*var\(--biu-color-icon-active\)/)
  assert.match(css, /html:not\(\.dark\) \.tool-call-head:hover:not\(\.is-running\) \.tool-call-title[\s\S]*?color:\s*var\(--biu-color-text\)/)
  assert.match(css, /\.tool-call-toggle:focus-visible\s*\{[^}]*outline:/s)
  assert.match(css, /\.tool-call-toggle\s*\{[^}]*padding:\s*2px 0;/s)
  assert.match(css, /\.tool-call-toggle\s*\{[^}]*overflow:\s*hidden/s)
  assert.match(
    css,
    /\.tool-call-title\s*\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap[^}]*color:\s*var\(--biu-color-text-muted\)/s,
  )
  assert.doesNotMatch(css, /\.tool-call-title\s*\{[^}]*flex-shrink:\s*0/s)
  assert.match(css, /html:not\(\.dark\) \.tool-call-title[\s\S]*color:\s*var\(--biu-color-text-muted\)/)
  assert.match(css, /\.tool-call-chevron\s*\{[^}]*color:\s*var\(--biu-color-icon\)/s)
  assert.match(css, /\.tool-call-inspect\s*\{[^}]*color:\s*var\(--biu-color-icon-muted\)/s)
  assert.match(css, /\.tool-call-copy,\s*\.tool-call-copy:hover,\s*\.tool-call-copy\.is-done,\s*\.tool-call-copy svg\s*\{[^}]*color:\s*var\(--biu-color-icon-muted\)/s)
  assert.match(css, /\.tool-call-head:hover \.tool-call-chars[\s\S]*display:\s*none/)
  assert.match(css, /:root \{[^}]*--biu-color-icon: #787773/)
  assert.match(css, /html:not\(\.dark\) \[data-testid="content-edits-table"\] \.content-edits-ink[\s\S]*color:\s*var\(--biu-color-text-muted\)/)
  assert.match(css, /html:not\(\.dark\) \[data-testid="content-edits-table"\] \.content-edits-icon[\s\S]*color:\s*var\(--biu-color-icon\)/)
  assert.match(css, /\.tool-call-tools\s*\{[^}]*width:\s*0/s)
  assert.match(css, /\.tool-call-head:hover \.tool-call-tools[\s\S]*width:\s*auto/)
  assert.match(css, /\.tool-call-head\.is-running \.tool-call-title/)
  assert.match(css, /\.tool-call-head\.is-running \.tool-call-summary/)
  assert.match(css, /@keyframes tool-call-text-pulse/)
  assert.match(css, /background-clip:\s*text/)
  assert.doesNotMatch(css, /\.tool-call-head\.is-running::after/)
  assert.doesNotMatch(css, /\.tool-call-head\.is-running::before/)
  assert.match(css, /\.tool-call-copy,\s*\.chat-code-copy\s*\{[^}]*width:\s*24px[^}]*height:\s*24px/s)
  assert.match(css, /\.chat-code-copy\s*\{[^}]*right:\s*8px[^}]*bottom:\s*8px/s)
  assert.match(css, /\.chat-reply-block:hover \.chat-code-copy/)
  assert.match(css, /\.tool-call-head\.is-running \.tool-call-title[\s\S]{0,500}background-color:\s*var\(--biu-color-text-muted\)/)
  assert.doesNotMatch(
    css,
    /\.tool-call-head\.is-running \.tool-call-title,\s*\n\.tool-call-head\.is-running \.tool-call-summary\s*\{[^}]*[^a-z-]color:\s*transparent/s,
  )

  // 1. Bash tool with artifact renders subtle fill, no border, chevron status, copy button, and artifact opener
  const bashView = render(
    createElement(ToolCard, {
      node: {
        id: 't-bash',
        kind: 'tool',
        callId: 'c-bash',
        name: 'bash',
        arguments: JSON.stringify({ command: 'echo hello' }),
        result: {
          ok: true,
          detail: JSON.stringify({
            exit_code: 0,
            stdout: 'hello world',
            stderr: '',
            artifacts: [{ name: 'plot.png', url: '/api/db/file/plot.png' }],
          }),
        },
      },
      onInspect: () => undefined,
    }),
  )
  assert.equal(bashView.container.querySelector('.tool-call-status'), null)
  assert.ok(bashView.container.querySelector('.tool-call-head.is-ok'))
  assert.ok(bashView.container.querySelector('.tool-call-chevron.is-ok'))
  assert.ok(bashView.container.querySelector('.tool-call-tools'))
  assert.ok(bashView.container.querySelector('.tool-call-copy'))
  assert.ok(bashView.container.querySelector('.tool-artifact-open'))
  assert.equal(screen.getByTestId('tool-call-chars').textContent, String('hello world'.length))
  const bashToggle = bashView.container.querySelector('.tool-call-toggle')!
  if (bashToggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(bashToggle)
  const bashPre = bashView.container.querySelector('.tool-call-body pre')
  assert.ok(bashPre?.className.includes('bg-(--biu-color-bg-subtle)'))
  assert.ok(bashPre?.className.includes('text-(--biu-color-text-muted)'))
  assert.equal(bashView.container.innerHTML.includes('border-(--biu-color-border)'), false)
  cleanup()

  // 2. str_replace & insert tool cards render diff blocks and char counts
  const replaceView = render(
    createElement(ToolCard, {
      node: {
        id: 't-rep',
        kind: 'tool',
        callId: 'c-rep',
        name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'str_replace', path: 'a.txt', old_str: 'foo', new_str: 'barbaz' }),
        result: { ok: false, detail: 'conflict' },
      },
      onInspect: () => undefined,
    }),
  )
  assert.ok(replaceView.container.querySelector('.tool-call-head.is-fail'))
  assert.ok(replaceView.container.querySelector('.tool-call-chevron.is-fail'))
  assert.equal(screen.getByTestId('tool-call-chars').textContent, '6')
  assert.ok(replaceView.container.textContent?.includes('a.txt'))
  cleanup()

  const insertView = render(
    createElement(ToolCard, {
      node: {
        id: 't-ins',
        kind: 'tool',
        callId: 'c-ins',
        name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'insert', path: 'b.txt', insert_line: 3, new_str: 'added' }),
        result: { ok: true, detail: 'The file has been edited.' },
      },
      onInspect: () => undefined,
    }),
  )
  assert.equal(screen.getByTestId('tool-call-chars').textContent, '5')
  const insertToggle = insertView.container.querySelector('.tool-call-toggle')!
  if (insertToggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(insertToggle)
  assert.ok(insertView.container.textContent?.includes('b.txt · after line 3'))
  cleanup()

  // 3. Generic JSON arguments panel uses subtle fill without border
  const genericView = render(
    createElement(ToolCard, {
      node: {
        id: 't-gen',
        kind: 'tool',
        callId: 'c-gen',
        name: 'custom_lookup',
        arguments: '{"q":"biu"}',
        result: { ok: true, detail: 'ok' },
      },
      onInspect: () => undefined,
    }),
  )
  fireEvent.click(genericView.container.querySelector('.tool-call-toggle')!)
  const genericPre = genericView.container.querySelector('.tool-call-body pre')
  assert.ok(genericPre?.className.includes('bg-(--biu-color-bg-subtle)'))
  assert.ok(genericPre?.textContent?.includes('"q": "biu"'))
})

test('any tool result can be zoomed into a body-portaled fullscreen float with Escape close and tall chart', () => {
  const css =
    readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './chat-thread.css'), 'utf8')
  assert.match(css, /\.tool-zoom-body pre,[\s\S]*?max-height:\s*none/)
  assert.match(css, /\.tool-zoom\s*\{[^}]*width:\s*100%[^}]*height:\s*100%/s)
  assert.match(css, /\.tool-zoom-overlay\s*\{[^}]*padding:\s*0/s)
  assert.match(css, /\.tool-zoom>\.biu-float-head\s*\{[^}]*flex:\s*none/s)
  assert.match(css, /\.tool-call-chars\s*\{[^}]*tabular-nums/s)

  const chartPayload = JSON.stringify({
    title: 'Latency',
    records: [
      { ts: 1700000000, latency: 12 },
      { ts: 1700000060, latency: 24 },
      { ts: 1700000120, latency: 18 },
    ],
  })

  const view = render(
    createElement(ToolCard, {
      node: {
        id: 't-chart',
        kind: 'tool',
        callId: 'c-chart',
        name: 'query_metrics',
        arguments: '{}',
        result: { ok: true, detail: chartPayload },
      },
      onInspect: () => undefined,
    }),
  )

  const inlineChart = view.container.querySelector('.tool-chart svg')
  assert.ok(inlineChart, 'collapsed chart renders inline')
  assert.equal(inlineChart.getAttribute('viewBox'), '0 0 800 200')

  const zoomBtn = screen.getByTestId('tool-call-zoom')
  fireEvent.click(zoomBtn)

  const zoomOverlay = screen.getByTestId('tool-zoom')
  assert.equal(zoomOverlay.parentElement, document.body)
  assert.ok(zoomOverlay.className.includes('biu-float-overlay'))
  assert.ok(zoomOverlay.className.includes('tool-zoom-overlay'))
  const tallChart = zoomOverlay.querySelector('.tool-chart svg')
  assert.ok(tallChart)
  assert.equal(tallChart.getAttribute('viewBox'), '0 0 800 460')

  fireEvent.keyDown(window, { key: 'Escape' })
  assert.equal(screen.queryByTestId('tool-zoom'), null)
})

test('tool card surfaces streaming parameter generation status and live char counter', () => {
  const genView = render(
    createElement(ToolCard, {
      node: {
        id: 't-stream-gen',
        kind: 'tool',
        callId: 'c-gen-1',
        name: 'write_file',
        arguments: '{"path":"demo.txt","content":"abc"}',
        streaming: true,
      },
      live: true,
      onInspect: () => undefined,
    }),
  )
  assert.ok(genView.container.querySelector('.tool-call-head.is-running'))
  const toggleGen = genView.container.querySelector('.tool-call-toggle')
  assert.ok(toggleGen?.getAttribute('aria-label')?.includes('生成中'))
  const charsGen = screen.getByTestId('tool-call-chars')
  assert.equal(charsGen.getAttribute('title'), '已生成参数字数')
  assert.equal(charsGen.textContent, String('{"path":"demo.txt","content":"abc"}'.length))
  cleanup()

  const runView = render(
    createElement(ToolCard, {
      node: {
        id: 't-stream-run',
        kind: 'tool',
        callId: 'c-run-1',
        name: 'bash',
        arguments: '{"command":"ls"}',
        result: { ok: true, detail: 'file1\nfile2', streaming: true },
      },
      live: true,
      onInspect: () => undefined,
    }),
  )
  assert.ok(runView.container.querySelector('.tool-call-head.is-running'))
  const toggleRun = runView.container.querySelector('.tool-call-toggle')
  assert.ok(toggleRun?.getAttribute('aria-label')?.includes('运行中'))
  const charsRun = screen.getByTestId('tool-call-chars')
  assert.equal(charsRun.getAttribute('title'), '输出字数')
})
