# QQBot 插件边界与精简基线

## Phase 0–2 实测

基线是 `dev` 的 `96a6d7e`。运行 `node scripts/source-stats.mjs`，统计 `src` 下 TypeScript 文件的物理行数，含注释、空行和浏览器代码。`.test.ts` 与 `.spec.ts` 单列。测试夹具、仓外插件、脚本、文档和编译产物不计入生产代码。

| 指标 | 基线 | 图像插件拆分后 | 变化 |
|---|---:|---:|---:|
| 随包生产代码 | 87,153 | 86,698 | −455 |
| QQ 核心 | 87,153 | 84,477 | −2,676 |
| 独立图像子插件 | 0 | 2,221 | +2,221 |
| 测试代码 | 57,424 | 57,611 | +187 |
| 生产文件 | 297 | 297 | 0 |
| 超过 1,000 行的生产文件 | 12 | 12 | 0 |
| 超过 200 行的函数 | 32 | 32 | 0 |
| 静态运行时循环依赖 | 0 | 0 | 0 |
| Vitest 全量通过用例 | 2,845 | 2,856 | +11 |

核心包含包入口、共享工具、配置与界面。当前仅 `src/plugins/image/` 单列。原来的 `src/fanart/`、`src/media/image-gen-tool.ts` 和 `src/media/reverse-image-tool.ts` 共 2,409 行，包含在基线核心里。搬迁代码只改变归属。全仓净减量已扣除新接口与插件入口的成本。

维护成本可用同类功能改动的影响范围跟踪。在基线之前最近 50 个修改过生产 TypeScript 的非合并 `feat`、`fix`、`refactor` 提交中，修改生产文件数中位数为 8，18 次涉及 `session-manager.ts`。复测时排除集中搬迁和纯文档提交，按相同口径比较。需要积累新样本才能判断日常维护成本的变化。

## Phase 3 会话层拆分

以图像插件拆分后的 `342675d` 为本阶段基线。两次都在仓库根目录运行 `node scripts/source-stats.mjs`。`src/session/` 及其中的管理器均已计入 QQ 核心。

| 指标 | Phase 2 | Phase 3 | 变化 |
|---|---:|---:|---:|
| 随包生产代码 | 86,698 | 86,590 | −108 |
| QQ 核心 | 84,477 | 84,369 | −108 |
| 图像子插件 | 2,221 | 2,221 | 0 |
| `src/session/` 生产代码 | 5,730 | 5,799 | +69 |
| 其中 `session-manager.ts` | 3,893 | 975 | −2,918 |
| 测试代码 | 57,611 | 57,782 | +171 |
| 生产文件 | 297 | 305 | +8 |
| 超过 1,000 行的生产文件 | 12 | 11 | −1 |
| 超过 200 行的函数 | 32 | 30 | −2 |
| 静态运行时循环依赖 | 0 | 0 | 0 |
| 图像插件越界依赖 | 0 | 0 | 0 |

`session-manager.ts` 已低于脚本的千行展示门槛。可用相同的物理行口径复核单文件。

```sh
node -e "const s = require('node:fs').readFileSync('src/session/session-manager.ts', 'utf8'); console.log(s.split(/\n(?!$)/).length)"
```

管理器缩短的 2,918 行主要移入会话层内部模块，迁移部分仍需维护。整个会话目录增加 69 行，模型路由目录减少 169 行，网关与笔记目录合计减少 8 行，三项相抵后生产代码净减 108 行。与 Phase 0 相比，生产代码累计净减 563 行。

用 TypeScript 5.9.3 的 `createPrinter({ removeComments: true })` 对同一批生产文件统一排版，再排除空行，基线为 78,341 行，Phase 2 为 77,989 行，Phase 3 为 78,021 行。这个口径下 Phase 3 增加 32 行，累计减少 320 行。两个口径都显示拆分对总代码量的影响很小。

Phase 2 和 Phase 3 的 `SessionManager` 均有 102 个公开成员。将两个版本放入同一个 TypeScript 项目，以 `Pick<T, keyof T>` 取出公开接口，两个方向的赋值检查都通过。行为兼容性由回归用例另行验证。

### 按职责定位代码

[SessionManager](../src/session/session-manager.ts) 保留会话的创建、恢复、查找、移除和释放入口。每个管理器只创建一组内部协作者，沿用同一条 QQ 连接和原有配置。网关、命令和伴生插件继续使用原有入口。人设、跑团和笔记在此阶段仍随核心加载。

