import { useEffect, useMemo, useState } from 'react'
import { ArrowPathIcon, CpuChipIcon, UserIcon } from '@heroicons/react/16/solid'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import { apiFetch } from '@biu/web-client/api-client'
import { onAppEvents } from '@biu/web-client/app-events'
import { resolveSessionMascot, SidebarMascot } from '@biu/public-mascot'
import { asPerson, asPersonList, personKey, type PersonValue } from '@biu/type-file-system'
import { PickOption, PickPanel } from '@biu/biu-ui/db-search'
import { AGENTS_COLLECTION_PATH, WORKSPACE_MEMBERS_COLLECTION_PATH } from './database-path.ts'
import { listCollection } from './db-client.ts'
import { showRecordInInspector } from './inspector-db-route.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'
import { useT } from '@biu/public-i18n/react'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { profileDisplayName } from '@biu/web-client/workspace-profile'
import { FS_NAMESPACE } from './locales/index.ts'

type ChatPerson = {
  id: string
  name: string
  mascot?: { shape: string; color: string; eye?: number }
}

type MemberPerson = {
  id: string
  name: string
  email: string
  avatar?: string
}

let agentsInflight: Promise<ChatPerson[]> | null = null
let agentsListed: ChatPerson[] | null = null
let agentsListedAt = 0
const AGENTS_TTL_MS = 8000

let membersInflight: Promise<MemberPerson[]> | null = null
let membersListed: MemberPerson[] | null = null
let membersListedAt = 0
const MEMBERS_TTL_MS = 8000
let memberDirCache: Map<string, MemberPerson> | null = null
let memberDirLoadedAt = 0
let memberDirInflight: Promise<Map<string, MemberPerson>> | null = null

let cacheGen = 0

function invalidateMembersCache() {
  cacheGen += 1
  agentsListed = null
  agentsListedAt = 0
  agentsInflight = null
  membersListed = null
  membersListedAt = 0
  membersInflight = null
  memberDirCache = null
  memberDirLoadedAt = 0
  memberDirInflight = null
}

registerWorkspaceCache('person-cell', invalidateMembersCache)

function loadMemberDirectory(): Promise<Map<string, MemberPerson>> {
  if (memberDirCache && Date.now() - memberDirLoadedAt < MEMBERS_TTL_MS) return Promise.resolve(memberDirCache)
  if (memberDirInflight) return memberDirInflight
  const startGen = cacheGen
  const params = new URLSearchParams({
    path: WORKSPACE_MEMBERS_COLLECTION_PATH,
    limit: '500',
    columns: 'title,email,avatar',
  })
  const req = apiFetch(`/api/db/list?${params.toString()}`)
    .then(async (res) => {
      if (!res.ok) return new Map<string, MemberPerson>()
      const page = (await res.json()) as { items?: Array<Record<string, unknown>> }
      const map = new Map<string, MemberPerson>()
      for (const item of page?.items ?? []) {
        const id = String(item?.id ?? '').trim()
        if (!id) continue
        const email = String(item.email ?? '').trim()
        const name = String(item.title ?? '').trim() || String(item.name ?? '').trim() || email || id.slice(0, 8)
        const avatar = typeof item.avatar === 'string' ? item.avatar.trim() : ''
        map.set(id, { id, name, email, ...(avatar ? { avatar } : {}) })
      }
      if (cacheGen === startGen) {
        memberDirCache = map
        memberDirLoadedAt = Date.now()
      }
      return map
    })
    .catch(() => new Map<string, MemberPerson>())
    .finally(() => {
      if (memberDirInflight === req) memberDirInflight = null
    })
  memberDirInflight = req
  return req
}

export function useMemberDirectory(enabled: boolean): ReadonlyMap<string, MemberPerson> {
  const [members, setMembers] = useState<Map<string, MemberPerson>>(() => memberDirCache ?? new Map())

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const sync = () => {
      void loadMemberDirectory().then((map) => {
        if (!cancelled) setMembers(map)
      })
    }
    const onAccountChange = () => {
      invalidateMembersCache()
      sync()
    }
    sync()
    const off = onAppEvents(['biu:account-token', 'biu:workspace-profile'], onAccountChange)
    return () => {
      cancelled = true
      off()
    }
  }, [enabled])

  return members
}

export function personInspectTarget(person: PersonValue): { collection: string; recordId: string } | null {
  if (person.kind === 'agent') {
    const recordId = String(person.sessionId ?? '').trim()
    return recordId ? { collection: AGENTS_COLLECTION_PATH, recordId } : null
  }
  if (person.kind === 'user') {
    const recordId = String(person.accountId ?? '').trim()
    return recordId ? { collection: WORKSPACE_MEMBERS_COLLECTION_PATH, recordId } : null
  }
  return null
}

function openPersonInInspector(person: PersonValue) {
  const target = personInspectTarget(person)
  if (!target) return
  showRecordInInspector(target.collection, target.recordId)
}

