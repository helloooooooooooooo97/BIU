# 配置热插拔

主仓 **`host/` / `web/` 只留加载器**：读 `cordis.plugins.json`，按包名动态 import。插件源码在 `packages/`，包名一律 `@biu/<prefix>-<id>`。

`host/index.ts` 只做：建 Context、读 `host` 表、`plugin()`。json 解析在 `@biu/host-plugin-loader`。`hub` 是 `@biu/host-hub`，写在 `host` 表最后一项（它再去挂 `plugins` 表）。

插件包内部源码一律 `src/host/` 与/或 `src/web/`（`type-*` / `public-*` 仍用各自目录，它们不是插件）。

## 三张表

| 键 | 谁加载 | 含义 |
|---|---|---|
| `host` | `host/index.ts` | 内核（`host-http` / `host-sessions` / `host-tools` …），按数组顺序 `await plugin` |
| `web` | `web/main.tsx` ← `virtual:cordis-web-runtime` | 壳（`web-slots` / `web-app-shell` / `web-ui-hub` …） |
| `plugins` | `@biu/host-hub` + `@biu/web-ui-hub` | 可热插拔能力；json 的 `web` 字段指向 `@biu/cap-*/web` 或 `@biu/core-*/web` |

## `packages/` 前缀

`ls packages` 按字母分成六类：

- **`type-*`**：会被很多包直接 `import` 的契约（纯类型 + 纯函数）。例如 `@biu/type-session`、`@biu/type-agent-loop`、`@biu/type-http`、`@biu/type-slots`。不是插件，不进 json。`currentSessionId` / `runWithSession` 是 ALS 运行时，在 `@biu/host-sessions/scope`。
- **`public-*`**：共享库 / 公共组件，**不属于 Cordis 插件体系**，不要写进 json。例如 `@biu/public-mascot`（吉祥物）、`@biu/biu-ui`（侧栏折叠、计数、勾选框、锚点菜单、emoji 面板）。源码不必拆 `./host` / `./web` 入口。
- **`host-*`**：host 内核插件（无浏览器入口）。源码在 `src/host/`。
- **`web-*`**：web 内核插件（壳上的 slots / dock / app-modules / shell 等）。源码在 `src/web/`。
- **`core-*`**：基础能力（Chat / Pick / File System / Plugin System / Task System / Page），同一目录，**`exports` 必须把 `./host` 与 `./web` 分开**。json 写 `"package": "@biu/core-file-system/host", "web": "@biu/core-file-system/web"`。
- **`cap-*`**：能力插件，同一目录，**`exports` 必须把 `./host` 与 `./web` 分开**（禁止一个入口同时带 Node + React）。json 写 `"package": "@biu/cap-mascot-easter-egg/host"`。

json 里的 `id` 仍用短名 `chat` / `http`。命令行缝是 `host-shell`，应用壳是 `web-app-shell`。

## GitHub 公共插件商店标准（参考 VS Code `.vsix` / Obsidian Release）

商店公共插件采用**中心索引 + 预打包成品 `.zip`**（同时兼容 GitHub 仓库/子目录源码包）：

- **中心索引**：仓库根 [plugins-registry.json](../plugins-registry.json)（可通过 `BIU_PLUGIN_REGISTRY_URL` 覆盖），列出插件元数据、`version`、`minAppVersion`、`contributes`、以及 `downloadUrl` + 必填 `sha256`（或 monorepo `repo` + `ref` + `subdir`）。
- **成品包结构（标准 `.zip`）**：包含 `manifest.json`（支持 `version`、`minAppVersion`、`repository`、`license`、`contributes`）、可选 `locales/<locale>.json`、`web.js`、可选 `host.js`（云端禁止非内置）、`README.md`、`assets/`。
- **打包发布命令**：`npx tsx scripts/pack-plugin-release.mjs <plugin-id> --version 1.0.0`，生成成品 `.zip`、SHA-256 校验和及可直接提 PR 合入 `plugins-registry.json` 的 JSON 条目。
- **安装接口**：`GET /api/plugin-store/marketplace`、`POST /api/plugin-store/install-registry`、`POST /api/plugin-store/import-github`，以及 Agent 动作 `db_action /plugins/<id> action=import_github`。