| 需要修改的行为 | 负责模块 |
|---|---|
| 打开会话、定时唤醒、切换人设、跑团准备、压缩和写句柄释放的并发状态 | [SessionTransitions](../src/session/session-transitions.ts) |
| 选模、推理档位、预设、主备切换和宿主选择同步 | [SessionModels](../src/session/session-models.ts) 与 [ModelResolver](../src/model/model-resolver.ts) |
| 人设切换、交接和新会话 | [SessionPersonas](../src/session/session-personas.ts) |
| 开团、换团、停团、战斗交接与工具可见性 | [SessionDnd](../src/session/session-dnd.ts) |
| 手动、自动和空闲压缩，上下文锁与模型窗口 | [SessionCompaction](../src/session/session-compaction.ts) |
| 定时任务绑定、迁移和会话唤醒 | [SessionSchedules](../src/session/session-schedules.ts) |
| 系统提示、运行时上下文和语音投递事件 | [SessionPrompts](../src/session/session-prompts.ts) |
| 笔记召回、注入预算、静音判断和回合结算 | [SessionNotes](../src/session/session-notes.ts) 与 [笔记账本](../src/notes/note-metrics.ts) |
| 附件、原生多模态输入和表情匹配 | [SessionMedia](../src/session/session-media.ts) |

协作者通过 `Pick<SessionManager, …>` 和 `Pick<SessionRuntime, …>` 声明需要的操作和状态。会话表与切换状态按完整 `sessionKey` 共享，群聊和私聊即使 ID 相同也各自独立。异步工作完成时只清理自己登记的那一代任务。压缩等操作等待旧写句柄释放后还要核对会话 ID，防止把旧请求应用到刚重开的会话。

## Phase 4 跑团引擎与子插件

本阶段从 `6706391` 开始。运行 `node scripts/source-stats.mjs` 可同时看到物理行、TypeScript 5.9.3 统一排版去注释后的非空行、语法树节点和依赖检查。表中 QQ 核心包含命令入口和会话协调，不含两个子插件与规则引擎。

| 指标 | Phase 3 | Phase 4 | 变化 |
|---|---:|---:|---:|
| 随包生产代码 | 86,590 | 85,253 | −1,337 |
| 统一排版的生产代码 | 78,021 | 76,740 | −1,281 |
| 生产代码语法树节点 | 630,881 | 620,948 | −9,933 |
| QQ 核心 | 84,369 | 46,269 | −38,100 |
| 图像子插件 | 2,221 | 2,203 | −18 |
| 单列的跑团规则引擎 | 0 | 26,076 | +26,076 |
| 单列的跑团子插件 | 0 | 10,705 | +10,705 |
| `src` 内测试代码 | 57,782 | 58,452 | +670 |
| 超过 1,000 行的生产文件 | 11 | 9 | −2 |
| 超过 200 行的函数 | 30 | 26 | −4 |
| 静态运行时循环依赖 | 0 | 0 | 0 |
| Vitest 用例 | 2,863 | 2,903 | +40 |

按相同业务范围比较，Phase 3 的 `src/dnd/`、跑团命令、网关接线与阵型求解合计 37,923 行。Phase 4 的引擎、跑团子插件和保留在核心的 14 行命令入口合计 36,795 行。跑团净减 1,128 行。把 `src/`、`tests/`、`scripts/` 的代码文件一起计入，含测试和维护脚本，物理行数从 151,843 降至 151,197。此口径包括 JS、TS、Python 和 shell 脚本，排除生成文件与数据。

### 职责与加载

- [规则引擎](../src/dnd/engine.ts)通过 `dsh-dungeon-master/dnd/engine` 导出。规则、存档、阵型和地图留在 `src/dnd/`，只允许使用 Node 内置库、原子写入、可选图像库封装与基础类型。规则测试无需启动 QQ 或模型。
- [随包子插件](../src/plugins/dnd/index.ts)通过 `dsh-dungeon-master/dnd` 导出工厂。主入口按 `dnd.enabled` 选择加载，继续使用原来的 `im-qqbot` 和单一配置。关闭时 `/dnd` 仍提示如何启用。网关不直接导入战役、按钮或工具实现。
- [会话协调](../src/session/session-dnd.ts)继续与人设切换共享同一会话的互斥状态。开团、切档、停团命令都走协调入口。子插件重载后，旧回合不能提交到新实例。未开团隐藏工具、停团后的有限工具清单、咨询期间外发拦截和团档只读保护各有独立用途。
- 子插件负责 25 个工具、作用域限制、团况快照、按钮和战斗代理。父子同时卸载时共享战斗收尾。只释放本实例创建的工具限制，避免更改其他插件的授权。验证入口见[重载测试](../src/plugins/dnd/index.test.ts)与[过渡回归](../src/session/session-transition-regression.test.ts)。

