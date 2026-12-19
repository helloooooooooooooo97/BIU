import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve as pathResolve, sep } from 'node:path'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { assetsRootPath, migrateLegacyPageDir } from '@biu/host-storage/data-dir'
import { dataHome } from '@biu/host-runtime/data-paths'
import { getBlobPort, getFsPort, getObservabilityPort, getSqlDriverPort, type FsPort } from '@biu/host-runtime/ports'
import type { Context } from 'cordis'
import type { CollectionSpec } from '@biu/type-file-system'
import { PagesStore, type WorkspaceFs } from './store.ts'
import { pageBlocksCollection } from './page-blocks-collection.ts'
import {
  EDITOR_BLOCK_COLLECTIONS,
  PAGE_BLOCK_MAX_IDLE_TICK_MS,
  PAGE_BLOCK_TICK_MS,
  PageBlocksIndex,
} from './page-blocks-index.ts'

export { PAGE_ROOT, PAGE_ASSETS, ASSET_GC_GRACE_MS, PagesStore } from './store.ts'
export { queryPagesListPageAsync, queryPagesGroupPageAsync } from './sql-query-async.ts'
export { pageBlocksCollection } from './page-blocks-collection.ts'
export { PageBlocksIndex, PAGE_BLOCK_TICK_MS, PAGE_BLOCK_MAX_IDLE_TICK_MS } from './page-blocks-index.ts'

export function pagesCollection(store: PagesStore, index: PageBlocksIndex): CollectionSpec {
  return {
    id: 'pages',
    path: '/pages',
    label: '页面',
    view: {
      moduleId: 'page',
      route: '/pages',
      title: '页面',
      inspector: true,
      blurb: '每页正文在 .biu/biu.sqlite 的 editor_content。正文用 db_content；改标题等用 db_update。标签用 db_update 写 tag：{tags:["tag-2"],values:{"tag-2":{导演:"查泽雷"}}}。图片不要写 data URL：先 db_media write name=xxx.png from=本地文件，再 db_content 插入 ![说明](/api/db/file/xxx.png)。附件在 .biu/assets。树用 parentId。新建 db_create，删除 db_delete 或 db_action action=delete（进回收站）。加子页 db_action action=add-child。',
      order: 25,
      icon: 'document',
    },
    schema: {
      builtins: ['document', 'deps'],
      contentField: 'notes',
      contentBackend: 'editorContent',
      parentField: 'parentId',
      columns: ['title', 'tag', 'createdBy', 'updatedBy'],
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
        dependsOn: { type: 'multi-ref', label: '依赖', writable: true },
      },
    },
    records: { update: true, create: true, delete: true, allocateId: true },
    list: (query) => store.list(query?.ids),
    listPage: (query) => store.listPage(query),
    groupPage: (query) => store.groupPage(query),
    get: (id) => store.get(id),
    update: async (id, patch, options) => {
      const row = await store.update(id, patch, options)
      if ('notes' in patch) await index.reindexPage(row)
      return row
    },
    create: async (rows) => {
      const out = []
      for (const fields of rows) {
        const row = await store.create(fields)
        await index.reindexPage(row)
        out.push(row)
      }
      return out
    },
    remove: async (query) => {
      const ids = query.ids ?? []
      for (const id of ids) {
        await index.dropRecord('/pages', id)
        await store.remove(id)
      }
      return ids
    },
    actions: [
      {
        id: 'add-child',
        label: '添加',
        for: 'both',
        placement: ['row', 'detail'],
        requiredAction: 'resource:create',
        description: '在当前页面下新建子页面。parentId 写成这一页。可选传 args.title（非空字符串会去除首尾空白；缺省或空白时默认「未命名页面」）。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '可选，子页面标题。缺省或空白时默认为「未命名页面」。' },
          },
        },
        run: async (id, _record, args) => {
          const rawTitle = typeof args?.title === 'string' ? args.title.trim() : ''
          const row = await store.create(rawTitle ? { parentId: id, title: rawTitle } : { parentId: id })
          await index.reindexPage(row)
          // Legacy `tags` is always [] on created pages; omit it alongside canonical `tag`.
          const { tags: _legacyTags, ...rest } = row
          return rest
        },
      },
      {
        id: 'delete',
        label: '删除',
        for: 'both',
        placement: ['row', 'detail'],
        tone: 'danger',
        requiredAction: 'resource:delete',
        description: '软删除：把这一页放进回收站，列表不再显示。恢复走 /trash。彻底删除不要用这个动作。',
      },
    ],
  }
}

export const name = 'page'
export const inject = ['database']

