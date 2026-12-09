import { useCallback, type ReactNode } from 'react'
import type { Context } from 'cordis'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { createExternalStore } from '@biu/web-client/external-store'
import { BrandMascot } from '@biu/public-mascot'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { useT } from '@biu/public-i18n/react'
import type { ShareSnapshot } from '../share-snapshot.ts'
import { FS_NAMESPACE } from './locales/index.ts'

const extras = new Map<string, () => ReactNode>()
const shareOwnerExtrasStore = createExternalStore<Array<[string, () => ReactNode]>>([])

function emitShareOwnerExtras() {
  shareOwnerExtrasStore.set([...extras.entries()])
}

export function listShareOwnerExtras() {
  return shareOwnerExtrasStore.getSnapshot()
}

/** 分享页右下角名片扩展点：联系方式、slogan 等由插件挂上来。传入 ctx 时随插件 Fiber 自动回收。 */
export function registerShareOwnerExtra(id: string, render: () => ReactNode, ctx?: Context) {
  const mount = () => {
    extras.set(id, render)
    emitShareOwnerExtras()
    return () => {
      if (extras.get(id) === render) {
        extras.delete(id)
        emitShareOwnerExtras()
      }
    }
  }
  if (ctx) {
    return ctx.effect(mount, `share-owner-extra:${id}`)
  }
  return mount()
}

export function ShareOwnerCorner({
  owner,
  open,
  onOpenChange,
}: {
  owner?: ShareSnapshot['owner']
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useT(FS_NAMESPACE)
  const name = owner?.name?.trim() || t('share.owner.fallbackName')
  const slogan = owner?.slogan?.trim()
  const avatarSeed = owner?.accountId?.trim() || owner?.name?.trim() || ''
  const extraItems = shareOwnerExtrasStore.useSnapshot()
  const close = useCallback(() => onOpenChange(false), [onOpenChange])

  return (
    <div className="fsdb-share-owner-corner" data-testid="fsdb-share-owner">
      <button
        type="button"
        className={`brand-corner-mascot-btn${open ? ' is-active' : ''}`}
        title={name}
        aria-label={name}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-dock-tip={open ? undefined : name}
        data-testid="fsdb-share-owner-toggle"
        onClick={() => onOpenChange(!open)}
      >
        {owner?.avatar ? (
          <img className="fsdb-share-owner-face" src={owner.avatar} alt="" data-testid="fsdb-share-owner-face" />
        ) : avatarSeed ? (
          <span className="fsdb-share-owner-face" data-testid="fsdb-share-owner-face" aria-hidden>
            <AiAvatar seed={avatarSeed} size={36} className="fsdb-share-owner-face" />
          </span>
        ) : (
          <BrandMascot className="size-9" />
        )}
      </button>
      {open ? (
        <HeadlessDismiss onDismiss={close}>
          <div
            className="fsdb-share-owner-card"
            role="dialog"
            aria-label={name}
            data-testid="fsdb-share-owner-card"
            data-share-owner-card
          >
            <div className="fsdb-share-owner-card-head">
              {owner?.avatar ? (
                <img className="fsdb-share-owner-card-photo" src={owner.avatar} alt="" />
              ) : avatarSeed ? (
                <AiAvatar seed={avatarSeed} size={40} className="fsdb-share-owner-card-photo" />
              ) : (
                <span className="fsdb-share-owner-card-initial" aria-hidden>
                  {name.slice(0, 1)}
                </span>
              )}
              <div className="fsdb-share-owner-card-copy">
                <strong>{name}</strong>
                {slogan ? <p>{slogan}</p> : null}
              </div>
            </div>
            <div className="fsdb-share-owner-extras" data-share-owner-extras>
              {extraItems.map(([id, render]) => (
                <div key={id} data-share-owner-extra={id}>
                  {render()}
                </div>
              ))}
            </div>
          </div>
        </HeadlessDismiss>
      ) : null}
    </div>
  )
}
