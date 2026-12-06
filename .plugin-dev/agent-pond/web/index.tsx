/** 灵池垂钓（agent-pond）Web 入口：注册到 BIU 工作台标签页插槽。 */
import { AgentPondPanel } from './panel.tsx'

export const name = 'agent-pond'
export const inject = ['slots']

export function apply(ctx: {
  slots: {
    place: (
      slot: string,
      Comp: unknown,
      opt: { key: string; props?: () => Record<string, unknown> },
    ) => void
  }
}) {
  ctx.slots.place('workbench-tabs', AgentPondPanel, {
    key: 'plugin:agent-pond',
    props: () => ({
      tabId: 'plugin:agent-pond',
      tabLabel: '灵池垂钓',
      tabDescription:
        '钓鱼式人机协作工作台（基于原生 /pages、#鱼获 超标签与 /agents）：浮标上限防垃圾、极简四键收菜、放回深挖升级与跨池鱼变饵流转。',
      pluginId: 'agent-pond',
      requiresSession: false,
    }),
  })
}
