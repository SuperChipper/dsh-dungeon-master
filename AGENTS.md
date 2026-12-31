# dsh-qqbot — 仓库约定

QQ Bot IM 插件（Cordis，宿主 deepseek-harness）。服务端 `src/`，浏览器侧 `src/client/`；构建产物 `dist/` 与 `lib/client.js` 均已 gitignore。

## 构建、测试与生效

```bash
npm run build                    # tsc + tsdown -> dist/ 与 lib/client.js
npm run typecheck:client         # 浏览器侧类型检查（tsconfig.client.json）
npx vitest run --pool=threads    # 默认沙箱里 video-tool 真实 ffmpeg 用例会 EPERM，属环境限制
node scripts/source-stats.mjs    # 结构体检：>1000 行文件、>200 行函数与静态循环依赖（大改/拆模块前后看增量）
```

服务端重建后，按[加载与验证步骤](./docs/AGENT_GUIDE.md#让新版插件生效)检查目标 profile。支持模块热替换时，优先用插件管理器触发重组；不要把普通保存设置或浏览器刷新当作后端生效的证据。宿主不支持热替换或返回 `restart-required` 时，先征得用户同意再重启。

## 关键红线与目录约定

- **改配置字段**：必须同步 `src/config.ts`、`src/setup/bind-routes.ts`、`src/client/config-panel.ts`、`src/setup/bind-routes.test.ts`；密钥不上表单、不回传，嵌套组未上表单字段 POST 时需回填（详规见 `src/setup/AGENTS.md`）。
- **插件边界与宿主适配**：
  - `src/host-adapter/index.ts`（服务端）与 `src/client/host-adapter.ts`（浏览器端）是访问未公开宿主接口/事件的唯一出口；其余 `src/` 业务代码禁止直接写 `ctx as unknown`、`scope as unknown`、`symbols.original`、`compactIfNeeded`、`suppressRuntimeContext` 等宿主探测或补丁（由 `src/host-adapter/index.test.ts` 自动守卫）。
  - 源码、测试夹具、`personas/` 与仓内公开模板 `cordis.patch.yml` 严禁写入个人密钥、真实 `voice_id`、特定第三方渠道默认值或个人跨插件胶水；非核心扩展工具（搜图/点歌/以图搜图等）默认 `enabled: false`。
  - 个人运行态配置一律写入仓外 DSH profile（`~/.dsh/profiles/<profile>/cordis.patch.yml`）或已忽略本地覆盖文件（`cordis.dev.yml`），严禁将个人配置填回 `cordis.patch.yml`（该文件随 `package.json` `files` 发布到 npm）。
- **发版与版本迁移同步**：凡修改默认配置开关、增删或重命名配置键/内置工具、调整必选或可选依赖、或准备发布新版本，必须同步更新 `docs/AGENT_GUIDE.md`（补齐对应版本的迁移检查表）、`CHANGELOG.md` / `CHANGELOG_EN.md`，以及 `README.md` / `README_EN.md` 顶部迁移指引版本号。
- **代码组织、测试夹具与提交**：
  - 纯规则逻辑优先放 `src/features/`（不依赖宿主、可单测）；向超千行核心文件加独立子流程或协作者时优先抽同目录模块，并优先复用已有 helper / 从真源派生类型与白名单（`Pick` / `satisfies`），不手抄平行副本。
  - 测 `SessionManager` 复用 `tests/session-manager-harness.ts`（`createSessionManagerHarness`），禁止裸对象 + `*.prototype.*.call` 拼测试，禁止在生产代码加 `typeof this.*` 兜底迁就测试 stub（由 `src/host-adapter/index.test.ts` 守卫）。
  - 提交格式 `feat(scope): ...` / `fix(scope): ...`（scope 如 `settings` `media` `dnd` `notes`）。
- **子目录规范与指南**：
  - `src/setup/AGENTS.md` — 设置页路由、配置四处同步自查、脱敏与 `cordis.patch.yml` 最小写入。
  - `src/dnd/AGENTS.md` — 跑团开发约束、新增 `dnd_*` 工具清单与排障（DM 运行期守则在 `src/plugins/dnd/dnd-service.ts`，不写进 `AGENTS.md`）。
  - `docs/AGENT_GUIDE.md` — 面向终端用户的 Agent 安装、排障与跨版本迁移操作手册（随 npm 包发布）。
