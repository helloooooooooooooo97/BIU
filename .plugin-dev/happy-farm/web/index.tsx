/** 乐高研发星球：3D 乐高体素风游戏化 Agent Loop 编排工作台。 */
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
      tabLabel: '乐高研发星球',
      tabDescription:
        '3D 乐高研发星球游戏化 Agent Loop 编排工作台（基于空间共享超标签 #BUG / #Issue / #性能测试），串联巡检造虫、除虫修复、浇水验收与收获沉淀。',
      pluginId: 'happy-farm',
      requiresSession: false,
    }),
  })
}
