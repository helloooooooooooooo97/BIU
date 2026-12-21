import { useEffect, useState, type ReactNode, type TransitionEvent } from 'react'

export function SidebarFold({
  open,
  children,
  className,
  animate = true,
}: {
  open: boolean
  children: ReactNode
  className?: string
  animate?: boolean
}) {
  const [animating, setAnimating] = useState(false)
  const [prevOpen, setPrevOpen] = useState(open)
  // 首帧切换 open 时立即带上 is-animating，避免二次提交才加 transition 导致漏帧或跳变。
  if (prevOpen !== open) {
    setPrevOpen(open)
    setAnimating(animate)
  }
  const isAnimating = animating || (animate && prevOpen !== open)

  // 兜底清理：prefers-reduced-motion 或隐藏容器未触发 transitionend 时，不长期残留 is-animating。
  useEffect(() => {
    if (!animating) return
    const timer = window.setTimeout(() => setAnimating(false), 260)
    return () => window.clearTimeout(timer)
  }, [animating])

  function onTransitionEnd(event: TransitionEvent<HTMLDivElement>) {
    if (event.propertyName !== 'opacity') return
    const target = event.target
    const isOwnInner =
      target instanceof Element &&
      target.parentElement === event.currentTarget &&
      target.classList.contains('sidebar-fold-inner')
    if (target !== event.currentTarget && !isOwnInner) return
    setAnimating(false)
  }

  return (
    <div
      className={`sidebar-fold${open ? ' is-open' : ''}${isAnimating ? ' is-animating' : ''}${className ? ` ${className}` : ''}`}
      aria-hidden={!open}
      onTransitionEnd={onTransitionEnd}
    >
      <div className="sidebar-fold-inner" inert={!open || undefined}>
        {children}
      </div>
    </div>
  )
}
