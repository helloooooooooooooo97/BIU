import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { runWithFinally } from '@biu/web-client/async-utils'
import type { ChannelAttachment } from '../../shared/channel-types.ts'
import {
  MAX_CHANNEL_ATTACHMENTS,
  revokeObjectUrlSafe,
  uploadChannelFileList,
} from './types-and-helpers.ts'

export function useComposerAttachments({
  channelId,
  onError,
}: {
  channelId: string
  onError: (message: string) => void
}) {
  const previewUrlsRef = useRef(new Map<string, string>())
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({})
  const [attachments, setAttachments] = useState<ChannelAttachment[]>([])
  const [uploadingFiles, setUploadingFiles] = useState(0)

  const revokePreviewUrl = useCallback((id: string) => {
    const url = previewUrlsRef.current.get(id)
    if (!url) return
    previewUrlsRef.current.delete(id)
    setPreviewUrls((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
    revokeObjectUrlSafe(url)
  }, [])

  const revokeAllPreviewUrls = useCallback((resetState = true) => {
    for (const url of previewUrlsRef.current.values()) {
      revokeObjectUrlSafe(url)
    }
    previewUrlsRef.current.clear()
    if (resetState) setPreviewUrls({})
  }, [])

  // 卸载清理本地图片预览 URL
  useEffect(
    () => () => {
      revokeAllPreviewUrls(false)
    },
    [revokeAllPreviewUrls],
  )

  const uploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter((f) => f && f.size > 0)
      if (list.length === 0) return
      onError('')
      setUploadingFiles((c) => c + list.length)
      await runWithFinally(
        () =>
          uploadChannelFileList(
            channelId,
            list,
            (uploaded, blobUrl) => {
              if (blobUrl) {
                previewUrlsRef.current.set(uploaded.id, blobUrl)
                setPreviewUrls((prev) => ({ ...prev, [uploaded.id]: blobUrl }))
              }
              setAttachments((prev) => [...prev, uploaded].slice(0, MAX_CHANNEL_ATTACHMENTS))
            },
            onError,
          ),
        () => {
          setUploadingFiles((c) => Math.max(0, c - list.length))
        },
      )
    },
    [channelId, onError],
  )

  const imageAttachments = useMemo(
    () => attachments.filter((att) => att.kind === 'image'),
    [attachments],
  )
  const fileAttachments = useMemo(
    () => attachments.filter((att) => att.kind !== 'image'),
    [attachments],
  )

  const removeFileAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((x) => x.id !== id))
  }, [])

  const removeImageAttachment = useCallback(
    (index: number) => {
      const target = imageAttachments[index]
      if (!target) return
      revokePreviewUrl(target.id)
      setAttachments((prev) => prev.filter((x) => x.id !== target.id))
    },
    [imageAttachments, revokePreviewUrl],
  )

  const removeLastAttachment = useCallback(() => {
    setAttachments((prev) => {
      const last = prev[prev.length - 1]
      if (last) revokePreviewUrl(last.id)
      return prev.slice(0, -1)
    })
  }, [revokePreviewUrl])

  const resetAttachments = useCallback(
    (resetUploading = false) => {
      revokeAllPreviewUrls()
      setAttachments([])
      if (resetUploading) setUploadingFiles(0)
    },
    [revokeAllPreviewUrls],
  )

  return {
    attachments,
    imageAttachments,
    fileAttachments,
    uploadingFiles,
    previewUrls,
    uploadFiles,
    removeFileAttachment,
    removeImageAttachment,
    removeLastAttachment,
    resetAttachments,
  }
}