export async function loadAgents(): Promise<ChatPerson[]> {
  if (agentsListed && Date.now() - agentsListedAt < AGENTS_TTL_MS) return agentsListed
  if (agentsInflight) return agentsInflight
  const startGen = cacheGen
  const request = listCollection({
    path: AGENTS_COLLECTION_PATH,
    limit: 500,
    sortField: 'updatedAt',
    sortDir: 'desc',
    columns: ['title', 'mascot'],
  })
    .then((page) => {
      const rows = page.items
        .filter((item) => typeof item?.id === 'string' && item.id)
        .map((item) => {
          const id = String(item.id)
          const mascot =
            item.mascot && typeof item.mascot === 'object' && !Array.isArray(item.mascot)
              ? (item.mascot as ChatPerson['mascot'])
              : undefined
          return {
            id,
            name: String(item.title ?? '').trim() || id.slice(0, 8),
            ...(mascot ? { mascot } : {}),
          }
        })
      if (cacheGen === startGen) {
        agentsListed = rows
        agentsListedAt = Date.now()
      }
      return rows
    })
    .finally(() => {
      if (agentsInflight === request) agentsInflight = null
    })
  agentsInflight = request
  return request
}

export async function loadMembers(): Promise<MemberPerson[]> {
  if (membersListed && Date.now() - membersListedAt < MEMBERS_TTL_MS) return membersListed
  if (membersInflight) return membersInflight
  const startGen = cacheGen
  const request = listCollection({
    path: WORKSPACE_MEMBERS_COLLECTION_PATH,
    limit: 500,
    sortField: 'title',
    sortDir: 'asc',
    columns: ['title', 'email', 'avatar'],
  })
    .then((page) => {
      const rows = page.items
        .filter((item) => typeof item?.id === 'string' && item.id)
        .map((item) => {
          const id = String(item.id)
          const email = String(item.email ?? '').trim()
          const name = String(item.title ?? '').trim() || String(item.name ?? '').trim() || email || id.slice(0, 8)
          const avatar = typeof item.avatar === 'string' ? item.avatar.trim() : ''
          return { id, name, email, ...(avatar ? { avatar } : {}) }
        })
      if (cacheGen === startGen) {
        membersListed = rows
        membersListedAt = Date.now()
      }
      return rows
    })
    .catch(() => [])
    .finally(() => {
      if (membersInflight === request) membersInflight = null
    })
  membersInflight = request
  return request
}

function isBiuOfficialPerson(person: PersonValue): boolean {
  if (person.kind !== 'user' || person.accountId) return false
  const name = person.name.trim()
  return name === 'BIU官方' || name === 'BIU 团队' || name === 'BIU团队' || name === 'BIU Team'
}

export function PersonFace({ value, empty = '' }: { value: unknown; empty?: string }) {
  const t = useT(FS_NAMESPACE)
  const profile = useWorkspaceProfile()
  const people = asPersonList(value)
  const hasUserWithAccount = people.some((person) => person.kind === 'user' && Boolean(person.accountId))
  const membersById = useMemberDirectory(hasUserWithAccount)

  if (!people.length) {
    return empty ? (
      <span className="fsdb-person is-empty">
        <UserIcon aria-hidden className="size-[14px]" />
        {empty}
      </span>
    ) : null
  }

  return (
    <span className="fsdb-person-list">
      {people.map((person) => {
        const isOfficial = isBiuOfficialPerson(person)
        const member = person.kind === 'user' && person.accountId ? membersById.get(person.accountId) : undefined
        const isCurrentProfile = Boolean(person.kind === 'user' && profile.accountId && person.accountId === profile.accountId)
        const liveUser =
          !isOfficial &&
          person.kind === 'user' &&
          (isCurrentProfile || person.name === '用户' || (profile.name && person.name === profile.name))
        const label =
          (isCurrentProfile ? (profile.name || profile.fallbackName) : '') ||
          member?.name ||
          (liveUser ? profileDisplayName(profile) : person.name) ||
          empty
        const personAvatar =
          person.kind === 'user'
            ? (isCurrentProfile && profile.hydrated
                ? profile.avatar
                : (member?.avatar || (typeof person.avatar === 'string' ? person.avatar.trim() : '') || (liveUser ? profile.avatar : '')))
            : ''
        const body = (
          <>
            {person.kind === 'agent' && (person.sessionId || person.mascot) ? (
              <span className="fsdb-person-face" aria-hidden>
                <SidebarMascot
                  size={18}
                  sessionId={person.sessionId || person.name}
                  identity={resolveSessionMascot(person.sessionId || person.name, person.mascot)}
                  title={label || person.sessionId}
                />
              </span>
            ) : person.kind === 'system' ? (
              <span className="fsdb-person-avatar" aria-hidden>
                <CpuChipIcon className="size-[14px]" />
              </span>
            ) : personAvatar ? (
              <img className="fsdb-person-photo" src={personAvatar} alt="" />
            ) : isOfficial ? (
              <BiuOfficialAvatar size={18} className="fsdb-person-photo" />
            ) : (
              <AiAvatar
                seed={person.accountId || label || person.name || 'biu-ai'}
                size={18}
                className="fsdb-person-photo"
              />
            )}
            {label ? <span className="fsdb-person-name">{label}</span> : null}
          </>
        )
        const inspect = personInspectTarget(person)
        if (inspect) {
          return (
            <button
              key={personKey(person) || person.name}
              type="button"
              className="fsdb-person is-link"
              title={label ? t('person.openInInspectorWithName', { name: label }) : t('person.openInInspector')}
              onClick={(event) => {
                event.stopPropagation()
                openPersonInInspector(person)
              }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              {body}
            </button>
          )
        }
        if (person.url) {
          return (
            <a
              key={personKey(person) || person.name}
              className="fsdb-person is-link"
              href={person.url}
              title={label || undefined}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => event.stopPropagation()}
            >
              {body}
            </a>
          )
        }
        return (
          <span key={personKey(person) || person.name} className="fsdb-person" title={label || undefined}>
            {body}
          </span>
        )
      })}
    </span>
  )
}