function localWorkspaceFs(root: string): WorkspaceFs {
  const base = pathResolve(root)
  const resolve = (rel: string) => {
    const abs = pathResolve(base, rel)
    if (abs !== base && !abs.startsWith(`${base}${sep}`)) {
      throw new Error(`path escapes data root: ${rel}`)
    }
    return abs
  }
  return {
    resolve,
    read: (rel) => readFile(resolve(rel), 'utf8'),
    write: async (rel, content) => {
      const target = resolve(rel)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, 'utf8')
    },
    list: async (rel = '.') => {
      try {
        return await readdir(resolve(rel))
      } catch {
        return []
      }
    },
  }
}

export function apply(ctx: Context) {
  // 页面落到工作区 `.biu`（与 file-system / sessions 同一数据目录的父目录）。
  // 用 defaultRoot，不随 Session 绑定项目路径漂移；通过 ctx.inject(['fs']) 响应式绑定 host-fs，
  // 避免启动顺序变化时静默绕过 host-fs；云端 profile 不加载 host-fs 时以 localWorkspaceFs 读写。
  let activeHostFs: FsPort | undefined = getFsPort(ctx)
  ctx.inject(['fs'], (inner) => {
    const bound = getFsPort(inner)
    if (!bound) return
    activeHostFs = bound
    return () => {
      if (activeHostFs === bound) activeHostFs = undefined
    }
  })
  const workspaceRoot = activeHostFs ? activeHostFs.workspace.resolve('.') : dataHome()
  const root = isVitestRuntime() ? workspaceRoot : dataHome()
  if (root !== workspaceRoot) migrateLegacyPageDir(workspaceRoot, root)
  const fallbackFs = localWorkspaceFs(root)
  const fs: WorkspaceFs = {
    resolve: (rel) => (activeHostFs ? activeHostFs.resolveIn(root, rel) : fallbackFs.resolve(rel)),
    read: (rel) => (activeHostFs ? activeHostFs.readIn(root, rel) : fallbackFs.read(rel)),
    write: (rel, content) => (activeHostFs ? activeHostFs.writeIn(root, rel, content) : fallbackFs.write(rel, content)),
    list: (rel) => (activeHostFs ? activeHostFs.listIn(root, rel ?? '.') : fallbackFs.list(rel)),
  }
  const store = new PagesStore(fs, assetsRootPath(root), getBlobPort(ctx), getSqlDriverPort(ctx))
  ctx.inject(['sqlDriver'], (inner) => {
    const next = getSqlDriverPort(inner)
    if (!next) return
    store.setSqlDriver(next)
    return () => {
      if (store.sqlDriverPort() === next) store.setSqlDriver(undefined)
    }
  })
  ctx.inject(['blob'], (inner) => {
    const next = getBlobPort(inner)
    if (!next) return
    store.setBlobStore(next)
    return () => {
      if (store.blobStore() === next) store.setBlobStore(undefined)
    }
  })
  const index = new PageBlocksIndex(store, {
    getObservability: () => getObservabilityPort(ctx),
  })
  ctx.database.register(pagesCollection(store, index))
  ctx.database.register(pageBlocksCollection(store, index))
  let disposed = false
  let idleDelayMs = PAGE_BLOCK_TICK_MS
  let tickTimer: ReturnType<typeof setTimeout> | null = null
  const runSyncTick = () => {
    const obs = getObservabilityPort(ctx)
    return obs?.runWithObsContext
      ? obs.runWithObsContext('page-blocks-index.sync', () => index.sync())
      : index.sync()
  }
  const scheduleNextTick = (delayMs: number) => {
    if (disposed) return
    if (tickTimer) clearTimeout(tickTimer)
    tickTimer = setTimeout(() => {
      tickTimer = null
      if (disposed) return
      void runSyncTick()
        .then((res) => {
          idleDelayMs =
            res.scanned > 0 || res.dirty > 0
              ? PAGE_BLOCK_TICK_MS
              : Math.min(idleDelayMs * 2, PAGE_BLOCK_MAX_IDLE_TICK_MS)
        })
        .catch(() => {
          idleDelayMs = Math.min(idleDelayMs * 2, PAGE_BLOCK_MAX_IDLE_TICK_MS)
        })
        .finally(() => {
          scheduleNextTick(idleDelayMs)
        })
    }, delayMs)
    tickTimer.unref()
  }
  const offDbChange = ctx.on?.('database/change', (changedPath: unknown) => {
    const raw = typeof changedPath === 'string' ? changedPath.trim() : ''
    if (!raw || EDITOR_BLOCK_COLLECTIONS.some((col) => raw === col || raw.startsWith(`${col}/`))) {
      if (idleDelayMs > PAGE_BLOCK_TICK_MS) {
        idleDelayMs = PAGE_BLOCK_TICK_MS
        scheduleNextTick(PAGE_BLOCK_TICK_MS)
      }
    }
  })
  scheduleNextTick(PAGE_BLOCK_TICK_MS)
  ctx.effect(() => () => {
    disposed = true
    if (tickTimer) {
      clearTimeout(tickTimer)
      tickTimer = null
    }
    offDbChange?.()
    store.dispose()
  })
}

