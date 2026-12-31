# Agent 安装与版本迁移指引（`dsh-dungeon-master`）

本文档面向帮助终端用户安装、初始化、配置或升级 `dsh-dungeon-master`（Cordis 插件 ID：`im-qqbot`）的 AI Agent（如 DSH Agent、Claude Code、Antigravity、Codex 等），提供可直接执行的检查流程、操作红线与 `0.12.x / 0.11.x / 0.10.x / 0.9.x / < 0.9.0 → 0.13.x`（含 `0.8.x` 及更早版本）迁移清单。

---

## 一、操作红线（Agent Guardrails）

1. **禁止修改包内公开模板**
   - 严禁修改 `node_modules/dsh-dungeon-master/cordis.patch.yml` 或仓库源码目录下的 `cordis.patch.yml`。
   - 所有用户级配置一律写入宿主 profile 目录下的 `~/.dsh/profiles/<profile>/cordis.patch.yml`（Windows 为 `%USERPROFILE%\.dsh\profiles\<profile>\cordis.patch.yml`；未指定时默认 `<profile>` 为 `web`）。
2. **修改配置前必备份，并做 YAML 最小合并**
   - 改写 `~/.dsh/profiles/<profile>/cordis.patch.yml` 前，先复制一份时间戳或 `.bak` 备份。
   - 用 YAML 解析器（如 `js-yaml`）解析顶层数组后，仅定位并合并 `id === 'im-qqbot'` 条目的 `config`；严禁整文件字符串覆盖，避免误删其他插件条目、已有凭据或权限名单。
3. **凭据脱敏，禁止代填未知渠道**
   - 绝不在终端回显或聊天回复中输出 `appSecret`、`apiKey`、环境变量真实密钥或私人 TTS `voice_id`。
   - 绝不自行编造或硬编码第三方 API 网关 URL、模型 ID 或 Key 环境变量名；缺失时先询问用户自有渠道配置，或留空继承 DSH 主模型路由。
