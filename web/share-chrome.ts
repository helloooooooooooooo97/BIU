import type { CollectionChrome } from '@biu/type-file-system/ui'
import { DEFAULT_CHROME_PATH } from '@biu/type-file-system/ui'
import { RecordEditor } from '@biu/core-editor/web'
import { PageBlockContent } from '@biu/core-page/web'
import { sessionsChrome } from '@biu/core-chat/sessions-chrome'
import { skillsChrome } from '@biu/core-skills/web'
import { pluginsChrome } from '@biu/core-plugin-system/chrome'
import { DatabaseUiService, getDatabaseUi } from '@biu/core-file-system/database-ui'
import { tagsChrome } from '@biu/core-file-system/tag-chrome'
import { viewsChrome } from '@biu/core-file-system/views-chrome'
import { pageBlocksChrome } from '@biu/core-file-system/page-blocks-chrome'
import { TAGS_COLLECTION_PATH, PAGE_BLOCKS_COLLECTION_PATH, VIEWS_COLLECTION_PATH } from '@biu/core-file-system/database-path'
import type { Context } from 'cordis'

/** 和工作台同一套 decorate：按表覆盖 db_content，不要 if 路径硬套 Markdown。 */
export function installShareCollectionChrome(ctx: Context) {
  new DatabaseUiService(ctx)
  const ui = getDatabaseUi()
  if (!ui) return
  ui.decorate(DEFAULT_CHROME_PATH, { Content: RecordEditor })
  ui.decorate(PAGE_BLOCKS_COLLECTION_PATH, {
    ...pageBlocksChrome(),
    Content: PageBlockContent,
  })
  ui.decorate('/agents', sessionsChrome())
  ui.decorate('/skills', skillsChrome)
  ui.decorate('/plugins', pluginsChrome)
  ui.decorate(TAGS_COLLECTION_PATH, tagsChrome)
  ui.decorate(VIEWS_COLLECTION_PATH, viewsChrome)
}

export function shareChromeFor(collection: string): CollectionChrome {
  return getDatabaseUi()?.chrome(collection) ?? {}
}
