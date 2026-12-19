import {
  Bars3BottomLeftIcon,
  CheckCircleIcon,
  DocumentIcon,
  DocumentTextIcon,
  LinkIcon,
  PaperClipIcon,
  PhotoIcon,
} from '@heroicons/react/24/outline'
import type { FieldType } from '@biu/type-file-system'

export function fieldGlyphKind(kind: FieldType) {
  if (kind === 'person') return 'person'
  if (kind === 'datetime') return 'date'
  if (kind === 'number') return 'num'
  if (kind === 'action') return 'play'
  if (kind === 'select' || kind === 'multi-select') return 'stack'
  if (kind === 'tag') return 'tag'
  if (kind === 'url') return 'link'
  if (kind === 'ref' || kind === 'multi-ref') return 'ref'
  if (kind === 'image') return 'image'
  if (kind === 'attachment') return 'attachment'
  if (kind === 'document') return 'document'
  if (kind === 'file') return 'file'
  return 'text'
}

export function FieldGlyph({ kind }: { kind: FieldType }) {
  if (kind === 'boolean') return <CheckCircleIcon aria-hidden className="fsdb-field-hero" />
  if (kind === 'url') return <LinkIcon aria-hidden className="fsdb-field-hero" />
  if (kind === 'image') return <PhotoIcon aria-hidden className="fsdb-field-hero" />
  if (kind === 'attachment') return <PaperClipIcon aria-hidden className="fsdb-field-hero" />
  if (kind === 'document') return <DocumentIcon aria-hidden className="fsdb-field-hero" />
  if (kind === 'file') return <DocumentTextIcon aria-hidden className="fsdb-field-hero" />
  if (fieldGlyphKind(kind) === 'text') return <Bars3BottomLeftIcon aria-hidden className="fsdb-field-hero" />
  return <span aria-hidden className="fsdb-field-glyph" data-kind={fieldGlyphKind(kind)} />
}
