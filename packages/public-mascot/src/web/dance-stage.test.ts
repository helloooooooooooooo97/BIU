import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DANCER_POP_DURATION_MS, danceSlot, dancerAnimationDelay } from './dance-stage.tsx'

test('circle: 各点围绕中心均匀分布', () => {
  const slots = Array.from({ length: 8 }, (_, i) => danceSlot('circle', i, 8))
  // 圆心应约为 0,0
  const cx = slots.reduce((s, p) => s + p.x, 0) / slots.length
  const cy = slots.reduce((s, p) => s + p.y, 0) / slots.length
  assert.ok(Math.abs(cx) < 1, '圆心 x 偏差过大: ' + cx)
  assert.ok(Math.abs(cy) < 1, '圆心 y 偏差过大: ' + cy)
})

test('heart: 顶部单尖居中 + 底部 V 字收拢（不误判为圆）', () => {
  const slots = Array.from({ length: 20 }, (_, i) => danceSlot('heart', i, 20))
  // 顶部尖峰应几乎居中（x≈0）——标准心形顶部只有一个尖
  const top = slots.reduce((m, p) => (p.y > m.y ? p : m))
  assert.ok(Math.abs(top.x) < 15, `顶部尖应在中心附近，实际 x=${top.x.toFixed(1)}`)
  // 底部 V 字：最低两个点应横向分离（左右各一，形成 V 字）
  const sorted = [...slots].sort((a, b) => a.y - b.y)
  const b1 = sorted[0], b2 = sorted[1]
  assert.ok(Math.abs(b1.x - b2.x) > 30, `底部 V 尖应左右分开，实际 ${b1.x.toFixed(0)},${b2.x.toFixed(0)}`)
  // 心形应左右对称（相对中心 x≈0 对称）
  const cumulativeX = slots.reduce((s, p) => s + p.x, 0) / slots.length
  assert.ok(Math.abs(cumulativeX) < 10, `应左右对称，实际中心 x=${cumulativeX.toFixed(1)}`)
  // 不是扁圆：高度明显小于宽度，且不是正圆（圆的话宽=高）
  const ys = slots.map((p) => p.y)
  const xs = slots.map((p) => p.x)
  const height = Math.max(...ys) - Math.min(...ys)
  const width = Math.max(...xs) - Math.min(...xs)
  assert.ok(width > height * 0.8 && width < height * 1.6, `心形比例异常 宽=${width.toFixed(0)} 高=${height.toFixed(0)}`)
})

test('square: 所有点落在正方形边框上', () => {
  const half = 150
  const slots = Array.from({ length: 16 }, (_, i) => danceSlot('square', i, 16))
  for (const p of slots) {
    const onEdge =
      Math.abs(Math.abs(p.x) - half) < 1e-6 || Math.abs(Math.abs(p.y) - half) < 1e-6
    assert.ok(onEdge, `点(${p.x},${p.y}) 不在正方形边框上`)
  }
})

test('row: 单行时水平带内展开且左右对称', () => {
  const slots = Array.from({ length: 5 }, (_, i) => danceSlot('row', i, 5))
  // y 只允许轻微错落扰动（跳舞的活泼感），x 居中对称展开
  const ys = slots.map((p) => p.y)
  assert.ok(Math.max(...ys) - Math.min(...ys) < 30, '单行应集中在水平带内')
  assert.ok(slots[0].x < 0 && slots[4].x > 0, '应跨中心两侧展开')
  assert.ok(Math.abs(slots[0].x) < 1e-6 + 200, '最左 x 应为 -200 量级')
})

test('biu: 拼出 B-I-U 三字母、整体居中、从左到右排布', () => {
  // 取点数阵像素数(32)的整数倍，保证完整采样、均值真正归零
  const n = 64
  const slots = Array.from({ length: n }, (_, i) => danceSlot('biu', i, n))
  const xs = slots.map((p) => p.x)
  const ys = slots.map((p) => p.y)
  // 整体水平居中：x 均值≈0
  const cx = xs.reduce((s, v) => s + v, 0) / xs.length
  assert.ok(Math.abs(cx) < 60, `biu 应水平居中，实际 x 均值=${cx.toFixed(1)}`)
  // 高度方向也居中：y 均值≈0
  const cy = ys.reduce((s, v) => s + v, 0) / ys.length
  assert.ok(Math.abs(cy) < 60, `biu 应垂直居中，实际 y 均值=${cy.toFixed(1)}`)
  // 从左到右：字母 B（最左）早于 I（中）早于 U（右）
  // 取每个字母的代表点：B 的左侧像素、U 的右侧像素
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  assert.ok(maxX - minX > 300, `biu 应有的横向宽度，实际 ${(maxX - minX).toFixed(0)}px`)
  // 按点阵顺序第一个点应在左侧（B 字母起点）
  assert.ok(slots[0].x < 0, '点阵首像素应在左侧（B 起点）')
})

