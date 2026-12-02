/** 开心农场：基于空间共享超标签的游戏化 Agent Loop 编排工作台。 */
import { FarmPanel } from './panel.tsx'

export const name = 'happy-farm'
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
  ctx.slots.place('workbench-tabs', FarmPanel, {
    key: 'plugin:happy-farm',
    props: () => ({
      tabId: 'plugin:happy-farm',
      tabLabel: '开心农场',
      tabDescription:
        '基于空间共享超标签（#BUG / #Issue / #性能测试）的游戏化 Agent Loop 编排工作台，串联巡检造虫、除虫修复、浇水验收与收获沉淀。',
      pluginId: 'happy-farm',
      requiresSession: false,
    }),
  })
}
