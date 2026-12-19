import { createElement, useSyncExternalStore, type ComponentType, type SVGProps } from 'react'

type SolidIconsModule = typeof import('@heroicons/react/24/outline')
type IconComponent = ComponentType<SVGProps<SVGSVGElement>>
type IconMap = Record<string, IconComponent>

let loadedIcons: IconMap | null = null
let iconsPromise: Promise<IconMap> | null = null
const iconListeners = new Set<() => void>()
const lazyIconWrappers = new Map<string, IconComponent>()

function subscribeSandboxIcons(listener: () => void) {
  iconListeners.add(listener)
  return () => {
    iconListeners.delete(listener)
  }
}

function getLoadedSandboxIcons(): IconMap | null {
  return loadedIcons
}

/** Lazily loads the full `@heroicons/react/24/outline` namespace only when a sandbox actually touches `ui.icons`. */
export function loadSandboxIcons(): Promise<IconMap> {
  if (loadedIcons) return Promise.resolve(loadedIcons)
  if (!iconsPromise) {
    iconsPromise = import('@heroicons/react/24/outline').then((mod) => {
      loadedIcons = mod as unknown as IconMap
      for (const fn of iconListeners) fn()
      return loadedIcons
    })
  }
  return iconsPromise
}

function createLazySandboxIcon(name: string): IconComponent {
  function LazySandboxIcon(props: SVGProps<SVGSVGElement>) {
    const icons = useSyncExternalStore(subscribeSandboxIcons, getLoadedSandboxIcons, getLoadedSandboxIcons)
    const RealIcon = icons?.[name]
    if (RealIcon) return createElement(RealIcon, props)
    return createElement('svg', {
      viewBox: '0 0 16 16',
      fill: 'currentColor',
      'aria-hidden': true,
      ...props,
    })
  }
  Object.defineProperty(LazySandboxIcon, 'name', { value: name })
  return LazySandboxIcon
}

function getLazySandboxIcon(name: string): IconComponent {
  let wrapper = lazyIconWrappers.get(name)
  if (!wrapper) {
    wrapper = createLazySandboxIcon(name)
    lazyIconWrappers.set(name, wrapper)
  }
  return wrapper
}

const IGNORED_ICON_PROPS = new Set([
  'then',
  'toJSON',
  '__esModule',
  'default',
  'prototype',
  'constructor',
  '$$typeof',
])

const lazyIconsProxy = new Proxy({} as Record<string, unknown>, {
  get(_target, prop) {
    if (typeof prop !== 'string' || IGNORED_ICON_PROPS.has(prop)) return undefined
    if (loadedIcons) return loadedIcons[prop]
    void loadSandboxIcons()
    if (/^[A-Z][A-Za-z0-9]*$/.test(prop)) return getLazySandboxIcon(prop)
    return undefined
  },
  has(_target, prop) {
    if (typeof prop !== 'string' || IGNORED_ICON_PROPS.has(prop)) return false
    if (loadedIcons) return prop in loadedIcons
    return /^[A-Z][A-Za-z0-9]*Icon$/.test(prop)
  },
  ownKeys() {
    return loadedIcons ? Reflect.ownKeys(loadedIcons) : []
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (!loadedIcons || typeof prop !== 'string' || !(prop in loadedIcons)) return undefined
    return { configurable: true, enumerable: true, value: loadedIcons[prop] }
  },
})

/** Host-injected whitelist for record/page/block sandboxes. No import needed. */
export const sandboxUi = {
  icons: lazyIconsProxy as unknown as SolidIconsModule,
}

export type SandboxUi = typeof sandboxUi
