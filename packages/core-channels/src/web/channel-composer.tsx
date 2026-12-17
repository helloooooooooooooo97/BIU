import {
  forwardRef,
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react'
import { ArrowUpIcon, AtSymbolIcon, PlusIcon } from '@heroicons/react/16/solid'
import { EditorContent, type Editor } from '@tiptap/react'
import { handleComposerFormDragOver } from '@biu/core-chat/composer-helpers'
import { composerEditorReady } from '@biu/core-chat/composer-tiptap'
import { useT } from '@biu/public-i18n/react'
import { focusComposerEditor } from '@biu/web-app-shell/chat-overlay'
import { runWithFinally } from '@biu/web-client/async-utils'
import { serializeChannelComposer } from './channel-composer-tiptap.ts'
import { ChannelComposerAttachmentBar } from './channel-composer/attachment-bar.tsx'
import { ChannelMentionMenu } from './channel-composer/mention-menu.tsx'
import {
  createChannelComposerBundle,
  resolveComposerPlaceholder,
  sendChannelMessageSafe,
  type ChannelComposerHandle,
  type ChannelComposerProps,
} from './channel-composer/types-and-helpers.ts'
import { useComposerAttachments } from './channel-composer/use-composer-attachments.ts'
import { useComposerEditor } from './channel-composer/use-composer-editor.ts'
import { useComposerMentions } from './channel-composer/use-composer-mentions.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export type { ChannelComposerHandle, ChannelComposerProps } from './channel-composer/types-and-helpers.ts'

export const ChannelComposer = memo(
  forwardRef<ChannelComposerHandle, ChannelComposerProps>(function ChannelComposer(
    {
      channelId,
      threadRootId,
      isDm,
      channelKind,
      members,
      resolveAvatar,
      replyTo,
      onClearReplyTo,
      onError,
      pick,
      embed = false,
    },
    ref,
  ) {
    const t = useT(CHANNELS_I18N_NS)
    const draftKey = threadRootId ? `${channelId}:thread:${threadRootId}` : channelId
    const formRef = useRef<HTMLFormElement>(null)
    const fileInputRef = useRef<HTMLInputElement>(null)
    const editorRef = useRef<Editor | null>(null)
    const pickKeysRef = useRef(new Set<string>())
    const [sending, setSending] = useState(false)

    const placeholderText = useMemo(
      () => resolveComposerPlaceholder(t, { channelKind, isDm, members, threadRootId }),
      [channelKind, isDm, members, t, threadRootId],
    )
    const [editorBundle] = useState(() => createChannelComposerBundle(placeholderText))
    useLayoutEffect(() => {
      editorBundle.setPlaceholder(placeholderText)
    }, [editorBundle, placeholderText])

    const {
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
    } = useComposerAttachments({ channelId, onError })

    const {
      mentionSession,
      mentionIdx,
      setMentionIdx,
      mentionKeyboardNavRef,
      memberOptions,
      pageOptions,
      blockOptions,
      allMentionOptions,
      pickOption,
      openMentionPicker,
      insertMention,
      clearMentionSession,
    } = useComposerMentions({
      editorBundle,
      editorRef,
      members,
      resolveAvatar,
      pick,
      pickKeysRef,
    })

    const hasExternalChips = Boolean(replyTo) || attachments.length > 0 || uploadingFiles > 0

    const {
      editor,
      canSubmit,
      expanded,
      editorHasChips,
      setText,
      clearEditorInput,
      cancelSubmitDebounce,
    } = useComposerEditor({
      channelId,
      draftKey,
      embed,
      editorBundle,
      editorRef,
      formRef,
      pick,
      pickKeysRef,
      attachmentsCount: attachments.length,
      hasExternalChips,
      allMentionOptions,
      uploadFiles,
      removeLastAttachment,
      resetAttachments,
      clearMentionSession,
    })

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          focusComposerEditor(editorRef.current)
        },
        setText,
        uploadFiles,
        insertMention,
      }),
      [insertMention, setText, uploadFiles],
    )

    const clearInput = useCallback(() => {
      clearEditorInput()
      resetAttachments()
      clearMentionSession()
      onClearReplyTo()
    }, [clearEditorInput, clearMentionSession, onClearReplyTo, resetAttachments])

    const handleSend = useCallback(async () => {
      if (sending || uploadingFiles > 0) return
      cancelSubmitDebounce()
      const packed = serializeChannelComposer(editorRef.current)
      const body = packed.text
      if (!body && attachments.length === 0) return
      setSending(true)
      onError('')
      await runWithFinally(
        () =>
          sendChannelMessageSafe(
            channelId,
            {
              text: body,
              ...(replyTo ? { replyToId: replyTo.id } : {}),
              ...(threadRootId ? { threadRootId } : {}),
              mentions: packed.mentions,
              ...(attachments.length > 0 ? { attachments } : {}),
            },
            clearInput,
            onError,
          ),
        () => setSending(false),
      )
    }, [
      attachments,
      cancelSubmitDebounce,
      channelId,
      clearInput,
      onError,
      replyTo,
      sending,
      threadRootId,
      uploadingFiles,
    ])

    const onFormSubmit = (event: FormEvent) => {
      event.preventDefault()
      if (mentionSession !== null && allMentionOptions.length > 0) {
        const hit = allMentionOptions[mentionIdx] ?? allMentionOptions[0]
        if (hit) pickOption(hit)
        return
      }
      void handleSend()
    }

    const onFormDrop = (event: DragEvent<HTMLFormElement>) => {
      const files = event.dataTransfer?.files
      if (files && files.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        void uploadFiles(files)
      }
    }

    const hasChips = editorHasChips || hasExternalChips

    return (
      <form
        ref={formRef}
        className={`composer-pill${expanded ? ' is-expanded' : ''}${hasChips ? ' has-chips' : ''}`}
        onSubmit={onFormSubmit}
        onDragOver={handleComposerFormDragOver}
        onDrop={onFormDrop}
      >
        {/* 统一 @ 弹层：分区展示「成员与 Agent」及「页面与记录」 */}
        <ChannelMentionMenu
          mentionSession={mentionSession}
          mentionIdx={mentionIdx}
          onHoverIdx={setMentionIdx}
          mentionKeyboardNavRef={mentionKeyboardNavRef}
          memberOptions={memberOptions}
          pageOptions={pageOptions}
          blockOptions={blockOptions}
          totalCount={allMentionOptions.length}
          onPickOption={pickOption}
        />

        <ChannelComposerAttachmentBar
          replyTo={replyTo}
          onClearReplyTo={onClearReplyTo}
          fileAttachments={fileAttachments}
          imageAttachments={imageAttachments}
          uploadingFiles={uploadingFiles}
          previewUrls={previewUrls}
          onRemoveFileAttachment={removeFileAttachment}
          onRemoveImageAttachment={removeImageAttachment}
        />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          data-testid="channel-file-input"
          onChange={(e) => {
            if (e.target.files?.length) void uploadFiles(e.target.files)
            e.target.value = ''
          }}
        />

        <div className="composer-pill-row">
          <div className="composer-pill-left">
            <button
              type="button"
              className="composer-plus"
              title={t('composer.uploadTitle')}
              aria-label={t('composer.uploadAria')}
              data-testid="channel-upload-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <PlusIcon className="size-4" />
            </button>

            <button
              type="button"
              className="composer-plus"
              title={t('composer.mentionBtnTitle')}
              aria-label={t('composer.mentionBtnAria')}
              data-testid="channel-mention-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={openMentionPicker}
            >
              <AtSymbolIcon className="size-3.5" />
            </button>
          </div>

          <div className="composer-editor">
            {composerEditorReady(editor) ? (
              <EditorContent editor={editor} />
            ) : (
              <div className="composer-tiptap" data-testid="channel-composer-pending" />
            )}
          </div>

          <div className="composer-pill-right">
            <button
              type="submit"
              disabled={!canSubmit || sending || uploadingFiles > 0}
              data-testid="channel-composer-send"
              className="composer-send"
              aria-label={t('composer.sendAria')}
              title={t('composer.sendTitle')}
            >
              <ArrowUpIcon className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      </form>
    )
  }),
)