### 实际删减

四种团档操作复用[事务提交和故障恢复](../src/dnd/campaign-tx.ts)，保留旧版日志格式与检查点。[模组改编](../src/dnd/adaptation.ts)共用过滤及覆盖规则。[工具参数](../src/plugins/dnd/tools/parameters.ts)共用重复定义，删除仅测试使用的旧入口。设置默认值可从字段推导的组直接复用字段值，仍保留有特殊嵌套语义的组。共享这些逻辑后，修改其中一条规则无需手工更新多份同义实现。

## 图像子插件挂载和依赖

- [包入口](../src/index.ts)保留 `im-qqbot`、原配置和扫码流程。只有这里可以导入[图像子插件工厂](../src/plugins/image/index.ts)。三个开关全部关闭时不创建子插件。启用时在父插件的 Cordis 作用域内挂载，工具使用子作用域注册，配置不复制到第二个 profile 条目。
- 从 npm 包部署时，默认的 `fanart.poolDir` 指向包内的 `scripts/`。打包时只收录该目录下的 `fanart-tags.json` 和 `pixiv-tags.json`。需要自定义词表时可把 `poolDir` 设为自己的目录，避免升级时被覆盖。
- [网关](../src/gateway/media-tools.ts)负责发送文件和记录配文。只有收到成功回执才通知订阅者。重复发送、超时后送达未知、取消和失败不应写入搜图去重记录。子插件卸载时释放订阅。
- [ToolHost](../src/gateway/tool-host.ts)只向随包工具提供路径、会话身份、授权判定、工具可见范围同步和投递通知。图像插件可以引用这个契约的类型，不能直接依赖会话层或其他网关实现。授权变动需要在执行工具时重新核对。
- [注册辅助函数](../src/shared/tool-registrar.ts)始终从调用者的 Cordis 上下文读取工具服务。不要全局缓存注册表。若工具服务在网关启动之后才就绪，重新装配整个网关，确保权限守卫同时生效。
- `node scripts/source-stats.mjs` 检查静态导入、再导出、类型引用和字面量动态导入，发现图像插件越界依赖时以非零状态退出。运行时循环统计只考虑有运行时绑定的静态依赖。

## 复测

1. 运行 `node scripts/source-stats.mjs` 对比总量、核心、插件与边界。以后新增插件时同步扩展分组，避免混入核心。
2. 运行 `npm run build`、`npm run typecheck:client` 和 `npx vitest run --pool=threads`。移动源码后应在干净的构建目录中验证发布内容，避免旧的 `dist` 文件残留。Windows 测试环境需支持目录联接与 ffmpeg。
3. 优先检查[八种开关组合和生命周期](../src/plugins/image/index.test.ts)、[包入口到发送回执](../src/gateway/image-integration.test.ts)及[群授权与撤销](../src/features/group-access.test.ts)。网络、QQ 投递和生图服务使用替身。
4. 使用 [SessionManager 测试夹具](../tests/session-manager-harness.ts)验证会话层。重点复测[过渡期间的并发与释放](../src/session/session-transition-regression.test.ts)、[跑团与人设互斥](../src/dnd/lifecycle-orchestration.test.ts)及[本机与 QQ 笔记召回](../src/gateway/public-service.test.ts)。
5. 运行 `npm pack --dry-run --offline --ignore-scripts --json`，核对原包入口、客户端、`dist/session/` 新模块、`dist/plugins/image/index.js` 及类型声明均已包含。搜图的默认词表位于 `scripts/fanart-tags.json` 和 `scripts/pixiv-tags.json`，两份也要检查。发布前按[安装与迁移指南](./AGENT_GUIDE.md#image-plugin)在目标宿主验证。
