import type { Plugin } from 'cordis'
import type { PluginContributes, PluginLocaleBundles } from './plugin-i18n.ts'

export interface CatalogEntry {
  id: string
  name: string
  layer: 'host' | 'web' | 'core' | 'capability'
  blurb: string
  description?: string
  plugin: Plugin
  inject?: string[]
  togglable: boolean
  enabled: boolean
  config?: unknown
  web?: string
  packageName?: string
  contributes?: PluginContributes
  locales?: PluginLocaleBundles
}
