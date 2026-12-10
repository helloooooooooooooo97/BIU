import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  RenderBoundary,
  isChunkLoadError,
  reloadForChunkError,
  setRenderBoundaryErrorReporter,
} from './render-boundary.tsx'

// React 接住错误后自己会往 console 打一遍，测试里不需要这些噪音。
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  setRenderBoundaryErrorReporter(null)
  cleanup()
  vi.restoreAllMocks()
})

function Boom({ msg }: { msg: string }): never {
  throw new Error(msg)
}

describe('RenderBoundary', () => {
  it('没有错误时原样渲染 children', () => {
    render(
      <RenderBoundary label="x">
        <span data-testid="ok">正常</span>
      </RenderBoundary>,
    )
    expect(screen.getByTestId('ok')).toBeTruthy()
    expect(screen.queryByTestId('render-boundary-fallback')).toBeNull()
  })

  it('圈住渲染错误，同级内容照常显示', () => {
    render(
      <div>
        <RenderBoundary label="page-code-runner">
          <Boom msg="can't access lexical declaration 'x' before initialization" />
        </RenderBoundary>
        <span data-testid="sibling">侧栏还在</span>
      </div>,
    )
    // 崩掉的那块换成降级提示，并且写明是谁崩的
    const fallback = screen.getByTestId('render-boundary-fallback')
    expect(fallback.getAttribute('data-render-boundary-label')).toBe('page-code-runner')
    expect(fallback.textContent).toContain('page-code-runner')
    expect(fallback.textContent).toContain('before initialization')
    // 这条才是关键：整棵树没有被卸载
    expect(screen.getByTestId('sibling')).toBeTruthy()
  })

  it('一个块崩掉不影响另一个块', () => {
    render(
      <div>
        <RenderBoundary label="bad-plugin">
          <Boom msg="炸了" />
        </RenderBoundary>
        <RenderBoundary label="good-plugin">
          <span data-testid="good">我好着呢</span>
        </RenderBoundary>
      </div>,
    )
    expect(screen.getAllByTestId('render-boundary-fallback')).toHaveLength(1)
    expect(screen.getByTestId('good')).toBeTruthy()
  })

  it('重试能让恢复过来的子树重新渲染', () => {
    let failing = true
    function Flaky() {
      if (failing) throw new Error('一次性故障')
      return <span data-testid="recovered">好了</span>
    }
    render(
      <RenderBoundary label="flaky">
        <Flaky />
      </RenderBoundary>,
    )
    expect(screen.getByTestId('render-boundary-fallback')).toBeTruthy()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(screen.getByTestId('recovered')).toBeTruthy()
    expect(screen.queryByTestId('render-boundary-fallback')).toBeNull()
  })

  it('支持自定义降级内容', () => {
    render(
      <RenderBoundary
        label="custom"
        fallback={(error, retry) => (
          <button type="button" data-testid="custom" onClick={retry}>
            {error.message}
          </button>
        )}
      >
        <Boom msg="我的错误" />
      </RenderBoundary>,
    )
    expect(screen.getByTestId('custom').textContent).toBe('我的错误')
    expect(screen.queryByTestId('render-boundary-fallback')).toBeNull()
  })

  it('把出错来源和组件栈报到 console，便于定位', () => {
    render(
      <RenderBoundary label="noisy">
        <Boom msg="记一笔" />
      </RenderBoundary>,
    )
    const calls = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls
    const ours = calls.find((args) => String(args[0]).includes('[render-boundary]'))
    expect(ours).toBeTruthy()
    expect(String(ours?.[0])).toContain('noisy')
  })

  it('识别动态导入分包失效错误并做防死循环冷却保护', () => {
    expect(
      isChunkLoadError(
        new TypeError('Failed to fetch dynamically imported module: http://172.16.88.180:3141/assets/index-Ck3cJqr3.js'),
      ),
    ).toBe(true)
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new Error('Loading chunk 42 failed'))).toBe(true)
    expect(isChunkLoadError(new Error('ordinary runtime bug'))).toBe(false)

    const mem = new Map<string, string>()
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v)
      },
    }
    let reloads = 0
    expect(reloadForChunkError({ storage, reload: () => { reloads += 1 }, now: 1000, cooldownMs: 15_000 })).toBe(true)
    expect(reloads).toBe(1)
    // 冷却期内不再重复触发刷新，防止离线死循环
    expect(reloadForChunkError({ storage, reload: () => { reloads += 1 }, now: 5000, cooldownMs: 15_000 })).toBe(false)
    expect(reloads).toBe(1)
    // 超过冷却期后允许再次自动刷新
    expect(reloadForChunkError({ storage, reload: () => { reloads += 1 }, now: 20_000, cooldownMs: 15_000 })).toBe(true)
    expect(reloads).toBe(2)
  })

  it('捕获分包失效错误时自动触发刷新，点击刷新按钮执行整页刷新', () => {
    window.sessionStorage.removeItem('biu.chunkReloadAt')
    let reloads = 0
    render(
      <RenderBoundary
        label="root/root"
        onChunkReload={() => {
          reloads += 1
        }}
      >
        <Boom msg="Failed to fetch dynamically imported module: http://172.16.88.180:3141/assets/index-Ck3cJqr3.js" />
      </RenderBoundary>,
    )
    expect(reloads).toBe(1)
    const fallback = screen.getByTestId('render-boundary-fallback')
    expect(fallback.textContent).toContain('页面资源已更新或加载失败')
    fireEvent.click(screen.getByRole('button', { name: '刷新页面' }))
    expect(reloads).toBe(2)
    window.sessionStorage.removeItem('biu.chunkReloadAt')
  })

  it('通过 setRenderBoundaryErrorReporter 上报渲染崩溃，且上报异常不影响降级渲染', () => {
    const reports: Array<{ source: string; message: string; hasComponentStack: boolean }> = []
    setRenderBoundaryErrorReporter(({ source, error, componentStack }) => {
      reports.push({
        source,
        message: error.message,
        hasComponentStack: typeof componentStack === 'string' && componentStack.length > 0,
      })
    })
    render(
      <RenderBoundary label="sidebar/tree">
        <Boom msg="tree render crash" />
      </RenderBoundary>,
    )
    expect(reports).toHaveLength(1)
    expect(reports[0]).toEqual({
      source: 'sidebar/tree',
      message: 'tree render crash',
      hasComponentStack: true,
    })

    // 上报回调自身抛错也不影响错误边界渲染降级 UI
    cleanup()
    setRenderBoundaryErrorReporter(() => {
      throw new Error('reporter failed')
    })
    render(
      <RenderBoundary label="faulty-reporter">
        <Boom msg="still caught" />
      </RenderBoundary>,
    )
    expect(screen.getByTestId('render-boundary-fallback').textContent).toContain('still caught')

    // 传入 null 解除上报钩子
    cleanup()
    setRenderBoundaryErrorReporter(null)
    render(
      <RenderBoundary label="after-clear">
        <Boom msg="no report" />
      </RenderBoundary>,
    )
    expect(reports).toHaveLength(1)
  })
})
