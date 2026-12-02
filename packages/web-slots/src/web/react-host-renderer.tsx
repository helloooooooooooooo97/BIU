import { useSyncExternalStore, type ReactNode } from 'react'
import { BrowserRouter } from 'react-router-dom'
import type { Context } from 'cordis'
import { CordisProvider, SlotOutlet, type SlotsService } from './index.ts'
import type { AppModulesService } from './app-modules.ts'

function AppShell({ slots }: { slots: SlotsService }) {
  return <SlotOutlet slots={slots} name="root" kind="single" />
}

const NOOP_SUBSCRIBE = () => () => undefined
const ZERO_VERSION = () => 0

/** 单壳常驻：路由变化不卸载 Shell，避免 Chat/Debug/模块切换整树重挂。未知路径也不踢回首页，等插件登记完再认。 */
function Root({ slots, modules }: { slots: SlotsService; modules?: AppModulesService }) {
  useSyncExternalStore(
    modules?.subscribe ?? NOOP_SUBSCRIBE,
    modules?.version ?? ZERO_VERSION,
    modules?.version ?? ZERO_VERSION,
  )
  return <AppShell slots={slots} />
}

export function renderRoot(slots: SlotsService, modules?: AppModulesService, ctx?: Context): ReactNode {
  return (
    <CordisProvider ctx={ctx}>
      <BrowserRouter>
        <Root slots={slots} modules={modules} />
      </BrowserRouter>
    </CordisProvider>
  )
}
