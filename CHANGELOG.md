# Changelog

> [English](./CHANGELOG_EN.md)

本文件从产品视角记录 `dsh-dungeon-master` 的重要更新，聚焦用户可感知的变化。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)。

## [未发布] 基于 0.15.0

- `/model` 和 `/effort` 分聊天、分人设记忆。咨询对方时使用对方的模型。修复定时任务迁移通知和宿主自动上下文导致咨询失败的问题，拒收同轮混入其他输入的回信。
- Web 主动换模或换档也能更新非活跃人设的绑定。修复浏览历史后首轮和手动压缩沿用旧选模、`/effort` 卡片换档后失效、`/new` 给旧会话追加选模的问题。跨人格咨询兼容 DSH 0.4 的聊天提醒、计划模式等被动上下文。

- 随包加载 `qqbot-dnd` 子插件。沿用原有配置、团档和命令。关闭跑团时不加载规则引擎，卸载时只撤销本插件的工具限制。独立规则入口为 `dsh-dungeon-master/dnd/engine`。
- 修复转写和反搜对受保护路径的识别、相对敏感路径解析及配置写回权限。图片下载逐跳校验并限制读取字节，表情匹配与保存共用文件内容检查。笔记向量检索在没有配置密钥或同名环境变量时可使用宿主凭据。
- 修复扫码失败后无法重试、同步绑定时表单折叠、插话使咨询误拒和文件发送等待者被连带取消。修正白名单写入失败提示和语音回执标签。
- `qqbot_transcribe` 支持按 `start_seconds` 续转。音轨自然结束不再报错，分块中断时返回脱敏错误与续转位置。

- 将搜图、反搜和生图移入随包挂载的 `qqbot-image` 子插件。沿用原开关、工具名和权限名单，三个开关默认关闭。清理了已由统一表情和搜图工具替代的旧注册代码。

- 主人私聊跨人格咨询由 `personaConsult` 控制，默认关闭。`qqbot_persona_query` 只读查询人设 ID、别名和当前聊天的绑定状态，不唤醒对方，不占用 `qqbot_persona_ask` 每轮一次的投递机会。咨询不切换人设，忙时不排队。
- 首次扫码可确认将扫码账号设为主人并加入私聊白名单。重绑保留已有主人和白名单。没有扫码 ID 时，绑定页会提示用 `/bot-me` 设置主人。

