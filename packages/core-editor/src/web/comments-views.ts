import { tEditor } from './locales/index.ts'

const COMMENT_DEFAULT_COLUMNS = ['title', 'targetPath', 'anchor', 'status', 'author', 'updatedAt']

export function listCommentsCollectionViews(_tables: unknown[], user: unknown[]): unknown[] {
  const presets = [
    {
      id: 'comments-all',
      name: tEditor('comment.view.all'),
      mode: 'table',
      rank: 0,
      ephemeral: true,
      sortField: 'updatedAt',
      sortDir: 'desc',
      filters: {},
      columns: COMMENT_DEFAULT_COLUMNS,
    },
    {
      id: 'comments-open',
      name: tEditor('comment.view.open'),
      mode: 'table',
      rank: 1,
      ephemeral: true,
      sortField: 'updatedAt',
      sortDir: 'desc',
      filters: { status: 'open' },
      columns: COMMENT_DEFAULT_COLUMNS,
    },
    {
      id: 'comments-resolved',
      name: tEditor('comment.view.resolved'),
      mode: 'table',
      rank: 2,
      ephemeral: true,
      sortField: 'updatedAt',
      sortDir: 'desc',
      filters: { status: 'resolved' },
      columns: COMMENT_DEFAULT_COLUMNS,
    },
  ]
  const presetIds = new Set(presets.map((item) => item.id))
  const rest = Array.isArray(user)
    ? user.filter((item) => {
        const id = item && typeof item === 'object' ? String((item as { id?: unknown }).id ?? '') : ''
        return !presetIds.has(id)
      })
    : []
  return [...presets, ...rest]
}
