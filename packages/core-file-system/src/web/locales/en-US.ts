import { browserEnUS } from './parts/browser-en-US.ts'
import { shareEnUS } from './parts/share-en-US.ts'
import { viewsEnUS } from './parts/views-en-US.ts'

export const fsEnUS: Record<string, string> = {
  ...browserEnUS,
  ...shareEnUS,
  ...viewsEnUS,
}

export default fsEnUS
