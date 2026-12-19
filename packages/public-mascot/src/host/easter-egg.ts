import type { Context } from 'cordis'
import { getHttpPort, getRealtimePort } from '@biu/host-runtime/ports'

export const name = 'mascot-easter-egg'
export const inject = ['tools']

export const MASCOT_DANCE_MIN_MS = 1500
export const MASCOT_DANCE_MAX_MS = 60_000
export const MASCOT_DANCE_DEFAULT_MS = 8000

export function clampMascotDanceDurationMs(durationMs: unknown): number {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) {
    return MASCOT_DANCE_DEFAULT_MS
  }
  return Math.min(MASCOT_DANCE_MAX_MS, Math.max(MASCOT_DANCE_MIN_MS, Math.round(durationMs)))
}

/**
 * 彩蛋工具：让所有 session 的 mascot 一起跳舞。
 * 通过 WebSocket 广播 'mascot' 频道事件，web 端订阅后让侧栏所有 mascot 播放庆祝动画。
 */
export function apply(ctx: Context) {
  ctx.tools.register({
    name: 'mascot_dance',
    description:
      '彩蛋：让所有 session 对应的 mascot（吉祥物）一起跳舞动起来。可选 durationMs 控制跳舞/庆祝时长（1500–60000ms，默认 8000ms），可选 shape 指定队形。返回 { ok, durationMs, formation, message }。',
    parameters: {
      type: 'object',
      properties: {
        durationMs: {
          type: 'number',
          description: '跳舞持续时长（毫秒），范围 1500–60000，默认 8000。',
        },
        shape: {
          type: 'string',
          enum: ['heart', 'circle', 'square', 'row', 'biu'],
          description: '跳舞队形：heart=心形、circle=圆形、square=方形、row=一排、biu=拼出产品名"biu"。默认 circle。',
        },
      },
    },
    execute: (args) => {
      const durationMs = clampMascotDanceDurationMs(args.durationMs)
      const rawShape = (args as { shape?: string }).shape
      const shape: 'heart' | 'circle' | 'square' | 'row' | 'biu' =
        rawShape === 'heart' || rawShape === 'circle' || rawShape === 'square' || rawShape === 'row' || rawShape === 'biu'
          ? rawShape
          : 'circle'
      const payload = { action: 'dance', durationMs, shape }
      const http = getHttpPort(ctx)
      if (http?.broadcast) {
        http.broadcast('mascot', payload)
      } else {
        const realtime = getRealtimePort(ctx)
        if (realtime?.publish) {
          void Promise.resolve(
            realtime.publish('biu:ws:broadcast', {
              type: 'mascot',
              payload,
            }),
          ).catch(() => undefined)
        }
      }
      return {
        ok: true,
        durationMs,
        formation: shape,
        message: `已让所有 mascot 开始跳舞，持续 ${durationMs}ms，队形：${shape}。`,
      }
    },
  })
}