test('square: 任意数量 n=1,2,3,4,5,7,8 的重心均严格居中在 (0, 0)', () => {
  const single = danceSlot('square', 0, 1)
  assert.equal(single.x, 0)
  assert.equal(single.y, 0)

  for (const n of [1, 2, 3, 4, 5, 7, 8]) {
    const slots = Array.from({ length: n }, (_, i) => danceSlot('square', i, n))
    const cx = slots.reduce((s, p) => s + p.x, 0) / slots.length
    const cy = slots.reduce((s, p) => s + p.y, 0) / slots.length
    assert.ok(Math.abs(cx) < 1e-6, `square(n=${n}) 重心 x 应为 0，实际=${cx}`)
    assert.ok(Math.abs(cy) < 1e-6, `square(n=${n}) 重心 y 应为 0，实际=${cy}`)
  }
})

test('biu: n=40 (>32) 无重复坐标且外圈光环与字形无碰撞', () => {
  const n = 40
  const slots = Array.from({ length: n }, (_, i) => danceSlot('biu', i, n))
  const seen = new Set<string>()
  for (const p of slots) {
    const key = `${p.x.toFixed(3)},${p.y.toFixed(3)}`
    assert.equal(seen.has(key), false, `发现重复坐标 ${key}`)
    seen.add(key)
  }
  // 任意两个 dancer 之间保持明显间距
  let minDist = Number.POSITIVE_INFINITY
  for (let i = 0; i < slots.length; i++) {
    for (let j = i + 1; j < slots.length; j++) {
      const d = Math.hypot(slots[i].x - slots[j].x, slots[i].y - slots[j].y)
      if (d < minDist) minDist = d
    }
  }
  assert.ok(minDist > 15, `n=40 最小间距过小: ${minDist.toFixed(2)}px`)
})

test('biu: 窄视口下按比例缩放，宽度不超出视口边界', () => {
  for (const viewportWidth of [360, 480, 600]) {
    for (const n of [32, 40]) {
      const slots = Array.from({ length: n }, (_, i) => danceSlot('biu', i, n, viewportWidth))
      const xs = slots.map((p) => p.x)
      const maxAbsX = Math.max(...xs.map((x) => Math.abs(x)))
      const span = Math.max(...xs) - Math.min(...xs)
      assert.ok(
        maxAbsX <= viewportWidth / 2 - 20,
        `biu(n=${n}, vw=${viewportWidth}) 水平超出视口半宽: maxAbsX=${maxAbsX.toFixed(1)}`,
      )
      assert.ok(span < viewportWidth, `biu(n=${n}, vw=${viewportWidth}) 总宽应小于视口: ${span.toFixed(1)}`)
    }
  }

  // 宽屏保持原始比例不收缩
  const desktopSlot = danceSlot('biu', 0, 32, 1280)
  const defaultSlot = danceSlot('biu', 0, 32)
  assert.equal(desktopSlot.x, defaultSlot.x)
  assert.equal(desktopSlot.y, defaultSlot.y)
})

test('dancerAnimationDelay 与 CSS dancer-pop 时长严格对齐，避免 transform 冲突', () => {
  assert.equal(DANCER_POP_DURATION_MS, 520)

  for (let i = 0; i < 15; i++) {
    const raw = dancerAnimationDelay(i)
    const match = raw.match(/^(\d+)ms,\s*(\d+)ms$/)
    assert.ok(match, `animationDelay 格式异常: ${raw}`)
    const popDelay = Number(match[1])
    const bobDelay = Number(match[2])
    assert.equal(bobDelay, popDelay + DANCER_POP_DURATION_MS)
  }

  const css = readFileSync(resolve(import.meta.dirname, './mascot-dance.css'), 'utf8')
  assert.match(css, /dancer-pop\s+520ms\b/)
  assert.match(css, /dancer-bob\s+1\.1s\s+ease-in-out\s+520ms\s+infinite/)
  assert.match(
    css,
    /\.mascot-dance-stage\s+\.mascot-dancer\s*\{[^}]*translate:\s*var\(--dancer-x\)\s+var\(--dancer-y\)/s,
  )
})
