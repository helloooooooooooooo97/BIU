import type { Context } from 'cordis'
import { currentPromptLocale } from '@biu/host-runtime/data-paths'
import { hostnameOf, presentFetch, presentSearch } from './present.ts'
import type { WebSearchResult } from './types.ts'

export { hostnameOf, presentFetch, presentSearch }

export const MAX_SEARCH_QUERIES = 5

const WEB_ACCESS_PROMPT_ZH =
  '网上资料用 web_search（不知道 URL 时）；已知链接用 web_fetch。不要用 bash curl/wget 搜网页。引用时写成 markdown 链接。页面插图：web_search 只给网页链接；先 web_fetch 正文页看返回的 images（og:image / img），再 web_fetch 图片 URL。图片会落到本地 file.path，不要读成正文。然后 db_media write from=该路径，db_content 插入 ![说明](/api/db/file/<文件名>)。'

const WEB_ACCESS_PROMPT_EN =
  'Use web_search to look up online information when you do not know the URL; use web_fetch for known URLs. Do not use bash curl/wget to search web pages. Cite sources as markdown links. Page images: web_search returns webpage URLs only; call web_fetch on the article page first to inspect returned images (og:image / img), then web_fetch the image URL. Downloaded images are saved to local file.path — do not read them as text; call db_media write from=<path>, then insert ![alt](/api/db/file/<name>) via db_content.'

export function registerWebTools(ctx: Context) {
  ctx.systemPrompt.register('web.access', () =>
    currentPromptLocale() === 'en-US' ? WEB_ACCESS_PROMPT_EN : WEB_ACCESS_PROMPT_ZH,
  )

  ctx.tools.register({
    name: 'web_search',
    description:
      '在网上搜索当前信息。不知道 URL 时用这个：传 queries 数组（可单条或多条批量搜，单次最多 5 条）或单条 query 字符串别名，返回去重后的标题、链接和摘要。需要读正文再对链接调用 web_fetch。',
    parameters: {
      type: 'object',
      properties: {
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: `搜索词数组（至少一条非空字符串，最多 ${MAX_SEARCH_QUERIES} 条）；省略时可改传 query`,
        },
        query: {
          type: 'string',
          description: '可选单条搜索词别名；未传 queries 时等价于 queries: [query]',
        },
      },
    },
    execution: 'parallel',
    execute: async (args, signal) => {
      const rawQueries = args.queries !== undefined ? args.queries : typeof args.query === 'string' ? [args.query] : []
      const queries = collectQueries(rawQueries)
      if (!queries.length) throw new Error('queries (or query) must include at least one non-empty string')
      const maxResults = ctx.web.searchMaxResults()
      const batches: WebSearchResult[] = []
      for (const query of queries) {
        batches.push(await ctx.web.search({ query, maxResults }, signal))
        ctx.tools.report(presentSearch(queries, batches))
      }
      return presentSearch(queries, batches)
    },
  })

  ctx.tools.register({
    name: 'web_fetch',
    description:
      '抓取一个已知的公开 http(s) URL。网页：抽出可读正文，并尽量带上 images（页面里的图片链接）；可传 extract=images 只取图片链接或 max_chars 限制正文长度省 token。图片 URL（png/jpg/gif/webp 等）：下载到本地，返回 file.path / file.mime / file.bytes，不要当正文读。插图：web_fetch 图片 → db_media write from=file.path → db_content 写 ![说明](/api/db/file/<name>)。搜资料请用 web_search。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'https 链接' },
        extract: {
          type: 'string',
          enum: ['all', 'text', 'images'],
          description: '可选：all（默认，正文+图片）| text（仅正文）| images（仅图片链接，省正文 token）',
        },
        max_chars: {
          type: 'integer',
          description: '可选：正文最大返回字符数，超出截断',
        },
      },
      required: ['url'],
    },
    execution: 'parallel',
    execute: async (args, signal) => {
      const presented = presentFetch(await ctx.web.fetch({ url: String(args.url ?? '') }, signal))
      const extract = typeof args.extract === 'string' ? args.extract : 'all'
      const maxChars = typeof args.max_chars === 'number' && args.max_chars > 0 ? args.max_chars : 0
      const text =
        extract === 'images'
          ? ''
          : maxChars && presented.text.length > maxChars
            ? `${presented.text.slice(0, maxChars)}\n... [truncated ${presented.text.length - maxChars} chars]`
            : presented.text
      return {
        url: presented.url,
        status: presented.status,
        title: presented.title,
        ...(extract !== 'images' ? { text } : {}),
        ...(presented.file ? { file: presented.file } : {}),
        ...(extract !== 'text' && presented.images?.length ? { images: presented.images } : {}),
        truncated: presented.truncated || Boolean(maxChars && presented.text.length > maxChars),
      }
    },
  })
}

function collectQueries(raw: unknown) {
  const out: string[] = []
  const seen = new Set<string>()
  if (!Array.isArray(raw)) return out
  for (const value of raw) {
    const text = String(value ?? '').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= MAX_SEARCH_QUERIES) break
  }
  return out
}
