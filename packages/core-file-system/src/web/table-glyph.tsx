import {
  AcademicCapIcon,
  ChatBubbleBottomCenterTextIcon,
  ChatBubbleLeftRightIcon,
  CheckCircleIcon,
  CircleStackIcon,
  CursorArrowRaysIcon,
  BellIcon,
  BoltIcon,
  DocumentIcon,
  EyeIcon,
  LinkIcon,
  TagIcon,
  PuzzlePieceIcon,
  RectangleGroupIcon,
  TableCellsIcon,
  TrashIcon,
  UserGroupIcon,
} from '@heroicons/react/16/solid'

export function idleTableIconKind(icon?: string) {
  const name = (icon ?? '').trim().toLowerCase()
  if (name === 'puzzle-piece' || name === 'puzzle') return 'puzzle'
  if (name === 'chat' || name === 'comment' || name === 'comments' || name === 'chat-bubble-bottom-center-text') return 'comment'
  if (name === 'chat-bubble' || name === 'chat-bubble-left-right') return 'chat'
  if (name === 'check-circle' || name === 'check' || name === 'clipboard-document-list' || name === 'clipboard') return 'check'
  if (name === 'cursor' || name === 'cursor-arrow-rays') return 'cursor'
  if (name === 'academic-cap' || name === 'skill' || name === 'skills') return 'skill'
  if (name === 'document' || name === 'document-text' || name === 'page') return 'page'
  if (name === 'bolt' || name === 'zap') return 'bolt'
  if (name === 'tag' || name === 'rectangle-stack' || name === 'collection') return 'tag'
  if (name === 'circle-stack' || name === 'data' || name === 'database') return 'data'
  if (name === 'users' || name === 'user-group' || name === 'member' || name === 'members') return 'users'
  return 'table'
}

export function TableGlyph({ icon, className = 'size-4' }: { icon?: string; className?: string }) {
  const name = (icon ?? '').trim().toLowerCase()
  if (name === 'puzzle-piece' || name === 'puzzle') return <PuzzlePieceIcon aria-hidden className={className} />
  if (name === 'chat' || name === 'comment' || name === 'comments' || name === 'chat-bubble-bottom-center-text') {
    return <ChatBubbleBottomCenterTextIcon aria-hidden className={className} />
  }
  if (name === 'chat-bubble' || name === 'chat-bubble-left-right') {
    return <ChatBubbleLeftRightIcon aria-hidden className={className} />
  }
  if (name === 'check-circle' || name === 'check' || name === 'clipboard-document-list' || name === 'clipboard') {
    return <CheckCircleIcon aria-hidden className={className} />
  }
  if (name === 'cursor' || name === 'cursor-arrow-rays') {
    return <CursorArrowRaysIcon aria-hidden className={className} />
  }
  if (name === 'academic-cap' || name === 'skill' || name === 'skills') return <AcademicCapIcon aria-hidden className={className} />
  if (name === 'document' || name === 'document-text' || name === 'page') return <DocumentIcon aria-hidden className={className} />
  if (name === 'bolt' || name === 'zap') return <BoltIcon aria-hidden className={className} />
  if (name === 'trash' || name === 'recycle') return <TrashIcon aria-hidden className={className} />
  if (name === 'link' || name === 'mcp') return <LinkIcon aria-hidden className={className} />
  if (name === 'bell') return <BellIcon aria-hidden className={className} />
  if (name === 'eye') return <EyeIcon aria-hidden className={className} />
  if (name === 'tag' || name === 'rectangle-stack' || name === 'collection') return <TagIcon aria-hidden className={className} />
  if (name === 'rectangle-group' || name === 'squares-2x2' || name === 'widgets') return <RectangleGroupIcon aria-hidden className={className} />
  if (name === 'circle-stack' || name === 'data' || name === 'database') return <CircleStackIcon aria-hidden className={className} />
  if (name === 'users' || name === 'user-group' || name === 'member' || name === 'members') {
    return <UserGroupIcon aria-hidden className={className} />
  }
  return <TableCellsIcon aria-hidden className={className} />
}
