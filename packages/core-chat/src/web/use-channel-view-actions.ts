import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { ChannelMessageView, ChannelSummary, ForumPostStatus } from '../shared/channel-types.ts'
import {
  autoNameChannel,
  decideChannelApproval,
  editChannelMessage,
  setChannelThreadFollow,
  syncChannelToAgent,
  updateForumPost,
} from './channel-store.ts'
import {
  recallChannelMessageSafe,
  renameChannelSafe,
  runAsyncWithFinally,
} from './channel-view-helpers.ts'

export function useChannelViewActions({
  channelId,
  channel,
  isDm,
  canManageMembers,
  myAccountId,
  activeThreadRootId,
  isThreadFollowed,
  headerMenuRef,
  setError,
}: {
  channelId: string
  channel: ChannelSummary | undefined
  isDm: boolean
  canManageMembers: boolean
  myAccountId: string
  activeThreadRootId: string | null
  isThreadFollowed: boolean
  headerMenuRef: RefObject<HTMLDivElement | null>
  setError: (msg: string) => void
}) {
  const [replyTo, setReplyTo] = useState<ChannelMessageView | null>(null)
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null)
  const [recalledDrafts, setRecalledDrafts] = useState<Record<string, string>>({})
  const [editingDraft, setEditingDraft] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false)
  const [msgMenu, setMsgMenu] = useState<{ msg: ChannelMessageView; top: number; left: number } | null>(null)
  const [reactPickerMsgId, setReactPickerMsgId] = useState<string | null>(null)
  const [decidingApproval, setDecidingApproval] = useState<string | null>(null)
  const [namingTitle, setNamingTitle] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [syncedMsgIds, setSyncedMsgIds] = useState<Record<string, boolean>>({})
  const [togglingThreadFollow, setTogglingThreadFollow] = useState(false)
  const [updatingForumStatus, setUpdatingForumStatus] = useState(false)

  const editingDraftRef = useRef(editingDraft)

  const resetActionState = useCallback(() => {
    setReplyTo(null)
    setEditingMsgId(null)
    setHeaderMenuOpen(false)
    setMsgMenu(null)
  }, [])

  useEffect(() => {
    if (!headerMenuOpen && !msgMenu) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (headerMenuOpen && headerMenuRef.current && target && !headerMenuRef.current.contains(target)) {
        setHeaderMenuOpen(false)
      }
      if (msgMenu) {
        const el = target instanceof Element ? target.closest('[data-testid="channel-msg-more-menu"]') : null
        if (!el) setMsgMenu(null)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setHeaderMenuOpen(false)
        setMsgMenu(null)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [headerMenuOpen, msgMenu])

  const handleEditingDraftChange = useCallback((next: string) => {
    editingDraftRef.current = next
    setEditingDraft(next)
  }, [])

  const commitEditMessage = useCallback(
    async (msgId: string) => {
      const next = editingDraftRef.current.trim()
      if (!next || savingEdit) return
      setSavingEdit(true)
      setError('')
      await runAsyncWithFinally(
        async () => {
          await editChannelMessage(channelId, msgId, next)
          setEditingMsgId(null)
          handleEditingDraftChange('')
        },
        () => setSavingEdit(false),
        (err) => setError(err instanceof Error ? err.message : String(err)),
      )
    },
    [channelId, handleEditingDraftChange, savingEdit, setError],
  )

  const handleRecallMessage = useCallback(
    async (target: ChannelMessageView) => {
      setError('')
      const originalText = target.text?.trim() ? target.text : ''
      const isOwnText =
        Boolean(originalText) &&
        target.senderType === 'account' &&
        Boolean(myAccountId) &&
        target.senderId === myAccountId
      const res = await recallChannelMessageSafe(channelId, target.id)
      if (!res.ok) {
        setError(res.error)
        return
      }
      if (isOwnText) {
        setRecalledDrafts((prev) => ({ ...prev, [target.id]: originalText }))
      }
      if (editingMsgId === target.id) setEditingMsgId(null)
    },
    [channelId, editingMsgId, myAccountId, setError],
  )

  const handleApproval = useCallback(
    async (approvalId: string, allow: boolean) => {
      setDecidingApproval(approvalId)
      await runAsyncWithFinally(
        () => decideChannelApproval(approvalId, allow),
        () => setDecidingApproval(null),
        (err) => setError(err instanceof Error ? err.message : String(err)),
      )
    },
    [setError],
  )

  const clearReplyTo = useCallback(() => setReplyTo(null), [])
  const handleCancelEdit = useCallback(() => setEditingMsgId(null), [])
  const handleToggleReactPicker = useCallback(
    (msgId: string) => setReactPickerMsgId((cur) => (cur === msgId ? null : msgId)),
    [],
  )
  const handleCloseReactPicker = useCallback(() => setReactPickerMsgId(null), [])
  const handleOpenMsgMenu = useCallback(
    (msg: ChannelMessageView, top: number, left: number) =>
      setMsgMenu((cur) => (cur?.msg.id === msg.id ? null : { msg, top, left })),
    [],
  )
  const handleCloseMsgMenu = useCallback(() => setMsgMenu(null), [])

  const handleStartEditMessage = useCallback(
    (targetMsg: ChannelMessageView) => {
      setEditingMsgId(targetMsg.id)
      handleEditingDraftChange(targetMsg.text)
    },
    [handleEditingDraftChange],
  )

  const handleSyncMsgToAgent = useCallback(
    (targetMsg: ChannelMessageView) => {
      void syncChannelToAgent(channelId, targetMsg.senderId, targetMsg.id)
        .then(() => {
          setSyncedMsgIds((prev) => ({ ...prev, [targetMsg.id]: true }))
          window.setTimeout(() => {
            setSyncedMsgIds((prev) => ({ ...prev, [targetMsg.id]: false }))
          }, 1800)
        })
        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
    },
    [channelId, setError],
  )

  const handleUpdateActiveForumStatus = useCallback(
    async (nextStatus: ForumPostStatus) => {
      if (!activeThreadRootId || updatingForumStatus) return
      setUpdatingForumStatus(true)
      setError('')
      await runAsyncWithFinally(
        () => updateForumPost(channelId, activeThreadRootId, { postStatus: nextStatus }),
        () => setUpdatingForumStatus(false),
        (err) => setError(err instanceof Error ? err.message : String(err)),
      )
    },
    [activeThreadRootId, channelId, setError, updatingForumStatus],
  )

  const handleToggleThreadFollow = useCallback(() => {
    if (!activeThreadRootId || togglingThreadFollow) return
    setTogglingThreadFollow(true)
    setError('')
    void setChannelThreadFollow(channelId, activeThreadRootId, !isThreadFollowed)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setTogglingThreadFollow(false))
  }, [activeThreadRootId, channelId, isThreadFollowed, setError, togglingThreadFollow])

  const handleAutoName = useCallback(async () => {
    if (isDm || namingTitle) return
    setNamingTitle(true)
    await runAsyncWithFinally(
      () => autoNameChannel(channelId),
      () => setNamingTitle(false),
      () => {
        /* ignore */
      },
    )
  }, [channelId, isDm, namingTitle])

  const handleStartEditTitle = useCallback(() => {
    if (isDm || !canManageMembers || !channel) return
    setTitleDraft(channel.name)
    setEditingTitle(true)
  }, [canManageMembers, channel, isDm])

  const commitTitleEdit = useCallback(async () => {
    setEditingTitle(false)
    const next = titleDraft.trim()
    if (!next || next === (channel?.name ?? '').trim()) return
    await renameChannelSafe(channelId, next)
  }, [channel?.name, channelId, titleDraft])

  return {
    replyTo,
    setReplyTo,
    clearReplyTo,
    editingMsgId,
    recalledDrafts,
    editingDraft,
    savingEdit,
    headerMenuOpen,
    setHeaderMenuOpen,
    msgMenu,
    setMsgMenu,
    reactPickerMsgId,
    decidingApproval,
    namingTitle,
    editingTitle,
    setEditingTitle,
    titleDraft,
    setTitleDraft,
    syncedMsgIds,
    togglingThreadFollow,
    updatingForumStatus,
    resetActionState,
    handleEditingDraftChange,
    commitEditMessage,
    handleRecallMessage,
    handleApproval,
    handleCancelEdit,
    handleToggleReactPicker,
    handleCloseReactPicker,
    handleOpenMsgMenu,
    handleCloseMsgMenu,
    handleStartEditMessage,
    handleSyncMsgToAgent,
    handleUpdateActiveForumStatus,
    handleToggleThreadFollow,
    handleAutoName,
    handleStartEditTitle,
    commitTitleEdit,
  }
}