export function PersonPickPanel({
  value,
  onChange,
  onPicked,
}: {
  value: unknown
  onChange: (next: PersonValue) => void
  onPicked?: () => void
}) {
  const t = useT(FS_NAMESPACE)
  const current = asPerson(value)
  const selected = personKey(current)
  const [members, setMembers] = useState<MemberPerson[]>([])
  const [people, setPeople] = useState<ChatPerson[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void Promise.all([loadMembers(), loadAgents()])
      .then(([nextMembers, nextAgents]) => {
        if (cancelled) return
        setMembers(nextMembers)
        setPeople(nextAgents)
      })
      .catch(() => {
        if (cancelled) return
        setMembers([])
        setPeople([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const q = query.trim().toLowerCase()
  const visibleMembers = useMemo(
    () =>
      members.filter(
        (item) =>
          !q ||
          item.name.toLowerCase().includes(q) ||
          item.email.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q),
      ),
    [members, q],
  )
  const visibleAgents = useMemo(
    () =>
      people.filter(
        (item) => !q || item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q),
      ),
    [people, q],
  )

  function pick(next: PersonValue) {
    onChange(next)
    onPicked?.()
  }

  function pickFirst() {
    const member = visibleMembers[0]
    if (member) {
      pick({ kind: 'user', name: member.name, accountId: member.id })
      return
    }
    const agent = visibleAgents[0]
    if (agent) {
      pick({
        kind: 'agent',
        name: agent.name,
        sessionId: agent.id,
        ...(agent.mascot ? { mascot: agent.mascot } : {}),
      })
    }
  }

  return (
    <PickPanel
      className="fsdb-person-pick"
      query={query}
      onQuery={setQuery}
      placeholder={t('person.searchPlaceholder')}
      onEnter={pickFirst}
      empty={
        loading ? (
          <div className="fsdb-person-loading">
            <ArrowPathIcon className="size-[14px] fsdb-spin" aria-hidden />
            {t('person.loading')}
          </div>
        ) : !visibleMembers.length && !visibleAgents.length ? (
          <div className="fsdb-person-loading">{t('person.empty')}</div>
        ) : null
      }
    >
      {visibleMembers.map((member) => (
        <PickOption
          key={`user:${member.id}`}
          value={`user:${member.id}`}
          className="fsdb-person-option"
          selected={selected === `user:${member.id}`}
          onClick={() => pick({ kind: 'user', name: member.name, accountId: member.id })}
        >
          {member.avatar ? (
            <img className="fsdb-person-photo" src={member.avatar} alt="" />
          ) : (
            <AiAvatar
              seed={member.id || member.name || member.email || 'biu-ai'}
              size={18}
              className="fsdb-person-photo"
            />
          )}
          <span className="fsdb-person-name">{member.name}</span>
        </PickOption>
      ))}
      {visibleAgents.map((person) => (
        <PickOption
          key={person.id}
          value={person.id}
          className="fsdb-person-option"
          selected={selected === person.id}
          onClick={() =>
            pick({
              kind: 'agent',
              name: person.name,
              sessionId: person.id,
              ...(person.mascot ? { mascot: person.mascot } : {}),
            })
          }
        >
          <span className="fsdb-person-face" aria-hidden>
            <SidebarMascot
              size={18}
              sessionId={person.id}
              identity={resolveSessionMascot(person.id, person.mascot)}
              title={person.name}
            />
          </span>
          <span className="fsdb-person-name">{person.name}</span>
        </PickOption>
      ))}
    </PickPanel>
  )
}
