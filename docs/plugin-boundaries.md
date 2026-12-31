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

## 挂载和依赖

- [包入口](../src/index.ts)保留 `im-qqbot`、原配置和扫码流程。只有这里可以导入[图像子插件工厂](../src/plugins/image/index.ts)。三个开关全部关闭时不创建子插件。启用时在父插件的 Cordis 作用域内挂载，工具使用子作用域注册，配置不复制到第二个 profile 条目。
- [网关](../src/gateway/media-tools.ts)负责发送文件和记录配文。只有收到成功回执才通知订阅者。重复发送、超时后送达未知、取消和失败不应写入搜图去重记录。子插件卸载时释放订阅。
- [ToolHost](../src/gateway/tool-host.ts)只向随包工具提供路径、会话身份、授权判定、工具可见范围同步和投递通知。图像插件可以引用这个契约的类型，不能直接依赖会话层或其他网关实现。授权变动需要在执行工具时重新核对。
- [注册辅助函数](../src/shared/tool-registrar.ts)始终从调用者的 Cordis 上下文读取工具服务。不要全局缓存注册表。若工具服务在网关启动之后才就绪，重新装配整个网关，确保权限守卫同时生效。
- `node scripts/source-stats.mjs` 检查静态导入、再导出、类型引用和字面量动态导入，发现图像插件越界依赖时以非零状态退出。运行时循环统计只考虑有运行时绑定的静态依赖。

## 复测

1. 运行 `node scripts/source-stats.mjs` 对比总量、核心、插件与边界。以后新增插件时同步扩展分组，避免混入核心。
2. 运行 `npm run build`、`npm run typecheck:client` 和 `npx vitest run --pool=threads`。移动源码后应在干净的构建目录中验证发布内容，避免旧的 `dist` 文件残留。Windows 测试环境需支持目录联接与 ffmpeg。
3. 优先检查[八种开关组合和生命周期](../src/plugins/image/index.test.ts)、[包入口到发送回执](../src/gateway/image-integration.test.ts)及[群授权与撤销](../src/features/group-access.test.ts)。网络、QQ 投递和生图服务使用替身。
4. 运行 `npm pack --dry-run --ignore-scripts`，核对原包入口、客户端、`dist/plugins/image/index.js` 及类型声明均已包含。发布前按[安装与迁移指南](./AGENT_GUIDE.md#image-plugin)在目标宿主验证。
