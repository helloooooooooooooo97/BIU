import { memo, type ReactNode } from 'react'
import { BrowserRouter } from 'react-router-dom'
import type { Context } from 'cordis'
import { CordisProvider, SlotOutlet, type SlotsService } from './index.ts'

/** 单壳常驻：路由变化不卸载 Shell，避免 Chat/Debug/模块切换整树重挂。未知路径也不踢回首页，等插件登记完再认。 */
const AppShell = memo(function AppShell({ slots }: { slots: SlotsService }) {
  return <SlotOutlet slots={slots} name="root" kind="single" />
})

export function renderRoot(slots: SlotsService, ctx?: Context): ReactNode {
  return (
    <CordisProvider ctx={ctx}>
      <BrowserRouter>
        <AppShell slots={slots} />
      </BrowserRouter>
    </CordisProvider>
  )
}
