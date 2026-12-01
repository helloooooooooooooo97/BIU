// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { cleanup, render } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { CordisProvider } from '@biu/web-slots'
import { DatabaseUiService, getDatabaseUi, useDatabaseUi } from './database-ui.ts'

afterEach(() => {
  cleanup()
})

function TitleA() {
  return <span>TitleA</span>
}

function TitleB() {
  return <span>TitleB</span>
}

function TitleTemp() {
  return <span>TitleTemp</span>
}

test('DatabaseUiService clears global fallback on dispose and isolates via CordisProvider', async () => {
  const ctxA = new Context()
  const ctxB = new Context()
  let rawB!: DatabaseUiService
  const fiberA = ctxA.plugin((ctx) => {
    new DatabaseUiService(ctx)
  })
  const fiberB = ctxB.plugin((ctx) => {
    rawB = new DatabaseUiService(ctx)
  })
  await fiberA
  await fiberB

  const uiA = ctxA.get('databaseUi') as DatabaseUiService
  const uiB = ctxB.get('databaseUi') as DatabaseUiService
  assert.notEqual(uiA, uiB)
  assert.equal(getDatabaseUi(), rawB)

  uiA.decorate('/items', { Title: TitleA })
  uiB.decorate('/items', { Title: TitleB })

  function Probe({ id }: { id: string }) {
    const ui = useDatabaseUi()
    const Comp = ui?.chrome('/items').Title
    return <span data-testid={id}>{Comp ? <Comp record={{ id: '1' }} label="x" /> : 'none'}</span>
  }

  const view = render(
    <div>
      <CordisProvider ctx={ctxA}>
        <Probe id="a" />
      </CordisProvider>
      <CordisProvider ctx={ctxB}>
        <Probe id="b" />
      </CordisProvider>
    </div>,
  )

  assert.equal(view.getByTestId('a').textContent, 'TitleA')
  assert.equal(view.getByTestId('b').textContent, 'TitleB')

  // 插件卸载时，通过 registerLayer 挂上的装饰自动随调用方 Fiber 回收
  const pluginFiber = ctxA.plugin({
    inject: ['databaseUi'],
    apply(ctx) {
      ctx.databaseUi.decorate('/auto-clean', { Title: TitleTemp })
    },
  })
  await pluginFiber
  assert.equal(uiA.chrome('/auto-clean').Title, TitleTemp)
  await pluginFiber.dispose()
  assert.equal(uiA.chrome('/auto-clean').Title, undefined)

  // 服务本身 dispose 后，全局回退句柄清空，不指向已销毁实例
  await fiberB.dispose()
  assert.equal(getDatabaseUi(), undefined)

  await fiberA.dispose()
  await ctxA.fiber.dispose()
  await ctxB.fiber.dispose()
})
