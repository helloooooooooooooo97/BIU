import type { DragEvent } from 'react'

export function runWithBoolFlag(flagRef: { current: boolean }, fn: () => void) {
  flagRef.current = true
  try {
    fn()
  } finally {
    flagRef.current = false
  }
}

export function handleComposerFormDragOver(event: DragEvent<HTMLFormElement>) {
  if ([...(event.dataTransfer?.types ?? [])].includes('Files')) {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
}
