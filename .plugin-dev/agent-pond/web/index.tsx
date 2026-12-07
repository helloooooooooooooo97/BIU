/** BIU 环球钓场（agent-pond）Web 入口：注册到 BIU 工作台标签页插槽。 */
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
      tabLabel: 'BIU 环球钓场',
      tabDescription:
        'BIU 环球钓场（BIU WORLD FISHERY）3D 环球垂钓工作台（含海南西沙玻璃海旗舰钓场、中国六大传奇钓场与多 Agent 协同）：浮标上限防垃圾、极简四键收菜、放回深挖升级与跨池鱼变饵流转。',
      pluginId: 'agent-pond',
      requiresSession: false,
    }),
  })
}