升级前请查看[人设与媒体工具迁移检查表](./docs/AGENT_GUIDE.md#persona-migration)。

- 群聊点名、归档署名和笔记匹配改用当前人设或对应场景的默认人设。保存设置会清理 `replyDesire.names`。人设 ID 仍能匹配笔记，只有明确写入 `name` 或 `names` 才能用于点名。
- 新收藏的表情使用人设的 `stickerPrefix` 或 ID 命名。已有文件和重复图片保留原名。支持人设音色映射的语音服务优先使用显式指定的音色，其次读取人设的 `voiceId`，再查 `speak.roleVoices` 和默认音色。
- 新增 [`toolAccess.ownerPrivateFiles`](./docs/AGENT_GUIDE.md#owner-private-files)，默认关闭。开启后，主人可在本人私聊中从额外路径向自己发文件，或在共享表情库中匹配、收藏图片。终端权限不变。
- `qqbot_image_gen` 只生成并保存文件，批量输出不完整时保留成功项并报告缺失项。旧直发调用请改用 `qqbot_send_file` 投递。
- `qqbot_send_file` 合并同一目标、同一文件版本和发送模式的并发及近期重复请求。排队期间取消的消息不会发出。`sent`、`duplicate` 和 `unknown` 分别表示已发送、已跳过重复发送和送达待核实。原生与 PTC 调用只过滤实际送达的配文。
- `qqbot_transcribe` 删除重复的 `message` 字段，逐字稿从 `text` 读取，后续分段失败时保留已转写内容。`qqbot_reverse_image` 区分无匹配、部分失败和全部失败，列出需要补查的来源。
- 同一群的同类终端权限申请在待审期间不重复发按钮。白名单写入失败时权限保持不变，可修复后重新申请。

## [0.15.0] - 2026-12-28

- 支持 DSH `0.4.0-rc.1` 的模型选择和问答监听，保留 `0.2.2-rc.5` 与旧版选择器的兼容路径。重复安装、卸载问答监听时正确注销旧监听。
- 收紧聊天归档检索范围。普通 QQ 请求限当前群或当前私聊。主人私聊及已验证的本地主人交互可以跨群检索，私聊内容仅在原私聊可查。
- QQ 语音默认优先作为音频附件送入支持原生音频的当前会话（`asr.native`）。可独立关闭在线转写。默认会话模型选择器新增「支持音频」标记。
- 可选择轮中新消息排队、插话或沿用短时插话（`turnMessageMode`）。新增 `/queue 内容`，与 `/steer 内容` 配合逐条覆盖。修复排队消息提前出现在群历史的问题。
- 修复含 `!` 的 QQ 消息无法关联待审候选和项目经验的问题；拒绝时区分回合、消息、来源与权限。
- 新增「私聊归档与周审」抽屉（`notes.dailySummary`，默认关闭）：日终提炼与周日复核可分别指定模型和推理档位，保留 `/learn` 人工审阅。
- `qqbot_history_search` 新增可选 `regex` 过滤；长消息围绕命中位置展示。

## [0.14.1] - 2026-12-24

- 群历史中的文件增加 `qqfile:` 短引用。未触发自动下载时，机器人可用 `qqbot_fetch_file` 按需获取本群对应附件，不向模型提供签名链接。
- `/new` 优先带上已有的 DSH 摘要和近期原话（最多 20 条、合计 20,000 字符）。较早的内容需要另做摘要时，插件在后台整理，首句不用等。连续重开可以接续已完成的分段。
- 修复 `/new blank` 后旧群历史回流、旧会话覆盖新绑定和人设切换中断后遗漏新消息的问题。空白重开不删除聊天归档。
- 在 `/new` 后台整理摘要时切换人设，机器人会说明等待原因。此时可以继续聊天，摘要结束后需手动重试。切换人设期间不能修改模型或推理档位。
- 精简哈基米和大肥龙的群聊、私聊提示，遇到不同意见时先核对证据和适用条件。
- 扩展插件可通过 `onDirectTurn` 在处理私聊消息前释放后台静默任务占用，并用 `isDirectQueued` 查询私聊队列状态。
- 私聊默认由 DSH 管理上下文，QQ 不再额外触发轮末或空闲压缩。打开「私聊也启用 QQ 后台压缩」（`autoCompactPrivate`）可恢复旧规则，原有阈值和比例继续有效。手动 `/compact` 不变。
- 群聊轮末达到阈值时，插件通过 DSH 压缩较早的消息。近期原文保留目标为 50,000 token 和阈值一半中的较小值。缺少分段接口或压缩失败时跳过，不改做全量压缩。

## [0.14.0] - 2026-12-21

> 本版本向后兼容 `0.13.x` / `0.12.x` / `0.11.x` / `0.10.x` 团档、角色卡、配置与共享笔记，无需数据迁移；升级后请按[加载与验证步骤](./docs/AGENT_GUIDE.md#让新版插件生效)重载插件后端，并刷新浏览器以加载新版连接状态视图。`skills/dnd-combat-stats` 不再随 npm 包发布。

### 新功能与增强

- **D&D 探索面板、高清局部图、玩家讲义白名单、可撤销机关与分队隔离**：
  - 新增 `dnd_scene`、`dnd_handout` 工具与玩家斜杠命令 `/dnd scene [party]`、`/dnd map room [房间] [grid]`、`/dnd map puzzle [grid]`、`/dnd handouts`、`/dnd handout <序号或标题>`：支持房间地标定位、公开标注与实验记录、按模组声明可撤销的机关操作（含 `remoteFrom` 远程操作）与按上次成功投递版本复看的玩家讲义白名单（校验路径与裁剪边界，缺 `sharp` 或越界绝不回退原图，自动出示按讲义显式启用）；
  - 新增编号探索现场图（`board` / `counter`）与同房全灭型机关自动追踪（`deviceEncounters` / `dnd_story resolve`），可在首次进房或实质进度变化后按模组选项自动发图（原书讲义优先，战斗中不追加）；
  - 新增分队只读投影（`sharedCampaign` / `privateRooms`）：分队发现的未共享房间自动从群视角地图、面板与出口中遮蔽，直至归队或由 DM 调用 `dnd_scene share` 公开。
- **D&D 战场验收机制、逐格边界（`strictShade`）与危险地表（`surface`）**：
  - 战场新增 `review: 'draft' | 'verified'` 标记：草稿图禁用自动阵型、`rank`、`auto_rest` 与 `near`（保留显式 `x/y` 坐标与 DM `terrain` 手绘），验收后自动同步新版遮罩与地形；
  - 新增 `battlemap.art.strictShade` 逐格通行外轮廓（覆盖布阵、骑乘、移动与拖带）与 `surface` 危险地表标注（`shallow` / `deep` / `pit` / `lava` / `slime`，自动落点自动避险）；配套提供离线比例、连通与布阵验收脚本及[制图与验收说明](./docs/battlemap-authoring.md)。
- **网关实时连接状态与 `@tencent-connect/qqbot-nodejs` `^1.1.0` 升级**：
  - 升级 `@tencent-connect/qqbot-nodejs` 至 `^1.1.0`，新增网关实时连接状态追踪与 Web 绑定页在线状态视图，方便定位重连与鉴权异常。
- **QQ Markdown 双预算分片与无重发缩片**：
  - 出站 Markdown 改为同时满足字符数与 UTF-8 字节预算（`MARKDOWN_BYTE_LIMIT = 1800`，按块→行→字素→码点无损切分），仅在每片确认送达后推进偏移；遇明确正文超长拒绝时按被拒片大小减半重试剩余后缀（最多 2 次），不重发已确认分片。
- **私聊历史检索、媒体能力与学习/笔记增强**：
  - 私聊消息现支持按当前 QQ 对端归档与检索（`qqbot_history_search`），群聊支持读取历史文件、GIF 动图生图与 `@all` 全体成员误触防护；
  - 支持原生视频模型按需读取本地视频，视频分析独立追踪覆盖率与采样窗口；
  - `/learn` 新增项目级经验采集与夜间主人待审队列，共享笔记新增召回/使用指标与 `/steer` 回退增强。
- **对外 Cordis 服务 `ctx.qqbot` 通用伴生扩展钩子**：
  - 新增 `registerToolGate`、`registerGroupTurnHook`、`registerSilentToolBypass`、`syncSessionTools` 与受控 `getSessionRuntime` 接口，支持仓外私有伴生插件在不修改本体源码的前提下按会话隔离工具与协同后台静默回合（不饿死群聊普通对话）。

### 修复与内部优化

- **D&D 攻击结算统一与超千行模块拆解**：统一立即攻击与反应窗口后的攻击落账路径，拆解 `battlefield`、`campaign`、`tools/*`、`video-tool` 与 `session-manager` 等巨型文件，新增 `scripts/source-stats.mjs` 结构体检（0 静态运行时循环依赖）。
- **文档与打包整理**：精简中英文 README，补充 HMR/模块重载排查指引与 OpenAI Speech 旧模型退市替代说明；微调内置人设闲聊提示词；将 `docs/battlemap-authoring.md` 纳入发布包，并将含个人示例数据的 `skills/dnd-combat-stats` 移出 npm 发布清单。

## [0.13.1] - 2026-12-12

> 本版本向后兼容 `0.13.0` / `0.12.x` / `0.11.x` / `0.10.x` 团档、角色卡、配置与共享笔记，无需数据迁移；升级后请重启一次 `dsh` 进程以刷新后端 ESM 缓存，并刷新浏览器加载新版绑定页与设置页前端。

### 新功能与增强

- **会话归档恢复（`/unarchive`）、写句柄冲突防护与可关闭闲置回收（`sessionIdleTimeout=0`）**：
  - 通过 `host-adapter` 接入宿主 `workspaceRegistry` 的只读归档探测与 `unarchiveSession`，新增 `/unarchive`（别名 `/restore`）命令：会话在 DSH 端被归档后，QQ 侧不再静默丢消息或只报模糊异常，而是给出带可点击 `<qqbot-cmd-input>` 按钮的明确提示（一键恢复对话或 `/new` 新开），同步识别 `turn/end` 的 `blocked` 原因与 `/compact` 的 `archived` / `in-use` 状态；
  - `SessionManager` 跟踪空闲回收/临时压缩/同会话替换的写句柄释放过程（最多等待 5 秒）并在 `resume` 遭遇瞬时写句柄占用时自动阶梯重试（`100/250/500ms`），确认被其他窗口长期占用时抛出 `SessionBusyError` 并给出可操作提示（绝不误回退 `create` 或换新 UUID），同会话同种失败 15 秒内去重防刷屏；
  - `sessionIdleTimeout` 现支持设为 `0`（或配置中 `<= 0`）关闭自动闲置回收，同步放开 `/qqbot/im-qqbot/config` 校验（允许 `0` 或 `>= 60000`）与设置页输入框下限及提示文案。
- **提问通道 QQ 与宿主（桌面/Web）双端竞态先答先赢（`QuestionChannel`）**：
  - 重构 `user-questions/request` waterfall 路由：为单次 `ask_user_question` 分配独立 `AbortController`（避免撤卡误杀同轮其他工具），让 QQ 端与桌面/Web 端并行竞态、先答先赢，任意一端作答后自动撤回另一端挂起卡片或 pending 状态。
- **主动转向命令 `/steer`、共享笔记索引召回增强与手动绑定风险确认**：
  - 新增 `/steer` 命令支持显式打断当前思考并追加新指令，同时过滤群聊斜杠命令不再污染群聊历史记录；
  - 共享笔记新增索引类方法论召回，收紧冲突与停用双字词误召回护栏，并抑制日常对话里对图片的过度逐字描述；
  - 手动填写 QQ 机器人凭据前自动查询当前 `access.c2cMode`，私聊处于开放（`open`）或无法确认（`unknown`）时弹出二次确认框提醒开放私聊风险。

### 修复与加固

- **`/learn` 主人鉴权收紧与工具结果展示修复**：
  - QQ 入站改为在 `user/message.source.qqbotLearnText` 显式标记原始用户输入区间，`LearnInbox` 与 `wireLearnInbox` 仅信任该区间内的主人文本，防止引用文本、渲染标记或非主人主体误触发 `/learn` 审阅或偏好草稿捕获；
  - 修复 `tool-presenter` 与 `transport` 工具结果展示：兼容 DSH 扁平 `ContentBlock[]` 与历史嵌套 `tool-result` 块、识别 `message.isError` 错误标记、正确渲染 `read` 行号正文并对 shell 输出截断防超长。
- **内置人设与运维细节微调**：
  - 微调内置人设（含 `personas/Gemini.*.md` 及通用人设）的闲聊节奏、自然留白与去模板化表达；本地伴生唱歌服务示例脚本默认端口调整至 `18766/18767`；动图单测补齐双帧 GIF 夹具。

## [0.13.0] - 2026-12-08

> 本版本向后兼容 `0.12.x` / `0.11.x` / `0.10.x` 团档、角色卡、配置与共享笔记，无需数据迁移；升级后请重启一次 `dsh` 进程以刷新后端 ESM 缓存，并刷新浏览器以加载新版前端模型选择器。`modelFailover.primaryApiKeyEnv` / `backupApiKeyEnv` 现已由宿主 `ctx.llm` 流式探测自动复用宿主凭据（标为 `@deprecated`，旧配置保留兼容读取与保存回填）。

### 新功能与增强

- **Web 设置页宿主模型目录选择器（`/qqbot/im-qqbot/models` / `ModelPicker`）与 `ctx.llm` 故障转移探测**：
  - 新增只读接口 `/qqbot/im-qqbot/models`（零密钥）：优先实时读取宿主 `ctx.llm` 已配置的 Provider 分组、模型、推理强度档位、角标与输入模态，单个 Provider 查询失败隔离至 `failures` 不影响其余渠道，宿主不可用时安全回退只读 `~/.dsh/settings.yaml`；
  - 设置页升级为宿主 Composer 风格统一模型路由选择器（支持 Provider 吸顶分组、模糊搜索、键盘上下导航、Portal 自适应上下翻转、两级「模型 / 推理强度」下钻、缺失路由琥珀色提示与手动填写兜底），覆盖「默认会话模型」「打分模型与推理强度（回复欲望）」「战斗代理模型与推理强度」「外部视觉模型（带看图能力标注与缺图告警）」与「故障转移备用模型」五大槽位；
  - 升级 `modelFailover` 上游健康监测：`opencode` / `opencode-go` 继续优先读取免费状态页，其余任意宿主 Provider 优先通过宿主 `ctx.llm.stream()` 发送极小流式请求测量首 token 时延（TTFT，收到首块立即中止，自动选用最低推理档位并直接复用宿主凭据），主用路由留空时自动回落宿主默认路由；`primaryApiKeyEnv` / `backupApiKeyEnv` 标为 `@deprecated` 并保留兼容读取与保存回填。
- **D&D 多团档切换（`/dnd switch`）与磁盘多文件两阶段提交（2PC）事务引擎**：
  - 新增命令 `/dnd switch [编号|归档id|模组]`：查看本会话已归档团档并在多个独立战役间无损互换（主档、40 步回退历史 `history/` 与命名检查点 `checkpoints/` 独立归档与恢复，绝不跨团串写）；
  - 新增团档磁盘 2PC 事务引擎（`campaign-tx.ts`、`.tx/` 事务日志与同盘暂存区），统一承接 `archive`、`replace_new`、`resume_baseline` 与 `switch` 跨文件操作；任意步骤抛错或进程意外崩溃重启后由 `recoverCampaignTx` 自动幂等回滚或前向补完，杜绝主档丢失或目标归档误删。
- **D&D 5e 骑乘战斗系统（`dnd_position action="mount"|"dismount"` 与战棋联携）**：
  - `dnd_position` 新增 `mount` / `dismount` 动作，并在 `set` / `placements` 中新增 `mount` 选项：骑手与自愿坐骑可合法共享占格并同步随行移动，受控坐骑支持在骑手回合行动；支持下马/倒地/单独移出范围自动解绑、飞行坐骑坠地联动骑手坠落判定、坐骑与骑手共享占格的边缘测距与 AoE 去重覆盖，以及 SVG/JPEG 战棋图与字符图的骑乘角标与层级绘制。

### 修复与加固

- **D&D 会话全生命周期串行编排与并发防护**：
  - 在 `SessionManager` 统一收口 `startDndSession`、`switchDndSession`、`endDndSession` 与 `commitToolDndEnd` 的串行互斥协调，避免 `/dnd start`、`/dnd new`、`/dnd switch` 撞上停团收尾（`dndEndPreparing`）或主 Agent 运行回合引发状态错乱；
  - 对进行中的团重复发送 `/dnd start` 时不再重复开团或清空签到表（保留活跃状态并返回指引，若附带不同规则版本参数则同步提示 `/dnd ruleset` 切换命令）；
  - `DndTurnButtons` 新增 per-key 代际号 `epoch` 与延时取消句柄，开停团、换团或切档时立即作废残留的延时按钮刷新回调。
- **跨通道模型选择同步与会话命令打磨**：
  - 接入宿主 `session/event` 的 `model/selection` 反向同步与存活 agent 水位线对账，插件重载后自动接管存活会话的 fallback 选择器，消除 Web 端与 QQ 端切模型状态漂移；
  - 将 `/stop` 开放为可见命令，改用 `keepInbox: true` 仅中止当前正在运行的对话轮次而不丢失尚未处理的排队消息；`/status` 在无法同步读取历史持久化 preset 时显示「未知」，避免误展示下一会话偏好。
- **内置人设与生图 Skill 细化**：
  - 精简打磨内置人设文案（`personas/*.md` 与 `docs/persona-candidates/*.md`）的对话节奏、自然度与核实表达；
  - 扩充 `skills/qqbot-image-studio/SKILL.md` 的局改裁切中轴参照、干净母版回拼、动漫长发引导、发图前两级目视核查与纯白底立绘（`background="opaque"`）规范。

## [0.12.0] - 2026-12-05

> 本版本向后兼容 `0.11.x` / `0.10.x` 团档、角色卡与共享笔记，无需配置或团档数据迁移；升级后请重启一次 `dsh` 进程以刷新后端 ESM 缓存。若此前在旧版本中使用过定时任务并切换过人设或执行过 `/new`，建议重启后在 QQ 运行 `/bot-doctor`（并按需执行 `/bot-doctor fix-schedules`）一键排查并无损改绑滞留在旧人设上的定时任务。

### 新功能与增强

- **D&D 5R（2024）规则版本共存与完整结算支持（`dnd.defaultRuleset` / `/dnd ruleset`）**：
  - 新增配置 `dnd.defaultRuleset`（`'5e'` | `'5r'`，默认 `'5e'`）与设置页下拉选项，团档新增可选 `Campaign.ruleset`（旧存档缺省视作 `'5e'` 零迁移破坏）；支持 `/dnd start|new [模组id] [blank] [5e|5r]`（续跑已有团不篡改版本）、`/dnd ruleset [5e|5r]` 与 `dnd_rule(action="ruleset")`（活跃战斗中拦截切换，非战斗/停团可随时切换并记日志）；
  - 5R 团下完整接入 2024 核心规则：受惊先攻劣势（不再跳过首轮）、开战隐形先攻优势、5R 线性力竭（`-2*level` 全 d20、`-5*level` 尺速度、6 级死）、长休生命骰全满、每回合最多 1 法术位软警告（含至圣斩附赠法术）、法术反制体质豁免（失败不扣目标法术位并自动退还）、被擒抱对非擒抱源攻击劣势、巨武器战斗 `1`/`2` 算 `3`、神恩非专注、治疗药水附赠动作、半血「重伤（Bloodied）」标注，以及武器精通 8 词条（`cleave`/`graze`/`nick`/`push`/`sap`/`slow`/`topple`/`vex`，待结算反应窗口一律在最终落账后触发）；
  - `dnd_srd` 与 SRD 怪物建卡在 5R 团下优先请求 SRD 5.2（Open5e v2 `srd-2024` 与 `dnd5eapi.co/api/2024`），保留中文名映射与模糊匹配，404/查无/超时自动回退 2014 SRD 5.1 并标注 `[回退 2014 SRD 5.1]`；`DndService` 在 5R 团自动向主 DM、战斗代理与停团守则注入 5R 增补守则。
- **独立战斗代理私下只读请示主 DM（`dnd_consult_dm`）**：
  - 新增仅战斗子代理可见的 `dnd_consult_dm({ question, context? })` 工具（每回合限 1 次，主 DM 在所有视图下均不可见），用于在战中遇团档/账本查不到的战前口头约定、跨房非战斗分队裁定或模组改编取舍时同步私下请示主 DM；
  - 新增主 DM 临时只读 `'consult'` 工具视图（仅放行 `dnd_lookup`、`dnd_srd` 与只读覆盖版 `dnd_chronicle(search|list)`；宿主不支持覆盖时安全降级隐藏 `dnd_chronicle`，绝不回退 `'full'`，且写路径仍由工具层并发锁严格拒绝）；
  - 出站路由器新增静默捕获闸门（`SilentCaptureChannel`），咨询期间零流式帧、零消息、零工具回显、零互动/笔记结算与 `mediaReview` 副作用外发到 QQ 群；超时、主 DM 忙或报错时必清理捕获并恢复 `'waiting'` 视图，返回降级裁定提示而不阻塞战斗，并在 `/dnd combat` 中以 `consult:` 独立分轨统计用量。
- **D&D 模组改编层、跨本实体去重、战略时钟/势力表与按需精拆联动**：
  - 新增独立模组改编层（`adaptation.json` + 可选 `adaptation/*.md`）：支持在 `dnd/adventures/<campaignId>/` 只读挂载一本或多本底座（兼容已拆 `adventure.json` 与纯原书资料目录，绝不写回原书），通过 `bases`、`include`/`exclude`（支持可选裁剪 `reason`）、`overrides` 内存合并并联动监听多目录 `mtime` 热重载；`site.maps` 与 `battlemap.art` 支持 `baseId:img/...` 跨本引用玩家版地图并拦截路径越界；`dnd_lookup(kind="source")` 按「改编层 → 挂载底座」优先回落，并在命中含 `canonNote`/`override` 的实体（大小写不敏感匹配 `canonicalId`/`name`/中英文 `aliases`）时置顶 ≤ 600 字「【改编覆写优先】」防串味卡片（命中已 `exclude` 实体时置顶「【本战役已裁剪/移除】」提醒）；
  - 新增跨本实体去重表 `entities`（`canonicalId` / `primaryBook` / `aliases` / `sources` / `canonNote` / `override`）：多底座归并严格按「`primaryBook`（缺省 `sources[0].book`）作主条目 → 其余底座仅补 `aliases`/`knows`/缺失可选字段 → `override` 最高优先级覆写」合并，防后续短条目覆盖详尽设定；`findNpc`/`findSite`/`dnd_lookup` 统一解析别名，查到已 `exclude` 实体明确返回已移除说明，未声明重名或同 ID 实体由 `validateAdventure` 与 `npm run validate:adventures -- --strict` 硬报错拦截；
  - 升级战略时钟 `dnd_clock` 并新增独立势力表 `dnd_faction`：支持模组/改编层声明 `Adventure.clocks` 与 `Adventure.factions`（建团入档、旧团懒同步不覆盖已有进度）；`dnd_clock` 新增 `mode: 'progress'` 正向进度、`milestones`（`setFlags`、按区间跨越 `prev < at && at <= next` 判定并持久化 `reachedMilestones` 防回退重触）及正/负 `steps`；`dnd_faction` 支持数值好感与 8 档态势（`hostile|wary|neutral|friendly|allied|subdued|recruited|defeated`）及备注（`list|show|update|adjust|note`，加入停团工具白名单、战斗咨询 `'consult'` 视图仅放行只读 `list|show`）；`Condition` 扩展 `{ clock }` 与 `{ faction }` 条件，且时钟与势力表永不泄露至玩家状态；
  - 新增 `Site.status: "outline"` 大纲占位（省略 `rooms` 自动合成稳定入口房 `<siteId>-entry`，日后正式精拆更换 `entry` 时由 `reconcileAdventureState` 自动迁移旧团档坐标；`dnd_move` 进入时输出含 `recommendedLevels` 与 `sourceRef` 的软提醒），打通 `dnd_prepare(action="show|save")` 与 `<adventure.dir>/prep-queue.json` 双向联动（`unpack_targets` / `adaptation_notes` 原子镜像并在停团确认末尾提示 1 句脱敏宿主轻提示），并同步升级 `skills/dnd-module-authoring/{SKILL,guide}.md`（Phase 0 改编规划、Phase B1 总纲全拆、Phase B2 按需精拆快车道）。
- **`/bot-doctor` 全局定时任务健康自检与安全一键改绑（`/bot-doctor fix-schedules [dry]`）**：
  - `/bot-doctor` 补齐当前会话定时任务计数并新增全局定时任务体检摘要，自动归类 `正常挂载`、`滞留旧人设`、`未绑定孤儿空转`、`目标会话缺失/损坏`、`重复规则` 与 `独立会话（new/new_once）` 六类状态；
  - 新增管理员子命令 `/bot-doctor fix-schedules`（支持 `dry` 预览）：仅自动将明确归属的滞留旧人设任务原地改绑到对应群/私聊当前活跃会话（内置跨会话同规则查重防新旧双跑，目标会话未落盘时安全跳过）；对未绑定孤儿、损坏会话与重复任务绝不盲删，输出精确 `taskId` / `sessionId` 与手动清理指引。

### 修复与加固

- **彻底修复 DSH v2 / `rrule` 定时任务迁移失效与重启/空闲驱逐后空转丢消息**：
  - 统一兼容宿主 `ctx.schedule.catalog()` 与本地 `storages/schedule.json` 的 v2（`target.sessionId`、缺省 `status` 默认 `active`、`timing.kind === 'rrule'`）及 v1 字段，放宽固定间隔下限至 60 秒，并将兜底重建提示同步升级为当前 `schedule_create` 的 `rrule` 参数规范；
  - 修正入站调用时序：改为在 `SessionManager.getOrCreate()` 创建/恢复新会话**之后**再原地改绑，消除新 UUID 触发宿主 `validateTarget` 拒收；切回磁盘已存在人设会话时立即改绑，新建会话待迁移批次轻量持久化至 `~/.dsh-qqbot/pending-schedule-migrations.json`（重启不丢），校验 `schedule.edit()` 非抛错错误码并移除 `persona-handoff` 交接时的重复重建提示注入；
  - 通过 `host-adapter` 接入宿主 `schedule/resolve-agent` 唤醒钩子：仅接管本 bot 当前活跃绑定 QQ 会话（含开放模式首次开会话落盘派生 ID 及群记忆目录兜底，配合 per-key 并发互等锁与 `await` 后 `currentSessionId` 复检，不劫持 Web 或孤儿会话），修复进程重启或空闲驱逐后定时任务空转不回发 QQ 的问题；`/new` 换新 `sessionId` 时同步更新 `persona-state.json` 消除漂移。

## [0.11.0] - 2026-12-04

> 本版本向后兼容 `0.10.x` 团档、角色卡与共享笔记，无需数据迁移；升级后请重启一次 `dsh` 进程以刷新后端 ESM 缓存。私人厂商 TTS（`speak.elevenlabs`/`deepseek`/`gsvUrl`）与点歌工具 `qqbot_sing` 已从公共包迁出，统一由 `ctx.qqbot` 伴生插件与通用 `speak.mode="openai"|"webhook"` 承接（旧配置残留字段可安全加载，保存一次设置自动清理）。

### 新功能与增强

- **对外公开 Cordis 服务接口（`ctx.qqbot` / `QQBotService`）与可插拔 TTS 架构**：
  - `im-qqbot` 现通过 Cordis 服务容器向外暴露 `ctx.qqbot`（`resolveSession`、`registerTtsProvider`、`listTtsProviders`、`sendVoice` / `sendImage` / `sendVideo` / `sendFile` / `sendText` 与 `paths`），允许同 profile 下的独立伴生插件无侵入扩展私人语音服务、自定义音频或点歌工具；
  - `qqbot_speak` 收口为统一三层合成链：外部 Cordis TTS Provider（默认 `priority=100`）→ 内置通用协议 `mode="openai"`（`/audio/speech`）或 `mode="webhook"`（通用 HTTP `tts/v1` 协议，`X-QQBot-Protocol: tts/v1`，返回音频二进制或 `204/404/501` 跳过）→ 免费 `edge-tts` 兜底；
  - `qqbot_send_file` 新增可选 `as_voice` 布尔参数：`as_voice=true` 支持任意音频自动经 `ffmpeg` 转 MP3 作为 QQ 语音泡发出，`as_voice=false` 可将 `.mp3`/`.wav` 等强制按普通文件附件发送并附带 `caption`。
- **独立战斗代理可配置人设（`dnd.combatAgent.persona`）、命令卡片精简与设置指引完善**：
  - `dnd.combatAgent` 新增 `persona` 配置（支持 `default` 默认肥鱼、`inherit` 跟随当前群激活人设、`none` 不加载人设、或 `standalone` 指定固定人设 ID），精简 DM `STYLE_COMMON_RULES` 避免与人设卡说话风格冲突；
  - 新增 `/effort` 思考强度命令与宿主命令桥接，精简 `/effort`、`/model`、`/dsh`、`/permission` 输出卡片，瘦身全量 D&D 与 QQBot 工具 schema 描述以节约工具定义上下文；
  - Web 设置页将战斗人设升级为下拉单选（仅 `standalone` 展开人设 ID 填空项），修复下拉控件样式，并补全全站设置项与人设管理区的操作说明。
- **D&D 反应窗口口语授权放宽、DM Override 覆盖、统一托管与多房间/空地战棋图**：
  - 放宽玩家本人文本表态识别：支持口语前缀/后缀、常用简称（如「开盾」「反制」「尖刻」「借机」）与前半句宣告+后半句提问的分句表达；当服务器已为该角色签发有效授权时，即使模型调用 `dnd_apply` / 借机攻击漏传 `authorization` UUID 也可自动匹配结算（仍严格拦截纯提问、闲聊、他人代喊、已拒用与伪造/过期口令）；
  - 全链路打通反应与托管状态下的 `dm_override=true`：`dnd_apply`（支持顶层及 `reaction.dm_override`）、`dnd_check(reaction=true / use_reaction=true)`、`dnd_position(use_reaction=true)` 与换位确认窗口均支持 DM 覆盖授权（含覆盖已拒用/已选/托管给队友状态且免强求 `declared_by`，并修复换位窗口开窗后切 DM 托管的死锁及 `assertDeclaredByOwner` 忽略 `dmOverride` 的问题）；
  - 统一托管入口与标记：新增玩家/管理员自助斜杠命令 `/dnd delegate [角色名] [dm|队友角色名|玩家昵称|none]`，与 `dnd_character update delegate` 共用 `resolveDelegationInput`（支持队友角色名、玩家昵称、成员编号、`dm`/系统/主持别名及批量 `names`），并在探索/战斗共用守则、`/dnd status` 与开战快照中统一展示 `[DM托管]` / `[托管→X]` 标记；
  - 支持无底图空地战与跨多房间战棋出图（`dnd_map(room=...)` 与 `/dnd status` 优先输出战棋图），并完善 DM 守则中的 NPC 主动扮演与 `dnd_prepare` 导演笔记指引。
- **D&D 战术移动瞬移（`teleport`）与离场脱战（`leave`）**：
  - `dnd_position(action="move")` 新增 `teleport=true`（支持 `x/y/z`、`to`、`away_from` 与可选射程 `feet`），迷踪步/任意门/妖精步等瞬移能力自动跳过墙体与敌群包围、不触发借机、不扣步行移动力，并允许在擒抱（速度 0）或升至高处时直接脱困落脚；
  - `dnd_initiative` 新增 `action="leave"`（支持 `name` / `participants`），可将离房或脱战角色干净移出先攻并清理站位；移出当前行动者时自动安全推进到下一顺位。

### 修复与加固

- **修复多个可共存反应互相跳过的问题**：拦截在结算 A 反应同一次调用里顺手 `decline` 未表态队友、按需自动重发仅含剩余待表态反应的精简按钮卡，并支持多人已同时点按钮时链式继续结算。
- **修复重访房间机关误触与已生效状态缺失**：`pendingTriggers()` 补齐 `t.requires` 条件校验（已通过 `flag` 关闭的陷阱如 50 号房镜子不再列为待触发）；新增 `roomActiveFlags()` 在 `dnd_move`、`roomCard` 与开战房间笔记中紧贴 DM 笔记显式提示本房已生效状态。
- **修复分队开战战场错位与战斗代理前情失忆**：`InitiativeState` 持久化主交战房 `room` 并收口 `resolveFightRoom()`，统一 `summarizeCombat()`、`roomCombatNotes()`、无参 `dnd_lookup(kind="room")` 与开战场地提示口径；非演练战斗子代理开战固定前缀增补最近进度存档、当前章已达成 `flags` 与未了结/近期账本；`dnd_chronicle search` 扩展为同时检索 `chronicle` 与 `summaries`。
- **修复超长单节原书截断、按钮滞后旧快照竞态与非参战离场探索**：`dnd_lookup(kind="source")` 对大段落文档改为围绕关键词命中行抽取上下文窗口并给出精确续读 `offset`；`sendDndFollowup` 在目标代理忙碌时等待 `whenIdle()` 后再校验按钮 `#R` / 先攻有效性并基于最新团况拼接快照，直接丢弃已落账的过期反应按钮；战斗子代理接管期间拦截非参战 PC 向非交战房间的跨房探索。

### 变更与破坏性调整

- **剥离私人厂商 TTS 与点歌工具**：从公共包移除 `speak.elevenlabs`、`speak.deepseek`、`speak.gsvUrl`/`gsvSpeed` 以及 `qqbot_sing` / `config.sing` / `singingWaitGuard`（`qqbot_fanart` 保留不变）；旧配置残留字段仍可安全加载，`/bot-doctor` 会提示迁移并可在保存一次设置后自动清理，原能力可由本地伴生插件通过 `ctx.qqbot` 无损承接。

## [0.10.0] - 2026-12-01

> 本版本向后兼容 `0.9.x` 团档与笔记，无需数据迁移；升级后请重启一次 `dsh` 进程以刷新后端 ESM 缓存。原 `qqbot_bili`、`qqbot_video_fetch`、`qqbot_video_frames` 与独立 `config.bili` 开关已合并收口至 `qqbot_describe_video` 与 `config.video`（旧配置中残留的 `bili:` 字段可安全加载，保存一次设置自动清理）。

### 新功能与增强

- **D&D 5e 战斗生物体型、多格占格与动态变形系统**：
  - 角色与怪物卡新增可选 `size`（微型 `tiny` / 小型 `small` / 中型 `medium` / 大型 `large` / 巨型 `huge` / 超巨型 `gargantuan`，默认 `medium`）、`footprint` 与默认近战 `reach`，SRD 刷怪（`srdMonsterInput`）自动导入 `size` 与最大近战触及；完全向后兼容既有存档；
  - `dnd_apply` 支持 `override_size` / `override_footprint` / `size_delta` 动态体型状态（如变形术变成 3×3 巨型霸王龙、变巨术 +1 档、缩小术 -1 档），战中体型增大时自动微调西北角锚点避墙避重，专注打断或移除状态时自动还原；
  - 全链路升级为 5e 边缘距离与多格碰撞：2D/2.5D 垂直高度重叠、多格寻路与开战自动阵型排布、体型差 `≥2` 档穿敌格（难行不可停格）、大 ≥2 档拖带免双倍耗速、`dnd_position move` 新增 `squeeze=true` 窄道挤压通行（自动挂/解「挤压」状态与攻防/敏捷豁免修正）、多格范围法术/持续区域/光环去重触发，以及 ASCII 字符图全占格绘制与 SVG 战棋图虚线占格框/体型铭牌渲染；
  - 新增按房间可选的 **DMG 六边形宫格战场（`BattleMap.grid="hex"` / `dnd_position action="terrain" grid="hex"`）**：默认维持 `'square'` 方格零影响既有存档与原书方格底图（`art`）；开启 `grid="hex"` 后自动切换为 Pointy-top odd-r 6 向等距寻路、视线、范围法术与持续区域、DMG 多格占格簇（大型 3 格 / 巨型 7 格 / 超巨型 12 格）、错行 ASCII 图与原生六边形 SVG 战棋出图；
  - 强化模组拆书与加载校验（`validateAdventure` / `adventureWarnings` / `adventureImageWarnings`）并新增一键自检命令 `npm run validate:adventures`：拦截自指门、自环出口、无法识别的出口检定技能/属性、非法怪物数值/体型（`size`/`footprint`/`reach`）与 `via`/`attitude`；自动巡检不可达房间、门与出口错配、缺少 `outside` 走廊、大体型生物塞不下/漏填 `size`、战斗底图缺失或疑似误用含编号/暗门的 DM 版原图，并在安装 `sharp` 时校验 `site.maps` 与 `battlemap.art` 的像素边界（防 10/20 尺图忘除 `art.cell`）。
- **D&D 动态地下城生态与 Boss 机制增强**：
  - 新增 `dnd_clock` 工具（开团与停团期均可用，永不泄露到玩家状态），支持登记绑定 `long_rest` / `short_rest` / `any_rest` / `manual` 节奏的一次性或循环世界/派系时钟，并在 `dnd_rest` 结算时自动推进与在工具返回值提醒 DM，随 `dnd_undo` 原子回滚；
  - `dnd_initiative` 新增开战与战斗代理交接时的邻室守卫/待触发事件上下文（不含 AC/HP/DC）、按轮次自动触发的 DM 私有战场提醒（`start` 的 `alerts` 与战中 `alert`）、一键跨房间/模组触发器增援（`reinforce`，自动处理未探索邻室刷怪防重刷）、战中交涉暂停/恢复（`pause`/`resume`，保留站位、顺位与区域、暂停回合按钮并开放非攻击类交涉检定），以及 5e 预备动作登记与到期清理（`ready`）；
  - `dnd_rule` 新增场景护盾节点绑定（`defense_mod.while_alive`，场上存活匹配节点全毁后自动解除抗性/AC 加值）与 Boss 神话/半血转阶段（`phase_shift`，归零自动清负面换二阶段血条或首次跨半血挂载状态与临时护盾，不吞伤害）。
- **随包附带 D&D 骰运统计、实战 DPS 账本与理论 DPR 计算器 Skill（`dnd-combat-stats`）**：随 npm 包提供 `skills/dnd-combat-stats/`（含 `SKILL.md`、多帧 `.jsonl.zstd` 会话日志自动解压去重脚本 `scripts/extract_rolls.mjs` 与统计绘图 CLI `scripts/dnd_stats.py`），支持全战役/分章节 d20 骰运分布与二项/正态假设检验（天然 1 率、区骰率 `≤5`）、全队累计造成伤害/单发最高爆发/命中率/重击率/承伤排行榜，以及任意 Build 在优势/劣势/精灵精准、GWM `-5/+10`、巨武器战斗与祝福术下的期望 DPR 与临界 AC 曲线看板生成。

### 变更与优化

- **统一视频理解接口（`qqbot_describe_video`）**：收口冗余视频与 B 站工具，将本地视频分段理解、B 站视频读取（支持 BV 号 / 完整链接 / `b23.tv` 短链、自动缓存、可选字幕开关 `include_subtitle`、可选置顶与热门评论 `include_comments` / `comments_limit`，以及 `skip_video=true` 零下载纯文本模式按 `start_seconds`/`end_seconds` 读取元信息、分段字幕与热评，不再提供搜索）以及原 `qqbot_video_frames` 高清抽帧复查（`timestamps` / `crop`）合并为唯一视频工具 `qqbot_describe_video`；移除 `qqbot_bili`、`qqbot_video_fetch`、`qqbot_video_frames` 及独立 `config.bili` 开关（统一由 `config.video` 控制，旧配置中残留的 `bili` 键在保存设置时自动清理，`/bot-doctor` 同步提示）；保留仅主人/管理员私聊可见的 `qqbot_bili_auth` 扫码登录并在拉取 B 站视频、字幕与评论时优先复用登录态 + `buvid3` 降低风控限流。
- **D&D DM 上下文瘦身与独立战斗代理守则拆分**：
  - 团况资源摘要（`resourceTag`）统一过滤零上限槽位并修正尾随数字空格，常规/战中快照仅展示已消耗资源并省略反应计数，战斗卡（`combatPartyContext`）去除背包与展开资源表改为紧凑 `resourceKeys` 索引；
  - 多章节模组自动按站点、房间、NPC 与任务引用推断 `flags` 归属章节：动态快照仅保留当前章节、跨章关联与全局 `flags`，完整剧情进展移入 epoch 缓存的 `dnd-background` 与备团上下文；
  - 主 DM 同房间常规刷新对未变化的长 `dmNotes`（`≥120` 字）自动去重（换房、变体切换、上下文压缩与回滚即时补全）；为独立战斗代理拆分精简 `COMBAT_AGENT_RULES`，剥离探索/解谜/备团/笔记等非战斗指令噪音。

### 修复与打磨

- **诗人激励去重自检与优先消费**：`dnd_resource(action="use")` 支出诗人激励前拦截自给与重复赋予已持有目标，自动推断附赠动作并挂载 100 轮（10 分钟）非专注 `[诗人激励]` 状态；`dnd_check(spend="诗人激励")` 优先消费角色身上的 `[诗人激励]` 状态而不误扣兼职吟游诗人自身激励槽；`dnd_apply` 重复挂状态时输出去重拦截提示。
- **护盾术与吸收元素反应窗口消抖与生命周期统一**：统一 `initiative.shielded` 与 `[护盾术]` 语义并避免 `stateAcBonus` 重复叠加 `+5 AC`；护盾术或吸收元素已生效期间（以及非元素伤害时）自动消抖跳过重复反应窗口并硬拦截重复消耗；修复 `魔法飞弹` 直伤与挂起结算忽略已生效护盾术的问题，并在下一回合开始（含跳过受惊回合）及战斗结束时自动解除并播报。
- **内置人设、模组指引与锁文件维护**：内置 `personas/*.md` 补充闲聊自然节奏指引；`dnd-module-authoring` 补充忠于原书地图/正文、严禁凭空脑补多余 `object` 的规范；清理 `pnpm-lock.yaml` 残留的 `playwright-core` 条目。

## [0.9.2] - 2026-11-27

> 本版本向后兼容 `0.9.1`，无需数据迁移；升级后请重启一次 `dsh` 进程以刷新后端 ESM 缓存。若之前在配置里手动保存过 `idleCompactProviders: "google"`，建议清空或改为 `google, */*gemini*` 以覆盖聚合 provider 下的 Gemini 模型。

### 新功能与增强

- **`desire` 回复欲望全灰区打分与窗口内多模态看图**：`groupTriggerMode = 'desire'` 默认直接启用灰区模型打分（仅保留 `@` 别人、斜杠命令、空消息、纯语气词与表情包接龙/防刷冷却的硬门控；将昵称命中、对话窗口与表情包类型作为线索喂给模型）；对话窗口内当打分模型声明支持 `image` 输入时自动附带最新 2 张图片（含纯图截图与非冷却表情包，复用本地缓存不重复下载）；跑团开团期允许插嘴时切换极克制的「旁观 DM」专用提示词，并同步简化设置页开关与文案。
- **随包提供 `/learn` skill、扩展偏好草稿与结构化笔记修订**：随 npm 包附带 `skills/learn/SKILL.md`；偏好草稿扩展识别习惯、默认做法、纠正与下次约定且允许与同轮验证草稿并存，支持主人在本地 DSH Web/Desktop 会话直接 `/learn` 审阅；共享笔记新增「召回正文 / 依据」结构化按预算完整召回、`qqbot_notes_manage(action="revise")` 审阅后原地修订，以及更明确的《人类观察日记》记录条件。
- **D&D 命名检查点、受控原书检索与模组加固**：新增里程碑自动检查点与 `/dnd checkpoint`、`/dnd undo`（开团与停团期均可用，群聊展示脱敏摘要）；新增 `dnd_lookup(kind="source")` 受控原书只读检索（单次硬限 3000 字）与 `dnd_prepare(brief=true)` 速览；支持探索期 `dnd_check(hold_for)` / `dnd_apply` 反应窗口、NPC `companion_status`（随行/留守/退队）、模组互斥触发器 `mutex` 与施法者 `spellbook`/`escort` 校验，并加入跑团期共享笔记自动召回降噪。

### 修复与优化

- **修复空闲压缩（`idleCompact`）与上下文统计**：`idleCompactProviders` 新增支持 `provider/model` 与 `model:<通配>` 匹配（默认调整为 `google, */*gemini*`），修复 `opencode` 等聚合 provider 走 Gemini 模型时不触发空闲压缩的问题；补齐 `cacheWriteTokens` 上下文统计、`openSession` 恢复/复用会话时回填最近 `contextTokens`、`routeOf` 对齐就地 `/model` 与 Web 切换，并在跳过时记录 `debug` 诊断日志及在 `/bot-doctor` 检查 `idleCompactMinutes >= sessionIdleTimeout` 冲突。
- **KV 缓存跨重载与同轮稳定性**：`PromptLatch` 支持原子落盘持久化，跨插件重载或宿主重启复用同一 epoch 锁；`promptEpoch` 在真实宿主事件流中仅随压缩递增、`agentUserTurnTag` 锚定 `turn/start`，避免 `system/message` 同轮替换击穿 KV 缓存。
- **插件设置项修复与清理**：将 `vision.timeoutMs` 接入 `callVision` 超时中止信号；`modelFailover` 请求探测优先读取宿主 `credentials` 凭据库；在 ElevenLabs 默认 `eleven_v4*` 模型下隐藏不生效的 `Style` / `Speaker Boost` 项并补全上游监测支持范围说明；微调内置私聊人设（`personas/*.direct.md`）的进度播报指引。

## [0.9.1] - 2026-11-26

> 本版本向后兼容 `0.9.0`，无需数据迁移；升级后请重启一次 `dsh` 进程以刷新后端 ESM 缓存。

### 新功能与增强

- **设置页轻量检查更新与一键复制升级 Prompt**：Web 设置页顶部新增只读版本条与「检查更新」按钮（6 小时内存缓存，离线静默降级）；检测到新版本时可一键复制给 AI Agent 的升级 Prompt 或直达更新日志，不自动修改磁盘或重启宿主。
- **主人 QQ 私聊经验草稿箱（`/learn` 联动）**：在主人 QQ 私聊中明确提出长期约定，或同轮定向 Vitest 检查失败→修改→复验全过时，保存一条独立经验草稿到当前 profile 的 `qqbot-learn-inbox`；仅在主人主动触发 `/learn` 时经 `qqbot_learn_inbox` 读取供审阅，不参与共享笔记召回，不自动写入正式笔记或技能。
- **D&D 战斗阵型求解与持续状态自动解除钩子（`ongoing`）**：
  - 开战自动阵型新增独立求解器，支持 5 / 10 / 15 尺目标间距与单角色站位微调。
  - `dnd_rule` 新增 `ongoing` 声明式钩子，支持按目标回合开始/结束自动复豁免、受伤解控、用动作唤醒（`dnd_apply` `wake_by`）与速度归零，并同步更新内置 `dnd-rule-extension` 技能文档。

### 加固与优化

- **附件下载 SSRF 防护与图片附带加固**：补全 IPv4（`0.0.0.0/8`、CGNAT `100.64.0.0/10`）与 IPv6 私网/链路本地/多播段拦截，改进入站图片附带校验并补充专项单测。
- **GIF 动图拼宫格兜底与告警完善**：新增纯字节 `countGifFrames` 统计兜底 `ffprobe` 返回空或 `N/A` 的场景，避免动图被误当单帧跳过，并补齐 `ffprobe`/`ffmpeg` 失败告警详情。
- **内置私聊人设微调**：更新内置 `personas/*.direct.md`，约定写代码/排障时的常规工具调用默认不逐步播报，仅在阻塞、需确认或长耗时任务有实质进展时简短同步。

## [0.9.0] - 2026-11-24

### 从 `0.8.x` 升级必读（含 Agent 排障指引）

- **交给 AI Agent 自动迁移 / 排障**：包内随附 [`docs/AGENT_GUIDE.md`](./docs/AGENT_GUIDE.md)（内含 `0.8.x → 0.9.0` 迁移清单、配置合并红线与排障速查），也可直接复制 [README](./README.md) 顶部 Quick Start 的 Prompt 交给 AI 助手代为核对升级。
- ① **更新后请重启一次 `dsh` 进程**：插件市场更新或只点「重载 profile」不会刷新 Node ESM 后端模块缓存；更新完成后重启 `dsh` 进程，并在 QQ 发送 `/bot-doctor` 完成升级自检。
- ② **部分扩展工具改为默认关闭**：`bili`（B 站只读）、`fanart`（搜图）、`reverseImage`（以图搜图）、`sing`（外部点歌）默认变为 `enabled: false`，如升级前依赖这些工具，请在「共享笔记、上游监测与扩展工具」折叠抽屉中重新开启。
- ③ **移除内置浏览器与第三方默认预设**：彻底移除内置 Playwright 浏览器（`qqbot_browser` / `playwright-core`）及 `asr.chat*`、`video` 直传、`modelFailover.backup*`、`dnd.combatAgent.*` 的第三方厂商默认值。旧版 `cordis.patch.yml` 仍可安全加载不阻断启动；保存一次设置会自动清理废弃 `browser` 字段，若残留内嵌 `groupPrompt` / `directPrompt`，可在设置页人设面板下方一键清除。

### 新功能

- **人设目录与自定义人设面板**：在设置页「会话、权限与人设进阶」中直接查看当前生效人设目录与人设清单（区分 `both` / `group` / `direct` 作用域），支持跨平台一键打开目录（Windows 经 `ShellExecuteExW` 拉起文件管理器并支持降级）、一键复制路径、在线生成新 `<id>.md` 人设模板；遇到后端未重载返回 `404` 时给出明确重启提示。
- **Agent 安装与迁移文档及 Quick Start Prompt**：新增 [`docs/AGENT_GUIDE.md`](./docs/AGENT_GUIDE.md)（覆盖全新安装、`@tencent-connect/dsh-qqbot` 冲突排查、`0.8.x → 0.9.0` 迁移与排障速查），并在中英文 `README` 的 Quick Start 提供可直接复制给 AI Agent 的 Prompt 块与手动命令行双入口。
- **`/bot-doctor` 升级漂移诊断与旧提示词一键清理**：`/bot-doctor` 新增检测残留 `browser` 字段、启用但未填自有网关的 `asr`（chat 模式）/`modelFailover`/`dnd.combatAgent`、以及填有参数但未开启的 `fanart`/`sing`；Web 设置面板在检测到旧 `groupPrompt`/`directPrompt` 时自动展示一键清理卡片，`persist` 保存时顺手清理 `browser`。

### 变更与优化

- **Web 设置面板重构与抽屉折叠**：首屏仅保留「快速上手」（私聊/群聊权限、主人 `openid` 含 `/bot-me` 指引、群触发模式）与「跑团」核心开关，其余设置归入 4 个默认折叠的 `<details>` 抽屉（含已启用状态摘要），并移除旧内嵌 `groupPrompt`/`directPrompt` 文本框。
- **剥离个人默认配置并内置公共人设包**：默认启用内置 `personas/` 人设库；TTS `roleVoices`（ElevenLabs / DeepSeek / 本地 TTS）改为直接按当前 `personaId` 精确匹配；清空第三方私有默认渠道与特定余额钩子；移除 `src/browser/` 与 `playwright-core` 依赖以大幅精简包体积。
- **宿主适配边界隔离与去私有化整理**：集中收敛 `ctx` 访问至 `src/host-adapter/` 并补齐边界守卫单元测试，全面去私有化公开配置文件、文档与模板。

## [0.8.1] - 2026-11-24

### 新功能

- **原子化 `/dnd end` 停团与下一场准备状态机**：停团整合进事务化状态机（原子保存存档、清理实时战斗态并向 DM 内部派发下一场内容准备提示），移除原有自动发送的静态「已暂停」回复。
- **角色托管（玩家转移控制权与 DM 托管防丢反应）**：`dnd_character` 新增 `delegate` 参数，支持将角色临时托管给队友（角色名或 U 编号）或交由 DM 接管（`delegate="dm"`）并保留原玩家绑定；托管期间按钮与口头授权自动生效，DM 托管可直接触发并结算反应窗口，避免玩家 AFK 丢反应或卡回合。

### 体验优化

- **`DndSnapshotGate` 收紧为“同轮锁死、跨轮首步穿透”**：同一轮用户对话的工具循环内（含连续换房、开战/结战、暂离/签到等 `structKey` 变化）锁定返回同一快照以实现 0 次 `Current runtime context` 重发，仅上下文压缩（`epoch`）与 `dnd_undo` 回滚（`forceSeq`）同轮例外穿透；跨入下一轮对话首步即自动跳过 4 轮节流一次性同步最终稳定团况。
- **包依赖与文档整理**：补全 `engines.dsh`（`>=0.1.0-rc.6 <1.0.0`）与 `0.2.2-rc.5` 兼容声明，精简 `@deepseek-ai/dsh-*` 的 `peerDependencies` 版本范围，同步更新 `README.md` / `README_EN.md` 并建议默认启用 PTC 模式跑团。

## [0.8.0] - 2026-11-22

### 新功能

- **D&D 5e 战斗机制补全（可转移专注、换位、自动摆位与状态图渲染）**：`脆弱诅咒` / `猎人印记` 支持击杀后与跨短休保留，新增 `dnd_resource(action="transfer")` 零消耗转移专注；`dnd_position(action="swap")` 支持队友同意换位（含按钮与文字零反应确认）；`dnd_position` 新增 `auto` 按前/中/后排优先级自动摆位；PNG/SVG 战斗图绘制正面蓝圈、负面红圈、双色半环及底部状态角标；移动途经持续危害区域自动给出拆分/绕行提醒。
- **条件战斗被动自动结算与可扩展规则增强**：原生结算 `巨兽杀手` / `巨像屠夫`、`偷袭`、`凶蛮攻击`、`精通重击` / `卓越重击`、`神圣狂怒`、`精通至圣斩`、`祝福打击`、`战地施法者`、`集群战术`、`血腥狂乱` 与未注册战斗被动提醒；`dnd_rule` 新增 `class_level`、`target_hp`、`target_max_hp` 公式变量及 `passive` / `class_filter` 等多类目标与回合条件钩子，并同步更新内置 `dnd-rule-extension` 技能文档。
- **法术反制/护盾术全链路反应与敌方法师 DM 提醒**：`reactionsOf` 自动从 `spells` 扫描反应法术并支持高环法术位兜底；敌方豁免法术、无 `damage` 法术攻击、`魔法飞弹`、持续区域与状态法术统一支持 60 尺自动挂起与确定性结算（`DC = 10 + 环阶` 检定、`护盾术` 默认 `+5 AC` 与魔法飞弹全免疫）；PC 施法或非重击命中敌方施法者时向 DM 输出仅限内部可见的 `【DM战术提醒】`。
- **插件能力、运维自检与多模态升级**：新增 `/bot-doctor` 运行时自检、`qqbot_image_gen` 与内置 `qqbot-image-studio` Skill、在线 TTS 后端与可配置 ASR/视频网关、统一群聊触发模式与扩展配置面板、内置人设包与事务化切换恢复、作用域记忆召回/媒体回复复核及机器人群出站消息归档。

### 体验优化与问题修复

- **团况注入按轮节流与资源同步修复**：`runtime-context` 团况按对话轮数节流，单轮连续多次攻击不重复刷新上下文（换房/压缩/撤销/结团立即穿透）；修复 PC 升级或兼职时新环法术位残留 `0/N` 与同名资源吞并问题，自动同步生命骰与 5e 法术位上限。
- **架构模块化与稳定性加固**：拆分 `gateway` 装配模块、`client/config-panel` 配置面板及原子文件/路径工具（`atomic-fs`/`paths`），收紧群访问控制与会话工具作用域边界，并加固签到恢复、法术链接与模组只读访问。

## [0.7.0] - 2026-11-18

### 新功能

- **持续战场区域（BattleZone）与地图渲染**：`dnd_position` 新增 `zone` / `remove_zone`，内置黑暗术、云雾术、毒雾、死云术、臭云术、蛛网术、匕首之云、月华之光、荆棘丛生、火墙术、沉默术等预设并支持自定义豁免/伤害/遮蔽/地形参数；`/dnd status` 与 PNG/字符战斗图实时渲染持续区域覆盖格与剩余轮数，移动穿过与回合进出自动结算豁免与伤害，重度遮蔽自动阻断借机，关联施法者专注并在到期或收战时自动移除。
- **2.5D 飞行高度与坠落结算**：角色与怪物支持 `fly_speed`、`hover`、高度 `z` 与房间顶高 `ceiling`，三维触及计算自动介入近战与借机；非悬浮飞行单位倒地、失能或速度归零时自动坠落并结算 `1d6 / 10 尺` 钝击伤害。
- **光环引擎、自动附伤与专注位闭环**：原生结算圣武士「守护灵光」动态豁免加值、「灵体卫士」15 尺减速与升环光耀豁免伤害；脆弱诅咒、猎人印记、神恩、变巨术、狂暴与多段武器 `riders` 在攻击命中时自动挂载骰子与伤害属性；支持生命领域（生命门徒、神佑医者、保全生命）、防护毒素及 `dnd_apply(drop_concentration)` 主动断专注自动回收派生状态与区域。
- **可扩展规则引擎（`dnd_rule`）与 `dnd-rule-extension` Skill**：支持以 `campaign` 或 `global` 作用域热注册自定义攻击、附伤、防御/抗性、豁免、光环与治疗钩子（内置无 `eval` 安全公式求值器），配套内置 `dnd-rule-extension` 技能文档指导 DM 与开发者建模村规及第三方扩展（如魔兽 5e、专武与个人宿命被动）。
- **Q 版表情制作与入库 Skill（`qqbot-sticker-maker`）**：随包附带 `qqbot-sticker-maker` 技能与离线 `sticker-cli.cjs` 工具（基于 `sharp`），支持源梗图 1024 网格比例测量、红青叠影对比、局部补丁拼接、白底泛洪去背与封闭白洞检测、原生透明导出、256px 成品 1:1 深浅底预览及 `stickers/index.json` 原子注册。

### 问题修复

- **战斗子代理收场尾轮漏播报修复**：修复战斗子代理调用 `dnd_initiative(action="end")` 后直接切回主会话导致最后一轮攻击/击杀过程在群内被吞的问题；现子代理会先完整播报尾轮战况，再将战后交接移交主 DM。
- **主备模型故障转移重启卡死修复**：修复开启 `modelFailover` 时插件在备用模型状态重启后 `ModelWatch` 初始状态失步无法切回主通道的问题，并在关闭 `modelFailover` 后自动清理历史残留的 `failover` 持久化记录。
- **战斗子代理上下文膨胀与群历史游标失配修复**：在战斗子代理作用域启用 `suppressRuntimeContext` 并强制对子代理静默 `required: true` 的 `qqbot:dnd-state` / `qqbot:sticker-additions` 运行时上下文（彻底消除每步工具改档重发的 `Current runtime context` 全量注入），改为每轮新消息仅在精简参战战况变化时前置一次增量快照，同时将 `resourceTag` 中重复显示的生命骰条目去重；对即将战后回收的战斗子代理全程禁用宿主级自动压力/溢出压缩及插件侧 `maybeAutoCompact`，避免战中误压缩与缓存失效；固定 `SessionManager.sessionIdFor` 始终返回主会话 ID，避免开战、备用通道切换与战后交回时触发全量群聊历史重灌；支持三级故障回退（`combatAgent -> modelFailover 备用源 -> 子代理内复用主 DM 生效模型路由 -> 主 DM`）并隔离跨模型 `reasoningEffort` 参数。
- **战斗结算护栏补强、译名归一与 `缓慢术` 闭环**：`dnd_apply` 拦截同次调用同时传 `damage` 与 `heal` 的混淆参数；新增同回合附赠动作法术与正牌法术连发提示；优化 `reactionsOf` 被动描述中否定句（如「无法借机」）的误提取过滤；补全《缓慢术》→`迟缓术` 状态自动结算（AC -2、速度减半、敏捷豁免 -2、禁止反应/借机及每回合 1 攻提醒），全面统一 SRD / 状态引擎 / 战场区域 / 内置光环与专长的多版本常见中文译名映射，并支持在 `/dnd status` 与 `/dnd map` 战斗图中渲染 `global` 作用域自定义危害光环。

## [0.6.0] - 2026-11-16

### 新功能

- **D&D 5e 群聊跑团系统（`/dnd` 与 17 个 `dnd_*` 工具）**：支持模组加载（地城与城镇双模式）、角色卡与法术/职业能力表管理、SRD 查询、网格战场寻路与 AOE 覆盖计算、迷雾玩家地图与 Emoji/PNG 战棋地图渲染、剧情账本（Chronicle）与背景钩子、签到开团及快照回滚。
- **结构化状态引擎与回合账本**：完整支持 PHB 14 种状态、6 级力竭与常见战斗状态（祝福术、护盾信仰、加速术、狂暴、闪避、隐形、专注联动等）的自动优劣势、AC/豁免骰、速度归零、倒地半速自动起身与抗性结算；工具返回自动附带单行「当前回合账本」，所有自动规则均提供 `ignore_state_mods` 逃生阀。
- **分段反应窗口与精准回滚**：支持命中前（`foe_attacks` / `attacked`）、暴击确认（`enemy_crit`）、受伤后（`damaged`）分段反应询问与一次性服务端授权校验；`dnd_undo` 支持按步骤序号 `steps`、掷骰编号 `#R` 或角色开局站位精准撤销，不误伤开战先攻。
- **专用战斗子代理、自动备用通道回退与演练沙箱**：开战后可将战斗结算委派给独立子会话模型（主会话锁定为等待视图，战后自动汇总未播报账本与队伍净变化交回主 DM）；当主通道遇到 429 配额或连接异常且已启用 `modelFailover` 时自动无缝切至备用通道续接，无备用通道或主备均失败时抑制原始 JSON 刷群并向主 DM 透出原因；`dnd_initiative(rehearsal=true)` 支持梦境/切磋沙箱战后自动还原。
- **模组制作 Skill（`dnd-module-authoring`）**：内置面向 AI Agent 的模组编写指南与隔离打包规范。
- **`qqbot_booru_fetch` 搜图工具**：按 tag（如 `shinosawa_hiro rating:general -ai-generated`）在 safebooru 上取一张 `latest`/`random` 的图，自动去重（`media/fanart/seen.json`，发出去的那张由 send-file 回调记为已发）、校验文件头与大小、落地到 `tmp/fanart/yuri-<id>.<ext>` 并返回路径，直接喂给 `qqbot_send_file`。角色新图推送这类定时任务不用再每轮手搓下载脚本。danbooru 本体对这台机器走 Cloudflare 质询（API/cdn 全 403），safebooru 是同一套 tag 语法的镜像且同图同字节，故统一走它。
- **纳入 DSH 插件管理**：可在 DSH Web 的「插件」页安装、启停 `dsh-dungeon-master`，并在组合包详情页直接调整配置，无需手改 profile 文件。
- **配置项扩展**：新增群聊未 @ 回复概率、群历史条数、会话闲置超时、主人 openid、文件访问白名单/敏感路径等可编辑项。
- **表情自动收藏**：bot 会根据自己看到图片时的情绪，决定是否调用 `qqbot_save_sticker` 收藏；工具按内容哈希去重、更新 `stickers/index.json`，并把新表情注入后续对话的表情清单，不再需要手改人设里的固定对照表。
- **图文同发**：`qqbot_send_file` 新增 `caption`，图片/视频/文件可以和整段文字作为同一条富媒体消息发出；QQ 会话 prompt 优先使用 caption，不再单独回一段文字。
- **B 站只读工具**：新增 `bili_search`、`bili_video`、`bili_comments`、`bili_subtitle` 及扫码登录 `bili_login` / `bili_login_check`；只读、凭证存本机、不注册发评论/投稿/私信等写操作。
- **原生读图**：新增 `deepseek-native` pi-ai 路由（`deepseek-flash`，text+image）和 `vision.native`；QQ 入站图片经 attachments 转为 ImageBlock 直接交给主模型，跳过 `qqbot_describe_image` 的转述。`qqbot_describe_image` 保留为 OCR/图表 fallback。
- **`/new` 自动迁移定时任务**：`/new` 时捕获旧会话 active 的 daily/weekly/cron/every 任务，在新会话第一条消息注入 `schedule_list` / `schedule_create` 重建指令（并提醒搜图类任务改用 `qqbot_booru_fetch`、临时文件落 `tmp/`）；一次性 after/at 不迁移。此前 cron 任务不在迁移范围内，会一直留在旧会话里按老 prompt 跑。
- **桌宠余额兼容 `deepseek-native`**：通过 `petApi7340.balance.register` 注册同接口的余额 provider（`/user/balance` + `DEEPSEEK_API_KEY`），并带 DeepSeek 峰/谷档位；切换 native 后桌宠不再显示 `unsupported`。
- **梗图/表情匹配**：新增 `qqbot_match_sticker`，按 SHA-256 在本地 `stickers/index.json` 查完全相同的图；配套 `meme-recognition` skill 在未命中时用 OCR + KnowYourMeme/萌娘百科/百度/B站等文本检索。当前仅精确哈希，感知哈希待后续。
- **共享笔记（长期记忆）**：`notes.root`（默认 `cwd/notes`）下的 Markdown 作为所有会话共享的记忆；每条消息按内容自动召回相关段落注入，另有 `qqbot_notes_search` / `qqbot_notes_save` 工具。本地 BM25 + 中文二字切词，无需向量服务。
- **群历史图片**：群记忆记录图片 URL，被触发时下载最近 4 张历史图片，以 `[图片#n]` 标注并原生注入，bot 能看到之前群里发的图。

### 体验优化

- **配置入口调整**：端内配置从「设置 → QQ 机器人」迁移到「插件 → 已安装插件 → dsh-dungeon-master」；设置页保留扫码绑定与状态查看。
- **链接安装定位修复**：通过 `ctx.baseUrl`、`DSH_PROFILE_DIR` 与安装链接探测定位 profile，修复本地路径安装时扫码/配置写入找不到 profile 的问题。
- **运行方式说明**：以 Web 插件方式运行时 bot 与 DSH Web 同进程，请勿同时启动独立 profile（如旧的启动脚本），避免同一机器人建立两个连接。

### 问题修复

- **模型 ID 说明更正**：`deepseek-official` 下 V4.1 Flash 的模型 ID 为 `deepseek-flash`；`deepseek-v4-flash` 属于 `deepseek-vision` 路由，避免在官方路由下继续使用旧 ID。
- **长 prompt 保存失败**：手动配置请求体上限从 4KB 提到 256KB，配置面板保存两条完整 system prompt 时不再触发 `request body too large`。
- **伪工具调用兜底**：模型偶尔把 `qqbot_save_sticker` 写成文本标签；出站层会剥离标签并补执行收藏，不再把 XML 发给用户。
- **伪 send_file 标签兜底**：`<qqbot_send_file>...` 文本标签会被出站层剥离，且不会重复触发发送。
- **`/new` 后旧会话失联**：保留「旧 sessionId → 当前会话」的退役映射，旧定时任务被恢复时仍能路由到当前 QQ 会话；发送失败的文本会挂起，下一次用户消息注入 `[上次未送达]` 供补发。
- **审批卡片审批失败**：pending 改为发卡片前登记，避免快速点击竞态；旧卡片/插件重载后的点击会提示「审批已失效」，不再让 QQ 显示审批失败。

### 安全

- **权限收紧**：`allowlist` 为空时不再退化为 `['*']`（fail-closed）；`/model`、`/preset` 修改仅主人/管理员；审批按钮仅主人/管理员可点；新增 `adminOpenids` 配置。
- **B 站登录权限**：`bili_login` / `bili_login_check` 仅私聊主人/管理员可调用，群聊直接拒绝；已有登录凭证时 `bili_subtitle` 也只对私聊主人/管理员开放；搜索/视频/评论改用游客态，不消耗主人账号。

### 文档

- README 补充 DSH Web 插件管理运行方式、文件访问配置、表情自动收藏与安全提交说明；`.gitignore` / `.npmignore` 排除运行期媒体和本地表情包素材。

## [0.5.2] - 2026-10-12

### 问题修复

- **修复全新安装无法启动的问题**：0.5.1 的依赖声明仍为旧版 QQ Bot SDK 范围（`^1.0.4`），全新安装解析到 1.0.4 后，掉线日志功能在启动时崩溃（`TypeError`），插件无法激活。现已更正为 `^1.0.5`。
- **旧版 SDK 兼容降级**：对已残留旧版 SDK 的环境，掉线日志监听降级为跳过并输出升级提示，不再阻断插件启动。

## [0.5.1] - 2026-10-12

### 新功能

- **端内扫码绑定**：在 DSH 桌面版 / Web 的设置页「QQ 机器人」栏目即可完成绑定——手机 QQ 扫码或手动填写 AppID / AppSecret，绑定状态实时可见；未绑定时侧栏会自动打开引导页。支持一键更换凭据与解绑。
- **端内配置面板**：常用配置告别手改文件——私聊 / 群聊访问控制（开放、白名单、停用）、群聊是否需要 @机器人、流式输出、工具结果展示、模型覆盖与补充指令，保存后自动生效。

### 体验优化

- **升级 QQ Bot SDK 至 1.0.5**：机器人掉线时日志会说明掉线原因以及是否会自动恢复；连接始终无法建立时快速失败并给出明确原因，不再一直等待。

## [0.5.0] - 2026-09-08

### 新功能

- **图片理解**：发送图片给机器人，它会自动理解图片内容（截图、照片、图表等），可结合文字指令一起分析。
- **发送文件**：机器人可将本地文件（文档、图片等）直接发送给你，不再局限于纯文字回复。
- **主动提问**：机器人遇到不确定的信息时，会主动向你提问，并通过按钮让你一键选择，交互更顺畅。
- **操作确认**：执行敏感或关键操作前，机器人会先发起确认，你通过「允许/拒绝」按钮即可放行或拦截。
- **会话压缩**：新增 `/compact` 指令，一键压缩当前会话历史，保留上下文的同时释放空间，适合超长对话。
- **预设切换**：新增 `/preset` 指令，查看或切换机器人的人格/行为预设。
- **网络延迟检测**：`/bot-ping` 升级，返回网络传输耗时与插件处理耗时，方便排查连接延迟。

### 体验优化

- 长任务执行超时延长到 30 分钟，复杂任务不再中途中断。
- 私聊与群聊按场景注入更贴合的系统提示词，回复更符合语境。
- 主动消息推送失败时自动降级为被动回复，减少「机器人没反应」的情况。
- 图片等媒体文件使用后自动清理，避免长期占用磁盘空间。

### 问题修复

- 修复 `/stop` 指令无法真正中止正在生成内容的问题（此前为无效操作）。
- 修复操作确认通道的注册顺序问题，确保确认请求能被正确捕获和处理。

### 文档

- README 补充 `/preset`、`/compact` 等新增指令说明，以及扫码升级引导。

## [0.4.0] - 2026-08-16

### 新功能

- **扫码链接**：二维码显示异常时，可直接点击终端输出的链接，在浏览器中完成扫码。

### 体验优化

- 支持 Windows 平台自动保存扫码凭据（此前会因路径问题失效）。
- 凭据自动保存失败时，会明确引导手动配置，不再静默丢失已有配置。

### 文档

- 新增扫码示意图与升级引导。

## [0.3.0] - 2026-08-15

### 新功能

- **文件理解**：给机器人发送文件，它会自动下载并理解文件内容，支持解压、读取、分析等操作。
- **流式回复**：回复内容实时逐段显示，无需等待全部生成，体验更流畅自然。
- **过程可见**：机器人执行任务（运行命令、读写文件）时，用户可以看到它在做什么，不再是一个"黑盒"。
- **出错提示**：任务异常结束时，机器人会明确告知错误原因，不再出现"半截回复"或"毫无反应"。

### 体验优化

- 群聊中正确显示发言者昵称，不再显示一串看不懂的字符。
- 群聊回复后自动清理历史上下文，避免多轮对话相互干扰。
- 语音消息识别后只保留文字，不再附带无效链接。
- 机器人现在会"真正动手"了：面对「下载、解压、安装」这类请求，会用工具实际执行，而不是只复述操作步骤。

### 问题修复

- 修复机器人无法读写文件的问题（此前工作目录配置错误）。
- 修复流式回复中可能出现的重复内容、分片过少等显示问题。

## [0.1.0] - 2026-08-14

### 新功能

- **首个版本**：QQ 机器人接入 AI 助手，支持私聊与群聊对话。
- **模型切换**：支持切换不同的 AI 模型。
- **常用指令**：内置帮助、状态查询、会话管理等指令。
- **扫码绑定**：首次使用扫码即可完成机器人绑定，配置简单。

### 问题修复

- 修复配置解析问题。
