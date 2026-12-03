/** 《文明：代码》（code-civ）Web 入口：注册到 BIU 工作台标签页。 */
import { CivPanel } from './panel.tsx'

export const name = 'code-civ'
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
  ctx.slots.place('workbench-tabs', CivPanel, {
    key: 'plugin:code-civ',
    props: () => ({
      tabId: 'plugin:code-civ',
      tabLabel: '文明：代码',
      tabDescription:
        '简化版《文明 6》画风研发战略沙盘：基于 BIU 原生 Page 与 5 张关联超标签（#模块 / #里程碑 / #需求 / #缺陷 / #门禁），以低模六边形领土、双色国界线与「下一回合」引擎驱动真实研发闭环。',
      pluginId: 'code-civ',
      requiresSession: false,
    }),
  })
}