## 第三方插件国际化标准（Plugin i18n）

第三方插件支持**静态清单多语言**（参考 VS Code `package.nls`）与**前端运行时多语言**（`globalThis.BiuI18n`），未提供翻译时自动回退到 `manifest.json` 默认字段，100% 兼容旧插件包。

### 1. 静态清单多语言（`locales/<locale>.json`）

在插件包根目录（本地沙箱 `.plugin-dev/<id>/`、打包产物 `.plugin/<id>/` 或 `.zip` 根目录）与 `manifest.json` 同级放置可选的 `locales/` 目录：

```text
my-plugin/
├── manifest.json
├── locales/
│   ├── zh-CN.json
│   └── en-US.json
├── web.js
└── README.md
```

支持两种写法（可混用）：

1. **VS Code `package.nls` 占位符风格**（推荐）：在 `manifest.json` 中使用 `%key%` 占位符，由宿主根据请求头 `X-Biu-Locale` / `Accept-Language` 在 `/api/snapshot`、`/api/plugin-store/marketplace`、`/api/plugins/catalog` 中按需解析：

   ```json
   // manifest.json
   {
     "id": "my-notes",
     "name": "%plugin.name%",
     "blurb": "%plugin.description%",
     "contributes": {
       "blocks": ["memo"],
       "tab": true,
       "tabTitle": "%contributes.tabTitle%",
       "titles": {
         "memo": "%contributes.titles.memo%"
       }
     }
   }
   ```

   ```json
   // locales/en-US.json
   {
     "plugin.name": "Quick Notes",
     "plugin.description": "Lightweight sticky notes plugin",
     "contributes.tabTitle": "Notes",
     "contributes.titles.memo": "Sticky Note"
   }
   ```

2. **直接字段覆盖风格**（向后兼容旧宿主）：`manifest.json` 保留默认可读文案，在 `locales/en-US.json` / `locales/zh-CN.json` 中覆盖 `name`、`description`（或 `blurb`）、`contributes.tabTitle` 与 `contributes.titles.<key>`（扁平点分键与嵌套 JSON 对象均支持）。

- **回退链**：精确 locale（如 `en-US`）→ 规范化主语言（如 `en-GB` → `en-US`、`zh-TW` → `zh-CN`）→ 语言前缀（如 `en` / `zh`）→ `manifest.json` 原始字段。
- **商店索引**：`plugins-registry.json` 中的条目还支持可选内联 `locales` 字段（结构同 `locales/<locale>.json`），使未安装的公共商店插件也能在 `/api/plugin-store/marketplace` 返回本地化名称、简介与 `contributes` 标题。

### 2. 前端运行时多语言（`globalThis.BiuI18n`）

插件 `web.js` 运行在宿主浏览器中时，可直接通过宿主注入的 `globalThis.BiuI18n` 响应界面语言切换，无需在插件内重复打包 i18n 框架：

```ts
const i18n = globalThis.BiuI18n
const NS = 'plugin:my-notes'

// 注册本插件词条（支持 zh-CN / en-US）
i18n?.registerMessages(NS, 'zh-CN', {
  title: '随手记',
  count: '共 {count} 条笔记',
})
i18n?.registerMessages(NS, 'en-US', {
  title: 'Quick Notes',
  count: '{count} notes',
})

// 读取当前语言、翻译与订阅语言切换
const locale = i18n?.getLocale() ?? 'zh-CN'
const label = i18n?.t(`${NS}:count`, { count: 3 }) ?? '3 notes'
const unsubscribe = i18n?.subscribeLocale((nextLocale) => {
  // 在非 React 视图中按需重绘；React 组件可直接监听 locale 状态
})
```

### 3. 请求头与桌面端约定

- 所有 `/api/*` 请求支持 `X-Biu-Locale`（优先）与 `Accept-Language`，服务端统一通过 `@biu/host-http` 的 `parseRequestLocale(req)` 解析（默认回退 `'zh-CN'`），并在响应头附加 `Vary: ..., Accept-Language, X-Biu-Locale`。
- Electron 桌面端通过 `window.biuLocale`（IPC 通道 `biu:get-system-locale` / `biu:set-locale`）向前端暴露系统语言并同步界面语言偏好。