4. **注意热更新与重载边界**
   - 安装、升级或本地构建后，先按[让新版插件生效](#让新版插件生效)检查目标 profile。不要仅凭构建成功、保存设置或刷新网页就报告后端已更新，也不要默认重启整个宿主。

---

## 二、全新安装指引（Fresh Installation）

### 1. 环境预检

向用户确认目标 `<profile>`（常见为 `web` 或 `qqbot`）后，检查：

```bash
node -v        # 需 >= 20.3.0
dsh --version  # 需 >= 0.1.0-rc.6 且 < 1.0.0
```

### 2. 冲突插件检查（若此前装过上游 `@tencent-connect/dsh-qqbot`）

`dsh-dungeon-master` 与 `@tencent-connect/dsh-qqbot` 共用 Cordis 插件 ID `im-qqbot`，不能同时启用：

1. 检查 `~/.dsh/profiles/<profile>/package.json` 的 `dependencies` 是否包含 `@tencent-connect/dsh-qqbot`。
2. 若已安装上游包：
   - 先备份 `~/.dsh/profiles/<profile>/cordis.patch.yml`；
   - 运行 `dsh plugin --profile <profile> remove @tencent-connect/dsh-qqbot`（或按宿主命令卸载旧包）；
   - 原 `cordis.patch.yml` 中 `id: im-qqbot` 下的 `appId`、`appSecret`、`ownerOpenid`、白名单与媒体配置可直接沿用，无需重绑。

### 3. 安装插件

- **方式 A：从 npm 安装（推荐）**

  ```bash
  dsh plugin --profile <profile> add dsh-dungeon-master
  ```

- **方式 B：从本地源码挂载（开发者 / 改源码用户）**

  ```bash
  pnpm install && pnpm run build
  dsh plugin --profile <profile> add /abs/path/to/dsh-dungeon-master
  ```

- **可选运行依赖与性能建议（提示用户按需开启）**：
  - `sharp`：可选安装，用于在 `/dnd map` 与战斗回合输出 PNG 战棋/迷雾地图（缺省时自动降级字符图）。
  - 系统 `ffmpeg` / `ffprobe`：用于视频抽帧/关键帧分析及部分语音格式转码。
  - **推荐开启 PTC / Code 模式**（如 `@deepseek-ai/dsh-tool-executor-ptc` 或宿主预设中的 Code 模式）：跑团单回合常连续调用多个 `dnd_*` 工具，开启 PTC 可显著降低工具往返轮次、时延与上下文消耗。

### 4. 首次绑定与 5 分钟跑通检查

1. 在 DSH Web 或 Desktop 的「插件 → QQ 机器人」用手机 QQ 扫码。也可在设置页手填 AppID 和 AppSecret。不要让用户在聊天中发送密钥。
2. 未发布源码版首次识别到扫码账号时，让用户在绑定页核对脱敏 ID，亲自点击「确认设为主人」。主人私聊有终端权限。确认后插件把该账号加入原有私聊白名单并启用白名单模式。已禁用的私聊保持禁用，群权限保持原样。选择「仅绑定机器人」会保留当前权限。取消或等待 5 分钟后需重新扫码。
3. 使用 `0.15.0`、手填凭据、跳过确认或没有扫码 ID 时，若尚未设置主人，请用户发送 `/bot-me`，在「主人 openid」填入个人 ID。群 ID 不能代替个人 ID。使用私聊白名单时也要加入自己的 ID。
4. 确认主人和访问名单后再拉群。用 `/bot-ping` 检查连通性，用 `/bot-doctor` 检查配置。在群里 @机器人 并发送 `/dnd start`，查看签到消息或文字提示。

---

## 三、版本迁移指引（Version Migration）

### 通用升级步骤

1. **备份配置（团档无需担心）**：
   - 备份 `~/.dsh/profiles/<profile>/cordis.patch.yml`。
   - 跑团存档与日志存放在 `<dnd.root>/campaigns/`（默认 `<cwd>/dnd/campaigns/`），插件升级不会删除团档与角色卡。
2. **执行升级**：
   - npm 安装用户：执行 `dsh plugin --profile <profile> upgrade dsh-dungeon-master`（若宿主要求指定版本或重装，可用 `dsh plugin --profile <profile> add dsh-dungeon-master@latest`）。
   - 源码挂载用户：进入插件目录执行 `git pull && npm run clean && npm run build`。
3. **应用并验证**：按下节检查新版本是否已加载，再核对对应版本的迁移清单。

### 让新版插件生效

先确认目标 profile 和插件实际加载的路径。宿主尚未运行时，直接启动该 profile。宿主已经运行时，按以下情况处理：

- **插件管理器返回 `applied`**：直接验证，不必再启停一次。
- **刚在本地构建或用命令行更新，尚未应用**：支持模块热替换的 Web profile 可在侧边栏「插件」页触发重组。例如，若 `im-qqbot` 的开关可用，先确认允许短暂断开 QQ，等机器人空闲后再停用并重新启用。
- **`restart-required` 或宿主不支持模块热替换**：若有 `restartReason`，先查明原因；征得用户同意后再重启目标 `dsh` 进程。
- **`failed`**：先查看导入或启动错误，修正后再重载。不要假定旧版本仍在运行。

在 DSH `0.2.2-rc.5` 中，插件管理器和 HMR 的 profile 文件监听会检查已加载模块的磁盘变化，包括本地链接包的构建产物。默认 `root: []` 不监听源码，因此单跑 `npm run build` 不会触发重载。Config Editor 的配置重组本身不替换模块；刷新浏览器也只更新前端。其他宿主版本请核对对应版本的 `@deepseek-ai/dsh-hmr` 说明。

用 `/bot-doctor` 和 `/bot-ping` 检查配置和连通性。升级发布版时核对 `/bot-version`。同版本重建时要验证改过的行为，例如在支持视频续看的版本中，对超过 120 秒的视频指定 `end_seconds=120`，检查工具是否在 `truncated=false` 时仍返回 `nextStartSeconds=120`。前端也有改动时，再刷新设置页核对。

---

<a id="persona-migration"></a>

### `0.15.0 → 未发布源码版` 迁移检查表

以下变更只适用于从源码安装的开发版。升级前备份当前 profile 配置、实际生效的人设目录、表情目录与索引。保留旧版插件和配置副本，便于同时回退。

<a id="dnd-plugin"></a>

#### 随包跑团子插件

1. 保留一个 `im-qqbot` 条目。主入口按原有的 `dnd.enabled` 自动挂载 `qqbot-dnd`。不要把子插件工厂再添加为独立 profile 条目。沿用 `dnd.root` 与原来的工作目录，升级前备份实际团档、归档和检查点。
2. 从旧源码目录更新时，先确认位于插件仓库根目录，执行 `npm run clean` 和 `npm run build`，以免旧的工具实现留在编译目录。安装已构建的 npm 包无需此步骤。
3. 在空闲时按下文步骤重载插件。可先用 `/dnd switch list` 只读核对团档。普通聊天应隐藏跑团工具，已开团的聊天应能继续使用。停团后核对原有归档和检查点。不要为了测试在日用群发 `/dnd new`。
4. `fileAccess.sensitivePaths` 中的相对路径按配置的工作目录解析，空项忽略。检查本地转写和反搜使用的文件是否位于允许的目录。配置写回仍保留隐藏凭据字段。
5. 笔记向量检索优先沿用现有密钥配置、环境变量，两者都为空时再查询宿主提供的同名凭据 QQBOT_EMBEDDING_API_KEY。仅使用无需鉴权的本地接口时可留空。

<a id="image-plugin"></a>

#### 随包图像子插件

1. 保留现有的 `im-qqbot` 条目和包名 `dsh-dungeon-master`。原设置页继续编辑 `fanart`、`reverseImage` 和 `imageGen`，各自的 `enabled` 默认关闭。无需迁移密钥或白名单。
2. 任一开关打开时，网关在启动过程中挂载一个 `qqbot-image` 子插件。不要在 profile 里再添加一行。`dsh-dungeon-master/image` 供开发者导入工厂函数，手动重复挂载会导致工具名冲突。
3. [按宿主方式重载](#让新版插件生效)后检查实际工具列表。三个开关分别控制 `qqbot_fanart`、`qqbot_reverse_image` 和 `qqbot_image_gen`。全部关闭时这三个工具都应消失，`qqbot_send_file` 和原有表情功能应保持可用。验证时可只检查注册情况，避免上传图片或产生生图费用。
4. 如果启动日志提示 `tools` 不可用，请先恢复宿主工具服务，再重载整个 `im-qqbot`，让权限守卫和工具一起注册。保留 `media/fanart` 去重记录和现有临时目录。

#### 绑定与重绑

升级已绑定的机器人无需重新扫码。重绑已有主人的机器人时，核对设置页里的主人和私聊白名单仍为原值。换用另一个机器人应用后，应核对原个人 ID 是否仍适用。不要为测试解绑正在使用的账号。

#### 人设、称呼与音色

1. **先迁称呼，再保存设置。** 在旧配置中找到 `replyDesire.names`，将仍需使用的称呼去重后补入生效目录下 `default.group.md` 的 `names`。若默认群人设沿用 `default.md`，先复制该文件为 `default.group.md`，保留原有正文和文件头。只给需要响应这些称呼的人设添加别名。新版设置页移除了全局别名字段，保存时会清理旧键。
2. 在 `<id>.md` 顶部维护 YAML 文件头。群聊与私聊需要不同内容时，分别使用 `<id>.group.md` 和 `<id>.direct.md`。例如下列文件会响应「示例角色」「小示」「示例」，新收藏的表情以 `demo_` 开头。

   ```markdown
   ---
   name: 示例角色
   names: [小示, 示例]
   stickerPrefix: demo
   ---
   这里写人设正文。
   ```

3. 用 `/persona` 切换后检查群聊点名、归档署名和笔记匹配。未选择人设时读取对应场景的默认人设。群聊点名只认明确声明的 `name` 与 `names`，同名忽略大小写去重。笔记仍匹配人设 ID。如需用文件名中的 ID 唤醒，请把它也写入 `names`。
4. `stickerPrefix` 只写文件名前缀。用字母、数字或汉字开头，后续可用下划线和短横线。前缀最多保留 32 个字符，空格转为下划线，结尾的下划线由插件补齐。未填写或不合法时回退到安全的人设 ID，再回退到 `default`。切换人设后重复收藏同一张图片应返回原文件。旧表情和索引无需改名或重建。
5. 使用人设音色映射时，工具显式指定的 `voice` 优先，其次是当前人设文件头的 `voiceId`、`speak.roleVoices` 中的 ID 映射和 `speak.defaultVoice`。Edge 使用显式 `voice` 或 `speak.voice`。如需填写实际音色 ID，请保存在自用的人设目录中。

<a id="persona-model"></a>

#### 按聊天和人设记住模型（未发布源码版）

用 `/persona` 切换人设，再用 `/model provider/model [档位]` 绑定模型。用 `/model` 查看当前选择，用 `/effort` 查看或调整推理强度。同一人设在不同群和私聊中分别记忆。默认人设也有自己的绑定。人设文件和设置页无需修改。

- 同一张 `/effort` 卡片可多次换档和重置。`/effort reset` 清除显式档位，保留已绑定的模型。换人设、重开会话或更换模型后，请重新发送 `/effort`。
- `/model reset` 只清除当前聊天中当前人设的绑定。未绑定的人设先采用生效中的故障转移模型，否则使用相应的群聊或私聊默认模型。
- 在 Web 中打开同一聊天的另一个人设会话，**主动更换模型或档位**，该人设下次被咨询或切回时会使用新选择。当前 QQ 人设不切换。仅打开历史不会写入绑定，`/new blank` 之前的旧会话也不能改写新绑定。宿主只在选项发生变化时发出选模事件，升级前的历史选择不会自动补录。
- 正常使用主线路时，在 Web 选回本聊天配置的默认模型和默认档位，会解除该人设的绑定。故障转移期间或聊天跟随宿主默认时，给非活跃人设指定的模型仍会单独保存。主备切换不会唤醒冷会话，未绑定的人设在下次使用时对齐当前线路。
- 切换人设后，首次入站、定时唤醒和手动 `/compact` 都会先核对当前选模。DSH 0.4 的压缩器有独立的摘要选模策略，默认优先使用上次实际回答的模型。
- 在主人私聊里咨询另一人设时，对方用自己的模型回答。切换人设时，交接摘要仍由来源人设当时使用的模型生成。

升级前可备份 `model-prefs.json`。旧版每个聊天的模型偏好首次读取时归给当时活跃的人设，其他人设继续使用各自的绑定或默认模型。会话 ID 和 preset 沿用原有存储方式。升级后可切换两个人设分别执行 `/model`，再切回核对。也可以在 Web 更换非活跃人设的模型，确认当前聊天的选模未变，随后切换到目标人设核对。回退到不识别 `personaOverrides` 的旧版前请保留新版偏好文件。

<a id="persona-consult"></a>

#### 跨人格咨询（实验，默认关闭）

升级不必添加配置。未设置或 `personaConsult: false` 时不注册 `qqbot_persona_query` 和 `qqbot_persona_ask`，不改变原有人设切换和 QQ 消息流程。它与宿主自带的跨会话工具是两个开关。

1. 要试用，请在隔离的 Web profile 中确认宿主已提供 `sessionController.resolveAgent` 和 `session_send_message`，并在插件配置中明确设置主人。缺少这些条件时跳过注册，旧宿主仍可正常聊天。
2. 在主人私聊里使用 `/persona` 分别和两个人设聊过，再切回发件人。打开「会话、权限与人设进阶 → 跨人格咨询（实验）」，保存并按下文核对插件后端已重载。
3. 在同一私聊问「现在能咨询谁？」。模型用 `qqbot_persona_query({})` 查询当前人设和候选人的 ID、显示名、别名、绑定状态。PTC 可用 `inspect(await tools.qqbot_persona_query({}))`。查询不恢复会话、不切模型、不占用咨询次数。返回的 `canAsk` 表示本轮能否尝试投递，实际空闲状态在投递时核验。打开「显示工具结果」也不应直接贴出查询原文。
   - 明确说「请问问同桌对这个方案的意见，把她的答复告诉我」。模型可在同一轮按查询结果调用 `qqbot_persona_ask`，参数为 `persona`（优先用 ID，也接受显示名或唯一别名）和 `question`（最多 1200 字）。一次发起回合最多投递一次，不能填写任意会话 ID。没有用过的人设、已归档的人设、群聊、他人私聊、跑团与非 QQ 来源不能发起或接收此类咨询。
4. 对方用自己的历史和人设回答。咨询期间会禁用收件方的 DSH 工具。AGY 等外部 Agent 的原生工具有独立权限，尚未验证能否一并禁用，使用这类收件方时建议保持咨询关闭。问题和回答会留在对方的会话历史中，回信还会以工具结果返回发起会话（最多 2000 字）。发起方的整段历史不会自动复制。QQ 只由发起方对外作答，打开「显示工具结果」也不会单独贴出内部回信。
5. 目标忙或正在交接时请稍后重试，不排队、不插话。咨询期间尝试切换或 `/new`（含 `blank`）应提示忙，结束后可切换到原目标会话。取消、超时（90 秒）或重载不自动重投；已投递时等目标停止后再释放占用。`/new blank` 后不能再咨询上一次空白重开之前的绑定。
6. 开发仓构建后运行 `node scripts/check-persona-consult-host.mjs <含 node_modules 的 DSH 安装根目录>`。默认走原生工具和内存会话；加 `--ptc` 走 PTC 注册器及嵌套工具调度，加 `--cold` 在临时 JSONL 持久层释放并恢复收件会话，两项可组合。脚本运行真实 DSH 0.4 Agent 和工具链，模型、Web 控制器路由和 PTC 程序驱动使用离线替身，不连 QQ。上线前仍须实测在线模型、真实 Web 控制器、QQ 收发和插件重载。关闭开关并重载即可停用，不清空既有人设或会话。

<a id="owner-private-files"></a>

#### 主人私聊的额外文件权限

`toolAccess.ownerPrivateFiles` 默认关闭。需要在普通允许目录之外使用文件时，先用 `/bot-me` 核对 `ownerOpenid`，再在设置页显式开启「主人私聊访问额外文件」。仅设置主人身份不会开启该选项。

- 在主人的原私聊内调用 `qqbot_send_file`，省略 `target` 即发回本人。这项额外权限不允许把文件直接发往群聊或其他私聊，也不授予管理员和白名单群。
- 可以用 `qqbot_sticker` 的 `match` 检查图片是否已收藏。只有确认图片适合分享时才使用 `save`。**收藏会将图片存入所有人设共享的表情库，其他聊天也可能使用。** 关闭权限不会删除已经收藏的图片。
- 常见凭据文件仍会被拦截。主人私聊原有的完整终端权限不变。文件参数检查无法隔离终端进程能读取的文件，关闭此开关也不会撤销终端权限。

<a id="image-delivery"></a>

#### 媒体工具迁移表

| 工具 | 现有调用如何改 | 发生异常后如何处理 |
| --- | --- | --- |
| `qqbot_image_gen` | 去掉 `send`、`target`、`caption`。只生成、编辑并保存图片，从 `files` 选择需要投递的文件。 | 要求直发的旧调用会在生图前被拒绝。批量结果标为 `partial` 时，按 `requested` 和 `errors` 核对缺项，保留已生成的文件。请求超时或响应中断时先核对上游是否已处理，避免重复计费。 |
| `qqbot_send_file` | 将选中的路径传入 `file_path`，配文用 `caption`。受限群省略 `target` 即可发回本群，无需开通终端。 | 查看下方的 `status`。投递失败时只处理原文件，无需重新生图。 |
| `qqbot_transcribe` | 用 `file` 指定原文件，从 `text` 读取逐字稿。可选 `start_seconds` 为相对原文件开头的非负整数秒数。 | `partial` 为真时检查 `incompleteReason`。`duration_unknown` 表示从指定位置最多处理了 10 分钟，先核实总时长。`chunk_failed` 时检查脱敏的 `chunkError`，修复后用同一文件和 `start_seconds=nextStartSeconds` 续转。 |
| `qqbot_reverse_image` | `matched` 表示有匹配，`no_match` 表示查询成功但无匹配。 | `partial` 时先查看已有结果。`partial` 或 `failed` 时，检查服务、凭据和额度后，只补查 `failedSources` 中的来源。 |

生图默认保存到工作目录下的 `tmp/imagegen`。配置了 `tmpDir` 时使用该目录下的 `imagegen`。如需从自定义输出目录发送，需同时满足会话路径权限与 `sendFile` 白名单。原生工具和 PTC 共用实际送达的配文记录。语音气泡不支持配文。

| 发送状态 | 下一步 |
| --- | --- |
| `sent` | 已发送。`captionSent` 和 `sentAsVoice` 表示此次是否送达配文、是否发送为语音。 |
| `duplicate` | 本次没有重发。需要补充配文时另发文字即可。 |
| `unknown` | 回执不明确。先核对 QQ 聊天记录，确认未送达后再补发原文件。 |

同一进程对同一目标、同一文件版本、同一发送模式的并发请求只投递一次。成功或送达待核实后 20 秒内会拦截重复发送，改配文也不会绕过去重。语音和普通附件按实际发送模式分别计算。排队时取消会阻止该条投递。取消等待重复请求不会中断原请求。已交给 QQ 的请求不能靠取消撤回，重试前先核对聊天记录。

**升级验收**　按[加载步骤](#让新版插件生效)确认新版插件和工具已生效，检查 QQ 心跳与归档检索范围。用可公开的测试图片核对表情前缀、去重和配文。群内同类终端权限申请待审批时直接等待原按钮的确认。按钮发送或白名单写入失败时权限保持不变，排查投递或目录写权限后重新申请。

---

<a id="voice-and-turns"></a>

### `0.14.1 → 0.15.0` 迁移检查表

单独升级 QQ 插件可以沿用原配置和数据。请先备份 profile、会话与附件、笔记、团档和角色目录，再按下列项目验收。

**宿主版本**

- `0.4.0-rc.1` 已在 Web 实测插件加载、QQ 登录与心跳、会话恢复和模型目录。`0.2.2-rc.5` 与 `0.4.0-rc.1` 通过服务端类型检查、选模和问答监听回归。此前验证的版本还包括 `0.1.0-rc.8`、`0.2.0-rc.2`、`0.2.1-rc.5`。宿主自身的 Node.js 版本要求仍然适用。
- 同时升级宿主时，给两个版本分配独立的 `DSH_HOME` 并保留旧版快照。仅更换 profile 名称仍会共享会话和工作区表。0.2.2 不能读取 0.4 写入的 `environment/change` 事件或 v3 工作区表。请勿将新日志覆盖回旧端。
- 另行隔离用户目录中的 `.dsh-qqbot` 以及显式配置的笔记和团档路径。切换前确认旧端 QQ 退出、定时任务无重复投递。上线后用 `/model` 核对当前模型，并验证一次问答交互只出现一份问题。

**私聊归档与历史检索**

- `notes.dailySummary` 默认关闭。开启后会将筛选过的主人私聊片段交给日终和周审模型。请分别确认模型、推理档位和数据处理范围。需要本地处理时，两项都选本地模型。候选仍需通过 `/learn` 审阅。
- `qqbot_history_search` 支持可选的 `regex` 过滤。普通群聊和私聊只检索当前聊天。只有主人私聊及已验证的本地主人交互可以指定其他群或使用 `*` 检索多个群。其他私聊始终不可检索。

**QQ 语音输入**

- 在「富媒体、视觉、语音与生图 → 语音输入与转写」检查「优先把 QQ 语音直接交给会话模型」(`asr.native`，默认开启)。开启富媒体理解后，支持音频的会话会收到用户发送的语音原声。DSH 保存音频附件，会话消息只记录附件引用。若希望沿用纯文本转写，关闭 `asr.native`。
- 在「会话、权限与人设进阶 → 默认会话模型」查找「支持音频」标记。实际使用当前会话选定的模型，包括在 Web 或用 `/model` 切换的模型。宿主须能传递原生 `FileBlock`，适配器须声明 `audio` 和原生媒体限额。QQ 语音优先下载 WAV，必要时在本机解码 SILK。单条语音下载最多 10 MiB，原生输入还受 `media.maxMB` 和路由上限约束。
- 直传成功时跳过 QQ 识别文本和自动转写。无法直传时，`asr.preferQQ` 默认优先使用 QQ 已给出的文字。只有开启「启用在线语音识别」(`asr.enabled`) 才会自动调用配置的转写服务。想保留原声同时避免自动外送转写，请开启 `asr.native` 并关闭 `asr.enabled`。原声仍会发往当前模型。手动调用本地文件转写工具 `qqbot_transcribe` 仍使用配置的转写服务。
- 用一条没有附带文字的语音验收。核对会话的用户消息中有音频附件，机器人直接回应说话内容。换到不支持音频的会话，检查能否获得 QQ 文本、已配置的转写结果或明确的无法读取提示。

**轮中收到新消息**

- 在「会话、权限与人设进阶 → 会话与上下文压缩」设置 `turnMessageMode`。选「排队」(`queue`) 时，本轮结束后合并处理等待消息。选「插话」(`steer`) 时，整轮都可补充。选「短时插话」(`window`，默认) 时，沿用 `steerWindowMs`，默认 10 秒，设为 0 时始终排队。前两项忽略窗口长度。
- 群聊只有明确 @ 机器人的消息才会自动插话。运行工具时会等待工具完成再插入。Web、后台任务等在 QQ 队列外启动的回合仍先等待结束。
- 在 QQ 里用 `/queue 下一轮再替我整理成表格` 或 `/steer 只看第二份文件` 单独指定这一条的处理方式。空闲时都直接开始一轮。排队时检查显式排队回执，本轮不应提前看到这条消息。插话时检查工具没有中断、补充内容只处理一次。

### `0.14.0 → 0.14.1` 迁移检查表（无需迁移数据）

**群文件按需取件**

- 更新后检查工具列表中是否有 `qqbot_fetch_file`。如自行限制工具，请仅在需要处理附件的 QQ 群放行它。
- 在开启媒体下载和群历史的测试群，连发两份小文档后 @ 机器人说“用第一份改第二份”。确认群历史含两条不同的 `qqfile:` 引用，不含签名链接；按编号取件时核对文件内容。闲聊不应触发文件下载。
- 工具只在当前群最近 `historyLimit` 条带文件的消息中查找。引用失效或 QQ 链接过期时，引用原件并 @ 机器人，必要时重发。

**私聊扩展**：使用 `ctx.qqbot.registerGroupTurnHook` 的扩展可选实现 `onDirectTurn(peerId)`。私聊消息会等回调结束再进入串行队列，回调应在释放静默任务占用后及时返回。可通过 `ctx.qqbot.getSessionRuntime().isDirectQueued?.(peerId)` 查询队列状态。原有群聊钩子无需改动。

**压缩与会话交接**

- 私聊默认只用 DSH 自身的压缩策略。按上面的步骤重载插件并刷新设置页，在「会话与上下文压缩」中确认「私聊也启用 QQ 后台压缩」默认关闭。原配置中的 `autoCompactPrivateRatio` 不会自动打开它，已有摘要不会被还原。
- 如需恢复旧行为，打开该开关（`autoCompactPrivate: true`）。私聊再次使用原有轮末阈值、窗口比例和空闲规则；轮末阈值与空闲分钟数分别设为 0 可独立关闭对应规则。群聊与手动 `/compact` 不受此开关影响。

- 群聊轮末仍按 `autoCompactTokens` 触发，并沿用调工具时的推迟规则。由 DSH 计量、核验工具配对和压缩旧消息，近期原文保留目标为 50,000 token 与阈值一半中的较小值，按用户消息边界向前取整。若无可压前缀或宿主不支持分段压缩，跳过本次操作，宿主自己的压力压缩不受影响。
- 以上保留规则不适用于手动 `/compact` 或独立的空闲压缩。需要避免空闲时另做全量压缩，可设置 `idleCompactMinutes: 0`。

- 普通聊天用 `/new` 刷新工具或应用新预设。换人设和重开共用最近 20 条对话正文（合计最多 20,000 字符），不复制旧系统提示、工具定义或可执行的调用。首句已取走原话时，后续请求只补送摘要一次。摘要失败仍保留已有背景和原话，并标明缺失。手动压缩或会话打开期间，重开会提示稍后重试。
- `/new` 直接读取已有的 DSH 压缩摘要。近期原话已覆盖其余对话时无需模型请求。需要补充内容或切换人设时，插件按历史覆盖位置取材，用中文五节格式整理，标明来源人格、时间和会话位置。单条长工具结果最多保留首尾合计 5,000 字符，任务编号从截断前的记录单独提取。
- 重开摘要生成期间可正常聊天。此时切换人设会提示 `/new` 仍在后台整理旧会话，切换请求不会排队，摘要结束后请手动重试。人设切换期间修改模型或推理档位会提示重试；此时发 `/new` 则会等待切换结束再尝试重开。重开会话时，定时任务改绑不等待后台摘要。
- `/new blank` 不带旧交接和旧群历史，之后切到其他人设也从新的会话开始。不会删除聊天归档、长期笔记或定时任务。活动跑团使用独立团档，不补送重开前的聊天。
- 连续操作时，分别在重开摘要完成后切换人设、在人设切换完成后立即重开，确认最新话题仍在。检查交接记录中的摘要状态，不能仅凭近期原话判断摘要生成成功。
- 排查连续重开时，可在 `/new blank` 后不发普通消息直接再发 `/new`，确认空白前的群消息没有回流。模拟长摘要失败后再重开，确认仍有不完整提示。切换期间若通过 Web 补充消息导致切换中止，重试后应能看到这条补充。

### `0.13.1 → 0.14.0` 迁移检查表（向后兼容团档与配置，无数据迁移）

`0.14.0` 完全兼容 `0.13.x` 及更早版本团档、角色卡、配置与共享笔记，无需数据迁移；新版加载后刷新浏览器即可查看新版网关连接状态视图，并按需核对以下新特性：

- **依赖与打包变化**：`@tencent-connect/qqbot-nodejs` 升级至 `^1.1.0`；`docs/battlemap-authoring.md` 纳入包内；`skills/dnd-combat-stats` 不再随 npm 包发布；`ctx.qqbot` 新增通用伴生插件扩展钩子（`registerToolGate` / `registerGroupTurnHook` / `registerSilentToolBypass` / `syncSessionTools` / `getSessionRuntime`）。
- **战场生产**：先加载新版后端，再使用新模组。旧后端不认识草稿和地表限制。标记为 draft 的图禁用自动阵型、rank 与 near，按原图手绘或显式给 x/y；缺少 review 的老模组维持原行为。保留手绘缓存，必要时经 DM 确认后用 clear_terrain 恢复模组版（会丢弃手绘）。不要在战斗中强制更新或覆盖团档。见[制图与验收](battlemap-authoring.md)。
- 分队：`/dnd scene` 按查询者的角色定位，`/dnd scene party` 看主队公开位置，`/dnd map room 68 grid` 查看已共享房间。分队发现的新房按未共享处理，DM 核对玩家转述后 `dnd_scene action=share room=<id>`，或归队后解除遮蔽。旧档非主队位置先核实。`record` 用在场角色真名作为 actor，label 可省略。
- 编号现场图：为 `points` 增加配套的 `board:{title,auto,objects:[{point,encounter?,clearedBy?,doneLabel?,obstacle?}]}`。编号由对象顺序决定，公开地标坐标须落在玩家底图；visible 文字不得含解法。`clearedBy` 用已公开状态 flag，`obstacle` 精确匹配预设场地物件名。`auto:true` 启用首次进房和进度变化发图，原书讲义优先，战斗中不追加探索图。
- 同房全灭型机关使用 `encounter` 指向一次性本房刷怪事件，`counter:{label,finish,flag,closed,opened}` 关联自动完成事件。真实同房死亡才结算；桌上明确叙事全灭时可用 `dnd_story action=resolve id=<遭遇事件> defeated=true`，撤退、投降、删卡不算。计时仍由 DM 裁定，确认周期重置用 `dnd_story action=flag id=<完成标志> on=false`。旧档无来源时不要据已触发猜测已击败；有终态标志则沿用。
- 逐格核准的场地使用 `battlemap.art.strictShade=true`，`shade` 是不可通行的外轮廓。仅同底图、同裁剪旧场地自动升级，原有越界人物先复核再用 `dnd_position set` 调整。实团验收：检查进房一次、开柜未点灯、原房战后进度和闸门一致，分队未共享时不显示局部图，确认共享后成员能查到正确房间。
- 旧团档和配置无需转换。构建并按下文加载后，确认在开团工具列表里新增 `dnd_scene`、`dnd_handout`；不需要给群开放通用文件发送或终端权限。原有团不会追溯发图，已探索房间可手动出示。
- 在模组顶层 `handouts` 数组登记 `{id,title,image}`；可选 `crop:[left,top,width,height]`、`grid:{rows,cols}` 和 `variants:[{flag,image,crop?}]`（按顺序首个命中，缺省继承裁剪）。改编层需自行声明讲义，底座图片用 `baseId:img/…`。每项最多绑定 `room`、`trigger`、`npc` 之一，只有明确 `auto:true` 才在对应事件后尝试发图。私密、须搜索或翻译才看到的内容不要设置自动触发。只登记人工审核的玩家图；不要靠文件名检查来识别图内机密。
- 安装可选依赖 sharp 并执行 `node scripts/validate-adventures.mjs <模组根目录> --id <模组ID> --strict`。检查讲义所有变体、底图、裁剪范围。图片不可用时不回退到未裁剪原图。网络结果未知时先核对群消息；只补发讲义，不重跑行动。
- 在房间 `points:[{id,label,x,y,markerFlag?}]` 登记探索底图绝对像素地标。DM 用 `dnd_scene focus` 定位，`mark` 加短标签，`note` 更新公开事项，`record` 只记录公开实验。玩家用 `/dnd scene`、`/dnd map room grid`、`/dnd handouts`、`/dnd handout 1` 和 `/dnd map puzzle` 查询。复看按最近成功出示的版本，不随私有 flag 预览未发图。
- 房间可选 `mechanism:{remoteFrom?, indicators?:[{when?,text}], actions:[{id,label,outcomes:[{requires?,trigger?,set?,clear?,feedback}]}]}`；`requires` 使用原条件语法，按顺序首个满足的结果生效，`trigger` 仅引用本房已有事件。出口、标签和状态共用 flag。仅在确认角色能接触机关后用 `dnd_scene operate` 结算；远程还需指定已探索设备房间和操作者。时间、环境特殊裁定和伤害另结，不能把私密回传写进公开反馈。

### `0.13.0 → 0.13.1` 迁移检查表（向后兼容团档与配置，无数据迁移）

`0.13.1` 完全兼容 `0.13.0` 及更早版本团档、角色卡、配置与共享笔记，无需数据迁移；新版加载后，核对以下可选新特性：

1. **会话归档恢复（`/unarchive`）、句柄冲突防误建新会话与 `sessionIdleTimeout=0`**：
   - 会话在 DSH 端被归档后，QQ 侧会返回带 `/unarchive`、`/new` 快捷点击标签的明确提示，不再静默丢消息；写句柄被另一窗口占用时自动短暂重试并给出清晰提示，不再误创建新 UUID。
   - 如不希望闲置会话被自动回收，可在设置页「会话、权限与人设进阶」或 profile `cordis.patch.yml` 中将 `sessionIdleTimeout` 设为 `0`（默认仍为 `1800000` ms，即 30 分钟）。
2. **双端提问竞态、`/steer` 命令、手动绑定私聊确认与 `/learn` 鉴权收紧**：
   - `ask_user_question` 改为 QQ 与宿主桌面/Web 端并行先答先赢；新增 `/steer` 显式转向命令并过滤群命令不入群历史；手动填写凭据在私聊为 `open` 时弹出二次确认；`/learn` 仅认 QQ 入站标注的主人原话区间；无需修改既有配置。

---

### `0.12.x → 0.13.0` 迁移检查表（向后兼容团档与配置，无数据迁移）

`0.13.0` 完全兼容既有 `0.12.x` / `0.11.x` / `0.10.x` / `0.9.x` 团档、角色卡、配置与共享笔记，无需配置或团档迁移；新版加载后，刷新浏览器查看新版模型选择器，核对以下 2 项即可：

1. **设置页统一宿主模型选择器与 `modelFailover` 免凭据探测（兼容保留旧键）**：
   - 新增只读端点 `/qqbot/im-qqbot/models`（零密钥，实时读取宿主 `ctx.llm` 模型目录与推理档位；不可用时回退只读 `~/.dsh/settings.yaml`），设置页五大模型槽位（默认会话模型、回复欲望打分、战斗代理、外部视觉、故障转移备用模型）全面升级为宿主 Composer 风格选择器。
   - `modelFailover` 现优先使用宿主 `ctx.llm.stream()` 流式探测首 token 时延（自动复用宿主凭据，支持任意宿主已配 Provider，主用路由留空时可回落宿主默认）；旧配置中的 `primaryApiKeyEnv` / `backupApiKeyEnv` 标为 `@deprecated`（仍兼容读取并在保存设置时回填保留，无需手动清理或补填）。
2. **D&D 多团档切换（`/dnd switch`）、2PC 磁盘事务与 5e 骑乘战斗（零迁移增量）**：
   - 新增 `/dnd switch [编号|归档id|模组]` 与 `campaign-tx.ts` 2PC 事务引擎（`.tx/` 事务日志与同盘暂存区），各团档的主档、`history/` 回退栈与 `checkpoints/` 检查点独立归档与切换；新增 `dnd_position action="mount"|"dismount"` 骑乘战斗与开停团/切档串行生命周期编排；既有团档直接兼容，无需任何迁移。

---

### `0.11.x → 0.12.0` 迁移检查表（向后兼容团档，建议自检历史定时任务）

`0.12.0` 完全兼容既有 `0.11.x` / `0.10.x` / `0.9.x` 团档、角色卡与共享笔记，无需配置或团档迁移；新版加载后核对以下 2 项即可：

1. **历史定时任务排查与一键改绑（强烈建议老用户执行）**：
   - 旧版本因未适配 DSH v2 `target.sessionId` 与 `rrule` 格式、且未接管 `schedule/resolve-agent`，曾出现过切人设/`/new` 后任务滞留旧会话或重启后空转丢消息的问题。
   - 在 QQ 中运行 `/bot-doctor` 查看「定时自检」摘要；若提示存在**滞留旧人设任务**，可直接运行 `/bot-doctor fix-schedules`（可先 `/bot-doctor fix-schedules dry` 预览）将其安全改绑到当前活跃会话（内置跨会话同规则查重，防新旧双跑）。
   - 若提示存在**未绑定孤儿任务**或**目标会话已损坏任务**，`/bot-doctor fix-schedules` 不会盲目删除，而是打印精确 `taskId` / `sessionId`；Agent 应先向用户确认哪些需保留/删除，再通过 `schedule_edit` 或停机备份 `~/.dsh/storages/schedule.json` 后精准清理。
2. **D&D 5R 共存、战斗请示与模组改编层（均为可选增量）**：
   - 新增可选配置 `dnd.defaultRuleset`（`'5e' | '5r'`，默认 `'5e'`；旧团档缺省自动视作 `'5e'`）、战斗代理只读请示主 DM（`dnd_consult_dm`）、独立模组改编层（`adaptation.json` / `entities`）、势力表 `dnd_faction` 与战略时钟 `progress`/`milestones`、大纲占位 `Site.status: "outline"` 及 `prep-queue.json` 联动；不改动既有配置即可直接使用。

---

### `0.10.x → 0.11.0` 迁移检查表（向后兼容团档，无数据迁移）

`0.11.0` 完全兼容既有 `0.10.x` / `0.9.x` 团档、角色卡与共享笔记；新版加载后核对以下 3 项即可：

1. **语音合成收口与 `ctx.qqbot` 扩展口**：
   - `config.speak` 移除 `elevenlabs`、`deepseek`、`gsvUrl`/`gsvSpeed`，统一为 `mode: 'edge' | 'openai' | 'webhook'` + `endpoint`/`apiKey`/`apiKeyEnv`/`model`/`defaultVoice`/`roleVoices`/`speed`/`timeoutMs`/`fallbackToEdge`。
   - 点歌工具（`qqbot_sing` / `config.sing`）已从公共包迁出；若用户仍需私人厂商 TTS（如 ElevenLabs、DeepSeek TTS、本地 GPT-SoVITS/VoxCPM）或自定义点歌/音频服务，可改用通用 `speak.mode="webhook"`，或在同 profile 下挂载依赖 `inject = ['qqbot']` 的独立 Cordis 伴生插件（完整协议与示例见文末「六、语音与扩展接口规范」）。
   - 残留的 `sing` 与旧 `speak` 私有字段可安全加载；插件启动日志与 `/bot-doctor` 会主动输出迁移提醒，在设置页保存一次配置即自动清理。
2. **`qqbot_send_file` 新增可选 `as_voice` 开关**：
   - `as_voice: true` 支持任意音频自动经 `ffmpeg` 转 MP3 按 QQ 语音泡发出；`as_voice: false` 可将 `.mp3`/`.wav` 等强制按普通文件附件发送并附带 `caption`。
3. **战斗代理独立人设（`dnd.combatAgent.persona`）与 D&D 战斗加固**：
   - 默认 `'default'`（加载默认人设），支持 `'inherit'`（跟随当前群激活人设）、`'none'`（纯战斗主持）或指定人设 ID（设置页以单选呈现，选 `standalone` 时展开独立人设 ID 填空项）。
   - 新增 `/dnd delegate` 统一托管命令、`dnd_position move(teleport=true)` 瞬移、`dnd_initiative leave` 离场脱战、重访房间 `requires` 触发过滤与已生效状态展示、分队开战 `initiative.room` 锁定、战斗交接前情摘要/账本联合检索、原书关键词切窗及按钮旧快照竞态防护（旧团档自动兼容，无需迁移）。

---

### `0.9.x → 0.10.0` 迁移检查表（向后兼容，无数据迁移）

`0.10.0` 完全兼容既有 `0.9.x` 团档、角色卡与共享笔记；新版加载后核对以下 2 项即可：

1. **视频与 B 站工具收口至 `qqbot_describe_video` / `config.video`**：
   - 移除了冗余工具 `qqbot_bili`、`qqbot_video_fetch`、`qqbot_video_frames` 及独立开关 `config.bili`；B 站链接 / BV 号 / `b23.tv` 短链与本地视频分段/抽帧均统一由 `qqbot_describe_video`（受 `config.video.enabled` 控制）承载，并保留主人/管理员私聊专属的 `qqbot_bili_auth` 扫码登录。
   - **Agent 检查与处理**：旧 `cordis.patch.yml` 中残留的 `bili:` 字段可安全加载不报错，在设置页保存一次配置即自动清理（`/bot-doctor` 也会提示）；若用户此前仅开启了 `bili.enabled: true` 而关闭了 `video.enabled`，需向其确认是否开启 `video.enabled: true`。
2. **新增随包 Skill（`dnd-combat-stats`）与跑团校验命令**：
   - 包内新增 `skills/dnd-combat-stats/`（骰运分布、实战 DPS 账本与理论 DPR 计算器）与 `npm run validate:adventures`；若宿主未自动发现包内技能，可按需复制到目标工作区的 `.agents/skills/dnd-combat-stats`。

---

### `< 0.9.0 → 0.9.x / 0.10.x` 迁移检查表（含 `0.8.x` 与更早的 `0.5.x`–`0.7.x`，Agent 逐项核对）

`0.9.0` 起的核心变化是**剥离作者个人默认配置、移除内置重型浏览器依赖、精简设置页首屏**；所有低于 `0.9.0` 的存量版本（无论是 `0.8.x` 还是 `0.5.x`–`0.7.x`）直升 `0.10.x` 时，请先核对上方 `0.9.x → 0.10.0` 项，再逐一核对以下 5 项（若起点低于 `0.8.0`，再补查第 6 项）：

#### 1. 非核心扩展工具改为默认关闭（Opt-in）
- **变更**：`fanart`（搜图）、`reverseImage`（以图搜图）默认 `enabled: false`（原 `0.9.x` 的独立 `bili` 开关已在 `0.10.0` 合并进 `video.enabled`；原 `sing` 点歌工具已于 `0.10.0` 之后迁出公共包，详见上方「未发布变更」）。
- **Agent 检查与处理**：
  - 读取用户旧 `cordis.patch.yml` 与使用习惯，确认升级前是否依赖其中某些工具。
  - 若需要保留 `fanart` / `reverseImage`，向用户确认后在 `im-qqbot.config` 显式补齐 `enabled: true`，或提示用户在设置页「共享笔记、上游监测与扩展工具」折叠抽屉中开启；若依赖旧 `sing`，改用基于 `ctx.qqbot` 的独立伴生插件。

#### 2. 第三方渠道默认预设已清空（继承宿主路由或按需显式填写）
- **变更**：`asr.chatBaseUrl` / `asr.chatModel` / `asr.chatApiKeyEnv`、`video` 直传端点、`modelFailover.backup*` 与 `dnd.combatAgent.*` 不再内置特定第三方厂商默认值，未填写时全部为空。
- **Agent 检查与处理**：
  - 检查 `cordis.patch.yml` 中是否开启了以下任意项：
    - `asr.enabled: true` 且 `asr.mode === 'chat'`（或未指定 `mode`，默认 `'chat'`）
    - `video.directEnabled !== false`（若不配直传网关且已配 `vision` + `ffmpeg`，会自动降级本地抽帧宫格 + 视觉模型）
    - `modelFailover.enabled: true`
    - `dnd.combatAgent.enabled: true`
  - **若开启了其中某项但相关渠道字段为空**：不要留着隐式等报错，也不要编造厂商 URL，请明确询问用户自有的 `<your-provider-id>` / `<your-base-url>` / `<your-model-id>` / `<YOUR_API_KEY_ENV>` 后补写（`dnd.combatAgent` 若不需独立小模型，建议直接保持 `enabled: false` 继承 DSH 主模型）。

#### 3. TTS 人设音色映射改为按 `personaId` 直接匹配
- **变更**：移除了旧版硬编码的三别名转换，语音合成统一按当前会话激活的 `personaId` 匹配 `speak.roleVoices`（顺序：精确 `personaId` 映射 → 人设 `.md` frontmatter `voiceId` → `defaultVoice`）。注：`0.10.0` 之后公共包已将旧 `speak.{elevenlabs,deepseek,gsvUrl}` 收口为统一 `mode=openai|webhook` 或 `ctx.qqbot` 外部插件。
- **Agent 检查与处理**：
  - 检查 `im-qqbot.config.speak` 与 `personas.root` / `~/.dsh-qqbot/personas/` 下现有 `.md` 文件名；若存在旧 `elevenlabs`/`deepseek`/`gsvUrl` 字段，按上方「未发布变更」迁入统一 `speak` 配置或独立伴生插件（**操作中切勿输出原 `voice_id` 或密钥明文**）。

#### 4. 移除内置 Playwright 浏览器与跨插件桌宠余额钩子
- **变更**：彻底移除 `qqbot_browser`、`src/browser/` 与 `playwright-core` 依赖（大幅缩小安装体积），同时移除针对特定本地模型余额的桌宠钩子。
- **Agent 检查与处理**：
  - **兼容性**：用户旧 `cordis.patch.yml` 若仍残存 `browser:` 配置块，新版 `ConfigSchema` **会安全容忍未知键，不会启动报错**；可在征得用户同意后再清理该冗余片段。
  - 若用户此前用 `qqbot_browser` 做网页交互，建议其在 DSH 中改用独立 Computer Use 插件或浏览器 MCP 方案。

#### 5. Web 设置面板结构调整（兼容性无破坏）
- **变更**：打开 DSH Web「插件 → QQ 机器人」设置页时，首屏仅保留「快速上手」（私聊/群聊权限、主人 `openid` 含 `/bot-me` 指引、群触发模式）与「跑团」核心开关，其余设置归入 4 个默认折叠的 `<details>` 抽屉中（抽屉右侧附当前启用项摘要）。
- **Agent 注意**：配置键名与保存协议完全未变，只需在引导用户手动改某个进阶选项时，按新分组名提示其在对应折叠抽屉内查找：
  1. `跑团进阶与战斗代理`
  2. `会话、权限与人设进阶`
  3. `富媒体、视觉、语音与生图`
  4. `共享笔记、上游监测与扩展工具`

#### 6. 若起点低于 `0.8.0`（`0.5.x`–`0.7.x` 直升 `0.10.x`），额外核对
- **群触发配置收敛（`0.8.0+`）**：旧的 `requireMention`、`groupReplyProbability`、`replyDesire.enabled` 仍保持兼容回退，但新版统一以 `groupTriggerMode`（`mention` / `probability` / `desire` / `all`）为准；升级后如 `/bot-doctor` 提示历史冲突，按用户实际意图清理冗余旧键即可。
- **权限收紧与 `ownerOpenid`（`0.6.0+`）**：`access.c2cMode` / `access.groupMode` 为 `allowlist` 且名单为空时已改为 fail-closed（不再等同放行所有人）；`/model`、`/preset`、配置与审批按钮仅主人/管理员可用，若旧配置未设 `ownerOpenid`，提醒用户发 `/bot-me` 补填。
- **运行方式与内嵌提示词（`0.6.0+` / `0.8.0+`）**：若从早期独立启动脚本迁到 DSH Web 插件托管，确保同一机器人只在一个进程运行（不要双连互踢）；旧配置里手写的 `groupPrompt` / `directPrompt` 仍会覆盖生效，如需改用内置/本地 `personas/*.md` 人设管理，可在设置页「会话、权限与人设进阶」点击「清除旧内嵌提示词」。
- **依赖与运行环境**：确认 `Node >= 20.3.0`、`dsh >= 0.1.0-rc.6 < 1.0.0`，且 profile 下未锁死旧版 `@tencent-connect/qqbot-nodejs < 1.0.5`。

---

### 从上游 `@tencent-connect/dsh-qqbot` 迁移清单

1. 备份 `~/.dsh/profiles/<profile>/cordis.patch.yml` 与现有 `dnd/`、`notes/` 目录。
2. 在 `<profile>` 中卸载 `@tencent-connect/dsh-qqbot`（确保不会在同一个 `package.json` 并存两份 `im-qqbot`）。
3. 安装 `dsh-dungeon-master`，按[让新版插件生效](#让新版插件生效)验证后，核对是否沿用原有绑定凭据、权限名单与笔记。

---

## 四、升级 / 安装后验收清单

**主人私聊：近 30 个自然日的笔记观测（无新增模型调用）**

- `/bot-notes types`：看正常结束且进入召回流程的回合中有多少有／无自动注入，再按小节统计注入和搜索返回次数。类型按目录标记、日记文件、仅检索标记和标题粗分；不是内容质量分。无注入不等于漏召回。
- `/bot-notes search 10`：看主动搜索总次数、空查次数、各用途和返回最多的 10 个可见小节。管理工具 `qqbot_notes_manage(action="stats", view="search" | "types")` 也可查询。新视图按主人隔离，不面向普通管理员。原 low/top/muted 全局历史榜、评分和静音规则不变。
- 搜索时用 `purpose` 标明原因：按目录查阅 catalog、自主查任务 task、用户明确要求 user、维护查重 maintenance；未填或无法判定记 unknown。用途由调用方标注。成功搜索按次计，同次返回同一小节只计一次，返回不表示采用；查询报表不产生搜索记录。只记录新版启用后的主人非跑团私聊，旧数据不倒推。按本地日期汇总，新分账只存计数、类型及主人和小节的散列，不保存查询、正文和原始标识；明细标题按查看时的可见范围解析。

**笔记格式：线索用于匹配，正文用于提醒，依据保留给主动查证。** 例如：

~~~text
检索线索：受托修改文件后，用户认可了措辞
召回正文：回看最初委托，检查文件是否已改好并交付；仅讨论措辞时不写文件。
依据：原始案例编号和复盘记录。
~~~

第一行可省略，省略时用召回正文匹配。标题、适用条件、显式触发词、操作标签仍然有效。自动检索和两种查询共用的向量不使用结构化依据，主动搜索仍能通过全文词面匹配查证。旧式表格评测有唯一独立的“结论：”行时，匹配结论行，提示保留从结论起的限制条件；未标记的普通文本沿用原检索方式。

**观察日记的提醒粒度。** 共享根目录的《人类观察日记》保留编号原文，仅供手查。编号小节按“预测、实际、差在哪”各一行书写；前两项只辅助本地词面匹配，不进入向量或提示。自动索引只为字段齐全且教训通过安全检查的记录临时生成“误判提醒”，匹配时使用小节主题而非日记名和编号，提示只展示标题及“差在哪”。作用域、静音、过期与字数预算仍有效，放不下不截断。不会把原案写成正式方法，不改变普通仅检索笔记和会话私有同名文件。只有图片而无文字线索时，不保证能命中图中主题。

**主人私聊：项目经验和日终待审**

日常排障不必先发 `/learn`。助手先按问题检索同项目笔记和已有错题本。有现成结论就引用原文，不另存一份。修改 Skill、工程规范或全局习惯仍须单独审批。

- **记录试错**：在已配置主人、启用笔记和经验箱的普通私聊中，助手可用 `qqbot_notes(action="experience")` 提交项目名（`project`）、问题（`title`）、适用条件（`when`）、做法及例外（`content`）和依据（`basis`）。每轮最多一条，默认仅供检索。回合取消、后续编辑或验证失败时，暂存内容不写入。
- **复用结论**：同项目的定向 Vitest 测试先失败、修改后同一命令全过，或本轮已交叉核对说明和实现（`refs` 用文件名和行号，如 `guide.md:20`、`loader.ts:35`），才可选择 `inject="auto"` 记录结论或 `inject="index"` 列为方法。工具检查项目和证据出处，助手判断证据是否支持结论。重名引用无法定位、证据不足或与同题现行结论冲突时，转为待审，不覆盖旧条目。完全没有证据则拒绝记录。
- **查找经验**：回合正常结束后，记录仅对当前主人的私聊和指定项目可用。工作目录未指向具体项目时，使用 `qqbot_notes(action="search", project="项目短名", query="问题关键词")`。单次试错不参加自动召回。
- **本地归纳**：北京时间 23:50 从脱敏材料中整理最多 5 条候选，错过截止点在插件下次启动时补处理。用相同的项目、主题、类别和建议去处归并多轮材料，记录回合数和对照依据。未入选的具名项目线索最多保留 7 个日终窗口；单次试错的原始笔记不受此限。助手可在 `qqbot_learn_inbox(action="suggest")` 中附 `project` 和 `topic`。默认不扫描聊天记录、不另调模型、不发通知。
- **私聊归档与周审**：无需迁移旧草稿。启用笔记后，在同名抽屉分别选择日终模型（`notes.dailySummaryModel`）和周审模型（`notes.weeklyReviewModel`），均支持渠道、模型及推理档位。再开启 `notes.dailySummary`（默认关闭）。指定日终模型时不依赖笔记打分；留空时仅继承已启用、已指定渠道和模型的打分配置。周审留空跟随主人私聊主模型。指定模型失败不改投其他渠道；若仅允许本地处理，两项均须指定本地路由。
- **历史检索**：`qqbot_history_search` 的 `query` 仍按空白分词且全部命中；可另传 `regex`，例如 `{"regex":"(PhD|博士).*申请","sender":"bot"}`。按每条完整正文做 JavaScript `iu` 正则匹配，不加两侧斜杠。正则与关键词、日期、发言人取交集。上限 256 字符，筛选后文本超过 16 Mi 个 UTF-16 码元或匹配超过 1 秒时收窄范围再查。私聊只查当前对端，`chat="*"` 仅查群。
- **数据范围**：从启用时起，每天北京时间 23:50 筛选上个截止点至本次截止点前的主人私聊，不扫描群聊或其他用户。只发送选中的短文本和可用的上条机器人回复，不含发件人字段、消息 ID 和媒体。跳过转发、附件占位、链接及可识别的敏感文本；过滤不保证完全匿名，请先确认两个模型渠道均可处理这些内容。关闭开关后恢复原本的本地偏好筛选。
- **候选与复核**：每天最多 5 条，本地候选优先。周日由主人私聊的主模型复核近七天的候选和对应片段，按主题提出增补、修订、归档或待核建议，不调用工具、不自动改笔记。`archive-daily` 保留归档消息定位，`weekly` 通过 `draftIds` 关联原候选；涉及技能、工程规范或测试结论，审阅时仍需查原始证据。
- **排障**：主人主动 `/learn` 时可查看最近处理日期、模型候选数、周审建议数及失败阶段。模型任务失败约 30 分钟后重试，重载补最近 7 个日终窗口；已完成的日终不因周审失败重做。`NO_TURN` 为未观察到活动回合，`NO_USER` 为未收到用户事件，`NO_DIRECT_TEXT` 为无可信直发正文，`UNBOUND` 为入站关联缺失，`QQ_REF`、`SESSION_REF`、`AGENT_REF` 分别指 QQ 消息、会话、宿主消息标识无效。
- **人工复核**：主人在 QQ 私聊或本地会话直接发起 `/learn` 才能查阅草稿。默认每页 8 条，按 `nextOffset` 续读。重复出现不是核验，候选不会自动转正。日记中的误判保留原文，仅经批准的方法另列为目录小节。

在结束迁移或安装任务前，Agent 应逐项核对以下条件均成立：

- [ ] `~/.dsh/profiles/<profile>/cordis.patch.yml` 可正常解析为 YAML 数组，且 `id: im-qqbot` 的既有凭据、`ownerOpenid` 与白名单完整保留；
- [ ] `package.json`（profile 侧）不存在 `@tencent-connect/dsh-qqbot` 与 `dsh-dungeon-master` 并存冲突；
- [ ] 从 `0.12.x` 升级至 `0.13.x` 时，已刷新浏览器确认新版模型选择器可拉取 `/qqbot/im-qqbot/models`（旧 `modelFailover.*ApiKeyEnv` 无需清理；`0.13.1+` 如需关闭自动闲置回收可将 `sessionIdleTimeout` 设为 `0`）。
- [ ] 从 `0.11.x` 升级至 `0.12.0+` 时，已确认新版后端生效，并运行 `/bot-doctor` 核查全局定时任务健康度，并对滞留旧人设任务按需执行 `/bot-doctor fix-schedules`。
- [ ] 从 `0.10.x` 升级至 `0.11.0+` 时，已核对旧 `speak.{elevenlabs,deepseek,gsvUrl,gsvSpeed}` / `sing:` 迁移（必要时改用 `speak.mode="webhook"` 或 `ctx.qqbot` 伴生插件）与 `dnd.combatAgent.persona`。
- [ ] 从 `0.9.x` 升级时，已确认 `video.enabled`（原 `bili` 合并）并清理或确认旧 `bili:` 键。
- [ ] 从 `< 0.9.0` 升级至 `0.13.x` 时，已向用户确认扩展工具开关（`fanart` / `reverseImage` / `sing`）、`combatAgent` / `modelFailover` / `asr` 自定义渠道以及 `speak.*.roleVoices` 人设键名（`< 0.8.0` 直升还需核对 `groupTriggerMode`、`ownerOpenid` 与无双进程冲突）。
- [ ] 原跑团存档目录（`<dnd.root>/campaigns/` 或 `<cwd>/dnd/campaigns/`）完好；
- [ ] 已按[让新版插件生效](#让新版插件生效)验证当前后端，且 `/bot-version`、`/bot-doctor`、`/bot-ping` 与（开团后）`/dnd status` 均返回正常。

---

## 五、常见升级排障速查

**0.13.1+ 增量说明（会话归档 `/unarchive` 与句柄冲突防护、`sessionIdleTimeout=0`、双端提问竞态、`/steer` 与 `/learn` 鉴权收紧）：** 向后兼容 `0.13.0` 及更早团档与配置，无需数据迁移。
- **会话生命周期可靠性与可关闭闲置回收**：接入宿主 `workspaceRegistry` 归档查询/恢复并新增 `/unarchive`（`/restore`），入站与 `turn/end` `blocked`、`/compact` 均统一给出可操作提示；`SessionManager` 等待同会话句柄释放并对瞬时写句柄占用做阶梯重试，长期占用时返回 `SessionBusyError` 绝不误换 UUID；`sessionIdleTimeout` 支持设为 `0` 关闭自动闲置回收。
- **互动与安全打磨**：`QuestionChannel` 改为 QQ 与桌面/Web 端并行先答先赢并按单题隔离 `AbortController`；新增 `/steer` 命令并过滤群命令不入聊天历史；手动绑定凭据在私聊为 `open`/`unknown` 时弹二次确认；共享笔记新增索引类方法论召回与误召回护栏；`/learn` 仅信任入站标记的 `qqbotLearnText` 原文区间；修复 `tool-presenter` 对 DSH 扁平 `ContentBlock[]`、`message.isError` 与 `read` 行号的展示。

**0.13.0+ 增量说明（设置页统一模型选择器、`ctx.llm` 故障转移探测、`/dnd switch` 2PC 切档、5e 骑乘战斗与生命周期编排）：** 向后兼容 `0.12.x` / `0.11.x` / `0.10.x` / `0.9.x` 团档与笔记，无需数据迁移。
- **统一宿主模型目录与免凭据故障转移探测**：新增只读 `/qqbot/im-qqbot/models` 接口与 Composer 风格 `ModelPicker`（覆盖默认会话、回复欲望、战斗代理、外部视觉与故障转移备用五大槽位，含推理强度下钻、模糊搜索、缺图告警与缺失路由兜底）；`modelFailover` 对非状态页 Provider 改为走宿主 `ctx.llm.stream()` 流式首 token 探测并自动复用宿主凭据（`primaryApiKeyEnv`/`backupApiKeyEnv` 标为 `@deprecated` 并保留兼容）；接入宿主 `model/selection` 反向同步与存活水位线对账，开放可见 `/stop`（`keepInbox: true` 保留排队消息）并优化 `/status` 未知 preset 显示。
- **D&D 多团档 2PC 切换、骑乘战斗与串行生命周期编排**：新增 `/dnd switch [编号|归档id|模组]` 与 `campaign-tx.ts` 磁盘两阶段提交事务引擎（独立维护每套团档的主档、`history/` 与 `checkpoints/` 并支持崩溃自愈）；新增 `dnd_position action="mount"|"dismount"` 骑乘战斗与战棋联携；统一串行编排 `startDndSession` / `switchDndSession` / `endDndSession` / `commitToolDndEnd`，对进行中的团重复 `/dnd start` 改为安全短路保护，并为回合按钮增加 `epoch` 代际防残留；同步精简内置人设文案并扩充 `qqbot-image-studio` 生图规范。

**0.12.0+ 增量说明（D&D 5R 共存、战斗请示主 DM、模组改编层与战略时钟/势力表、定时任务迁移全链路修复与 `/bot-doctor` 自检）：** 向后兼容 `0.11.x` / `0.10.x` / `0.9.x` 团档与笔记，无需数据迁移。建议运行 `/bot-doctor` 检查历史定时任务挂载。
- **定时任务迁移全链路修复与宿主唤醒接管**：统一兼容 `ctx.schedule.catalog()` 与磁盘 v2（`target.sessionId`、缺省 `status` 默认 `active`、`rrule`）/ v1 行，`getOrCreate()` 建会话后再原地改绑，待迁移队列持久化防重启丢失，移除 `persona-handoff` 重复下发；接入宿主 `schedule/resolve-agent` 仅接管本 bot 当前活跃绑定 QQ 会话（彻底修复重启/空闲驱逐后空转丢消息），`/new` 同步刷新 `persona-state.json`；新增 `/bot-doctor` 全局定时自检与 `/bot-doctor fix-schedules [dry]` 安全改绑子命令。
- **D&D 5R（2024）规则版本共存与战斗代理请示主 DM**：新增 `dnd.defaultRuleset`（`'5e'` | `'5r'`，默认 `'5e'`，向后兼容旧存档缺省 `'5e'`）、`/dnd start|new [5e|5r]`、`/dnd ruleset [5e|5r]` 与 `dnd_rule(action="ruleset")`（战斗中禁止切换），5R 团支持 2024 核心规则、8 词条武器精通、`dnd_srd` SRD 5.2 优先查询与 2014 自动回退；新增战斗子代理专属静默只读请示主 DM 工具 `dnd_consult_dm`（主 DM 临时只读 `'consult'` 视图 + 出站静默捕获防泄漏闸门，每回合限 1 次，`/dnd combat` 单列 `consult:` 用量）。
- **D&D 模组改编层、战略时钟/势力表与按需精拆联动**：
  - 独立改编战役目录（`dnd/adventures/<campaignId>/adaptation.json` + `adaptation/*.md`）支持只读挂载一本或多本底座（绝不修改原书目录），提供 `entities` 跨本实体去重与冲突硬拦截（`npm run validate:adventures -- --strict`）、`baseId:img/...` 跨本玩家图安全路径解析，以及 `dnd_lookup(kind="source")` 改编层优先回落与「【改编覆写优先】」置顶防串味；
  - 新增 DM 私有势力表工具 `dnd_faction`（`list|show|update|adjust|note`，支持好感数值与 8 档离散态势；停团期可用，战斗咨询 `'consult'` 视图仅放行只读 `list|show`），升级 `dnd_clock` 支持 `Adventure.clocks` 建团入档/旧团懒同步、`mode: 'progress'` 正向进度、`milestones` 里程碑与正/负 `steps`，并扩展 `Condition` 的 `{ clock }` / `{ faction }` 条件（均严禁泄露至玩家状态）；
  - 新增 `Site.status: "outline"` 大纲占位（省略 `rooms` 自动合成稳定入口房，`dnd_move` 进入仅输出软提醒不拦截），打通 `dnd_prepare(action="show|save")` 与 `<adventure.dir>/prep-queue.json` 联动（`unpack_targets` / `adaptation_notes`），并同步升级 `skills/dnd-module-authoring/{SKILL,guide}.md`（Phase 0 规划、Phase B1 总纲全拆、Phase B2 按需精拆快车道）；所有新字段完全可选且向后兼容旧团档与单本原样模组。

**0.11.0+ 增量说明（`ctx.qqbot` 伴生接口与可插拔 TTS、战斗人设与反应/托管加固、战术瞬移与先攻脱战）：** 向后兼容 `0.10.x` / `0.9.x` 团档与笔记，无需数据迁移。
- **插件扩展与 TTS 收口**：新增对外 Cordis 服务 `ctx.qqbot`（`QQBotService`），`qqbot_speak` 统一为外部 Provider / `openai` / `webhook`（`tts/v1`）/ `edge-tts` 三层链路，`qqbot_send_file` 支持 `as_voice`；移除私有厂商 TTS 字段与 `qqbot_sing`（旧键安全兼容并自动清理）。
- **D&D 战斗可靠性与体验升级**：新增 `dnd.combatAgent.persona`、`/effort`、`/dnd delegate`、反应窗口口语授权与全链路 `dm_override`、多反应共存保护、空地/多房间战棋出图、`dnd_position move(teleport=true)` 瞬移、`dnd_initiative leave` 脱战；修复重访触发器 `requires` 校验与本房已生效状态回显、分队交战房锁定、战斗交接前情与账本联合查进度、超长单节原书关键词切窗、按钮滞后旧快照竞态与非参战离场探索拦截。

**0.10.0+ 增量说明（视频理解接口统一、D&D 体型/六边形/世界时钟与 DM 上下文瘦身）：** 向后兼容 `0.9.x` 团档与笔记，无需数据迁移。
- **D&D 战斗与地下城增强**：新增生物体型/多格占格/边缘测距与动态变形（`size`/`footprint`/`reach`、`override_size`/`size_delta`、`squeeze` 窄道挤压）、按房间可选的 DMG 六边形宫格战棋（`grid="hex"`）与 `npm run validate:adventures` 模组校验命令；新增内置跑团工具 `dnd_clock`（开团与停团期均可见，自动联动 `dnd_rest` 结算世界/派系时钟），为 `dnd_initiative` 增加 `reinforce` / `alert` / `pause` / `resume` / `ready` 动作，为 `dnd_rule` 增加 `defense_mod.while_alive` 与 `phase_shift` 钩子；随包新增 `skills/dnd-combat-stats/`（骰运与 DPS/DPR 统计 skill）。所有新字段均为可选，完全向后兼容旧团档。
- **DM 上下文瘦身与战斗反应/资源生命周期加固**：团况资源摘要精简为已消耗视图并移除零上限槽位、战斗卡去除背包与完整资源表、多章节模组 `flags` 按当前章节分流（完整历史移入 epoch 缓存 `dnd-background`）、同房长 `dmNotes` 常规刷新去重、拆分独立战斗代理精简 `COMBAT_AGENT_RULES`；修复诗人激励去重自检与优先消费、护盾术/吸收元素反应窗口消抖与 `魔法飞弹` 已生效护盾免疫及回合到期清理。
- **视频理解统一与旧键清理**：`qqbot_describe_video` 统一为唯一视频读取与理解工具，直接支持本地路径与 B 站链接 / `b23.tv` 短链 / BV 号（短片整片缓存，长片/大体积片自动按需 HTTP Range 拉取目标时间窗与对应区间带时间戳字幕；支持可选 `include_subtitle` 开关、`include_comments`/`comments_limit` 读取置顶与热评，以及 `skip_video=true` 零下载纯文本模式按时间窗读取元信息/字幕/评论），同时合并原 `qqbot_video_frames`（传入 `timestamps` 与可选 `crop` 即可截取原片高清帧），并具备单段画面/ASR 并行与 90s 软时间预算早停 + `analyzedEnd` 续看游标；移除冗余的 `qqbot_bili`、`qqbot_video_fetch`、`qqbot_video_frames` 与 `config.bili` 开关（统一由 `config.video.enabled` 控制），保留主人/管理员私聊专属的 `qqbot_bili_auth` 扫码登录。旧 `cordis.patch.yml` 中的 `bili:` 字段可安全加载，保存一次设置会自动清理（`/bot-doctor` 也会提示）。

**0.9.2+ 增量说明（`/learn` 与结构化笔记、`desire` 全灰区看图、空闲压缩规则升级）：** 无需迁移旧配置或旧笔记。
- 包内已随 npm 提供 `skills/learn/SKILL.md`；如宿主尚未自动发现该 skill，可复制到目标工作区的 `.agents/skills/learn`（若已有自定义版本，先比对再合并）。主人可在 QQ 私聊或本地 DSH Web/Desktop 会话显式发送 `/learn` 审阅该 bot 的 QQ 经验草稿，确认后才写入或通过 `revise` 原地修订正式笔记（新节用「召回正文：」开头，另起一段「依据：」记录来源）。
- `groupTriggerMode: "desire"` 默认直接启用灰区模型打分（无需单独勾选子开关），对话窗口内模型声明支持 `image` 时自动附带最新 2 张图参与打分；开团且 `dnd.interjections: true` 时改用极克制的「旁观 DM」专用提示词。
- `idleCompactProviders` 默认值调整为 `google, */*gemini*`（支持 `provider/model` 与 `model:*` 通配）；若用户旧 `cordis.patch.yml` 中曾手动保存过 `idleCompactProviders: "google"` 且通过聚合 provider（如 `opencode`）使用 Gemini，可提示其改为 `google, */*gemini*` 或清空恢复默认。

**0.9.1 发布时的行为（主人私聊经验草稿 & 设置页检查更新）：** 无需迁移笔记或增加配置。经验草稿仅在配置了主人 openid 且能定位 profile 时启用，保存在该 profile 的 `qqbot-learn-inbox` 目录，不在笔记索引中；需要可调用 `qqbot_learn_inbox` 的宿主及配套 `/learn` skill，插件加载后在主人 QQ 私聊发送 `/learn` 审阅（非主人、群聊、本地 Web 会话或未经直接请求均不能读取；技术证据首版仅识别同轮、同目录、同命令的定向 Vitest 失败→文件改动→复验全过，偏好草稿只保留原消息指针，未批准前不写正式笔记）。设置页顶部同步提供只读「检查更新」与「复制升级 Prompt」入口。

遇到以下异常时，Agent 可直接按现象定位并修复：

1. **设置页人设区提示 `404` / 找不到新版人设接口**：核对当前 profile、插件路径及启用状态。按[让新版插件生效](#让新版插件生效)检查加载结果，再刷新页面复测接口。若仍返回 `404`，检查后端日志和路由是否注册，不要仅凭 `404` 判断必须重启。
2. **`/bot-doctor` 或启动日志提示残留 `browser`、`bili`、`sing`、旧 `speak` 私有厂商字段或内嵌 `groupPrompt` / `directPrompt`**：让用户在 DSH Web「插件 → QQ 机器人」中点击一次「保存设置」（保存动作会自动清理已下线/迁出的 `browser`、`bili`、`sing` 及旧 `speak.{elevenlabs,deepseek,gsvUrl,gsvSpeed}` 字段；清除内嵌提示词可在「会话、权限与人设进阶」人设管理器下方点击）；或按本文档红线备份后用 YAML 解析器迁移/移除对应字段。
3. **升级后搜图 / B 站 / 以图搜图 / 点歌不可用**：`0.9.0` 起 `fanart`、`reverseImage` 改为默认 `enabled: false`（`0.10.0` 起 B 站视频读取已并入 `qqbot_describe_video`，由 `video.enabled` 控制；`0.10.0` 之后点歌工具 `qqbot_sing` 已迁出公共包，需改由独立伴生插件通过 `ctx.qqbot` 提供）。
4. **`asr`（chat 模式）/ `modelFailover` / `dnd.combatAgent` 报错或未生效**：`0.9.0` 已清空第三方厂商默认预设；按 `/bot-doctor` 输出的提示询问用户自有网关 / 模型配置并补填，或将对应开关设为 `false` 继承 DSH 主模型路由。
5. **定时任务触发但 QQ 没收到消息，或切人设后仍用旧人格发图**：先确认当前运行的是 `0.12.0+`（日志应可见 `宿主 schedule/resolve-agent 唤醒接管已启用`），再在 QQ 运行 `/bot-doctor` 与 `/bot-doctor fix-schedules` 改绑滞留旧人设任务；如报未绑定孤儿或损坏会话任务，按报告中的 `taskId` 与用户确认后通过 `schedule_edit` 或停机备份 `~/.dsh/storages/schedule.json` 清理（切勿在 DSH 运行期间直接改盘，以免被宿主内存缓存覆写）。

---

## 六、语音与扩展接口规范（Webhook `tts/v1` 与 Cordis `ctx.qqbot`）

`qqbot_speak` 按固定三层优先级链调度语音合成：

1. **外部 Cordis 插件 Provider**（通过 `ctx.qqbot.registerTtsProvider()` 注册，默认 `priority = 100`，数值越大越优先）；
2. **内置通用协议驱动**：`speak.mode = "openai"`（OpenAI 兼容 `POST /audio/speech`）或 `speak.mode = "webhook"`（通用 HTTP `tts/v1`）；
3. **免费兜底驱动**：`edge-tts`（`speak.mode = "edge"` 或 `fallbackToEdge !== false` 时生效）。

> [!WARNING]
> **OpenAI 官方语音模型将于 2027 年 1 月 6 日停用。** 如果 `speak.mode: openai` 指向 OpenAI 官方 API，且使用 `tts-1`（`speak.model` 留空时的默认值）、`tts-1-hd` 或 `gpt-4o-mini-tts` 系列，请在停用前更换语音后端。`gpt-realtime-2.1-mini` 走 Realtime API，不能只替换 `speak.model` 来继续调用 `/audio/speech`。
>
> 可以显式切换到 `speak.mode: edge`，或改用可用的 Webhook / 伴生插件。若保留原配置，合成失败时，启用 `speak.fallbackToEdge` 会尝试用 Edge TTS 兜底；关闭回退且没有其他后端产出音频时，语音工具会报错。
>
> 此变更不影响跑团主模型。第三方 OpenAI 兼容服务的模型可用性以该服务为准。详见 [OpenAI Speech API 停用说明](https://developers.openai.com/api/reference/resources/audio/subresources/speech/methods/create)。

### 1. 通用 HTTP Webhook 协议（`speak.mode = "webhook"`）

适用于 Python / Go / Rust 等任意语言的自建 TTS 网关或本地推理服务：

- **请求**：`POST <speak.endpoint>`
  - 请求头：`Content-Type: application/json`、`X-QQBot-Protocol: tts/v1`，配置了密钥时附带 `Authorization: Bearer <token>`
  - 请求体 JSON：
    ```json
    {
      "text": "洗掉代码块与链接后的朗读文本",
      "personaId": "default",
      "voice": "解析后的音色 ID（可选）",
      "role": "非 QQ 会话显式角色（可选）",
      "lang": "zh | ja | en（可选）",
      "style": "单行语气描述，最长 200 字（可选）",
      "rate": "+8%",
      "speed": 1.0,
      "context": { "scope": "group", "peerId": "群或用户 openid" }
    }
    ```
- **响应**：
  - `200 OK`：**必须直接返回音频二进制流**（`audio/mpeg`、`audio/wav` 或 `audio/ogg`，非 MP3 会经 `ffmpeg` 自动转码；可选响应头 `X-TTS-Provider` 用于日志与回显标注）。出于安全边界，**明确拒绝 `application/json` 路径响应**。
  - `204 No Content` / `404 Not Found` / `501 Not Implemented`：表示本次跳过，自动进入回退链（`edge-tts`）。
  - 其他非 `2xx`：记录告警并按 `fallbackToEdge` 决定回退或报错。

### 2. Cordis 伴生插件服务接口（`ctx.qqbot` / `QQBotService`）

同 profile 下的本地/私有 Cordis 插件可声明 `export const inject = ['qqbot']`，直接使用 `ctx.qqbot`（只读会话与受控投递，不暴露内部 `SessionManager` 或机器人凭据）：

- `ctx.qqbot.registerTtsProvider(provider)`：注册 `QQBotTtsProvider`（`{ id, priority?, synthesize(req) }`，返回 `{ audio, format, label? }`、`{ localPath, format?, label? }` 或 `undefined` 跳过），返回幂等注销函数（建议包在 `ctx.effect(...)` 中随 HMR 自动清理）。
- `ctx.qqbot.listTtsProviders()`：查看当前已挂载的外部 TTS Provider（`/bot-doctor` 自动展示）。
- `ctx.qqbot.resolveSession(agent)`：将工具执行入参 `exec.agent` 解析为只读 `QQBotSessionInfo`（`sessionKey` / `scope` / `peerId` / `personaId` / `personaVoiceId` / `isOwner` / `isAdmin`）。
- `ctx.qqbot.sendVoice / sendImage / sendVideo / sendFile / sendText(target, ...)`：支持传 `agent`、显式异步目标 `{ scope, peerId }`（适合后台长任务完成后投递，不受原 `msgId` 过期影响）或 `"group:openid"` / `"c2c:openid"`。
- `ctx.qqbot.paths`：提供 `{ mediaDir, tmpDir, cwd }` 供伴生插件做路径边界校验或下载落盘。

```ts
import type { Context } from '@deepseek-ai/cordis';
import type {} from 'dsh-dungeon-master';

export const name = 'my-qqbot-voice';
export const inject = ['qqbot'];

export function apply(ctx: Context) {
  ctx.effect(() => ctx.qqbot.registerTtsProvider({
    id: 'my-voice',
    priority: 100,
    async synthesize(req) {
      // 返回 undefined 自动回退到下一个 Provider / webhook / edge-tts
      if (req.personaId !== 'default') return undefined;
      const audio = await mySynthesize(req.text, req.signal);
      return { audio, format: 'mp3', label: 'my-voice:default' };
    },
  }));
}
```
