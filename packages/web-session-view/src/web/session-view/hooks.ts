import { useSyncExternalStore } from 'react'
import { EMPTY_SESSION_VIEW_STATE, type SessionViewState } from '../session-state-helpers.ts'
import type { SessionViewService } from './service.ts'

export type BoundSessionViewHook = (<S>(sel: (state: SessionViewState) => S) => S) & {
  source?: SessionViewService
}

export function bindSessionView(source: SessionViewService): BoundSessionViewHook {
  const hook = function useSessionView<S>(sel: (state: SessionViewState) => S): S {
    return useSyncExternalStore(source.subscribe, () => sel(source.get()), () => sel(source.get()))
  } as BoundSessionViewHook
  hook.source = source
  return hook
}

const NOOP_SESSION_VIEW_SUBSCRIBE = () => () => {}

/**
 * React 19 Compiler friendly static hook for reading SessionViewService state.
 * Accepts either a SessionViewService (or minimal `{ get, subscribe? }` test stub)
 * or a `bindSessionView(...)` hook carrying `.source`.
 */
export function useSessionViewValue<S>(
  sourceOrHook:
    | (Pick<SessionViewService, 'get'> & Partial<Pick<SessionViewService, 'subscribe'>>)
    | BoundSessionViewHook
    | null
    | undefined,
  sel: (state: SessionViewState) => S,
): S {
  const source = typeof sourceOrHook === 'function' ? sourceOrHook.source : sourceOrHook
  const subscribe = source?.subscribe ?? NOOP_SESSION_VIEW_SUBSCRIBE
  const getSnapshot = () =>
    source
      ? sel(source.get())
      : typeof sourceOrHook === 'function'
        ? sourceOrHook(sel)
        : sel(EMPTY_SESSION_VIEW_STATE)
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
