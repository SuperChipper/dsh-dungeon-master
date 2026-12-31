# DSH Dungeon Master

[English](./README_EN.md) · [常用命令](#常用命令) · [安装与迁移指南](./docs/AGENT_GUIDE.md) · [更新日志](./CHANGELOG.md)

DSH Dungeon Master 是一个在 QQ 群里主持 D&D 5e 的 DeepSeek Harness（DSH）插件。玩家说「我潜行到门口听动静」，插件负责掷骰、更新角色卡，AI 地下城主（DM）讲述结果。

## 快速开始

先装好 [DSH](https://github.com/deepseek-ai/deepseek-harness) 并配置一个可用模型。插件 `0.15.0` 需要 Node.js `>=20.3.0` 和 DSH `>=0.1.0-rc.6 <1.0.0`。

首次安装到 `web` 配置（profile）时，在终端运行下方命令。已装过本插件或 `@tencent-connect/dsh-qqbot`，请先看[升级与迁移](#升级与迁移)。

```bash
dsh plugin --profile web add dsh-dungeon-master
```

1. **绑定机器人**　运行 `dsh web`，打开「插件 → QQ 机器人」，用手机 QQ 扫码。也可以在设置页填写 AppID 和 AppSecret。
2. **设置主人**　用源码版首次扫码时，核对账号后点「确认设为主人」。插件会把这个账号加入私聊白名单。使用 `0.15.0`、手填凭据或没识别到账号时，发送 `/bot-me`，把个人 `openid` 填入「主人 openid」并核对[私聊权限](#权限与隐私)。
3. **在群里开团**　邀请机器人入群。在 QQ 里选中 @机器人，接着输入 `/dnd start`，一起发出去。首次开团会看到「沉钟修道院」的模组简介，有团档时会接着上次的进度跑。

收到开团消息后，新玩家可以 @机器人 说「我叫阿岚，职业是游荡者」来建卡。已有角色的玩家全部点「签到」后会自动开场。想提前开场就点「开始」，没有按钮就 @机器人 说「开始吧」。

开场后，直接 @机器人 描述行动即可。

<details>
<summary>从源码构建并挂载到 web</summary>

在插件源码目录运行以下命令，将 `/path/to/dsh-dungeon-master` 换成该目录的绝对路径。最后一行启动 `web` profile。要在浏览器中绑定，可将最后一行换成 `dsh web`。

```bash
pnpm install && pnpm build
npx @deepseek-ai/dsh plugin --profile web add /path/to/dsh-dungeon-master
npx @deepseek-ai/dsh --profile web
```

更换 DSH 版本后，可运行 `node scripts/check-persona-handoff-host.mjs <宿主包目录>` 检查人设交接兼容性。

</details>

<details>
<summary>让 AI Agent 安装或升级（复制提示词）</summary>

```text
请按 docs/AGENT_GUIDE.md 帮我安装或升级 dsh-dungeon-master（im-qqbot）。
先确认目标 profile 和版本，备份配置，保留凭据、主人和白名单。不要在聊天或日志里显示密钥。
检查插件是否加载。需要重启、扫码或确认主人时叫我。最后用 /bot-ping 和 /bot-doctor 验收。
```

没有源码时，可把[安装与迁移指南](https://github.com/SuperChipper/dsh-dungeon-master/blob/main/docs/AGENT_GUIDE.md)一起发给 Agent。

</details>

## 升级与迁移

升级已有机器人无需重新扫码。重绑时，已有主人和白名单保持不变。

升级前先备份当前 profile 的配置和数据。具体命令和更早版本的检查表见[迁移指南](./docs/AGENT_GUIDE.md)。

- **从上游迁入**　本项目基于 [`@tencent-connect/dsh-qqbot`](https://github.com/tencent-connect/dsh-qqbot#readme)。两者共用插件 ID `im-qqbot`，不能在同一 profile 同时启用。先卸载上游包，再安装本插件，已有凭据和权限名单可以沿用。
- **从 0.14.1 升到 0.15.0**　核对[语音、归档和回复期间的新消息](./docs/AGENT_GUIDE.md#voice-and-turns)。不希望模型收到 QQ 语音原声时，请设置 `asr.native: false`。
- **从 0.15.0 升到未发布源码版**　首次保存设置会清除 `replyDesire.names`。请先把要保留的别名补到[默认群人设](./docs/AGENT_GUIDE.md#persona-migration) `default.group.md` 的 `names` 里。生图和发送已拆成两个步骤，旧脚本请按[媒体工具迁移表](./docs/AGENT_GUIDE.md#image-delivery)更新参数和返回值。
- **跑团子插件（未发布源码版）**　继续使用原来的 `dnd.enabled`、模组和团档。只需安装主包，无需另加 profile 条目。更新源码时先清理旧构建产物。[升级核对](./docs/AGENT_GUIDE.md#dnd-plugin)
- **图像子插件（未发布源码版）**　搜图、反搜和生图仍由原来的三个开关控制。无需另装插件或修改 profile。[升级核对](./docs/AGENT_GUIDE.md#image-plugin)
- **分人设选模（未发布源码版）**　`/model` 和 `/effort` 按聊天和人设记忆。Web 中主动给非活跃人设换模也会更新其绑定，浏览历史不会。升级前的聊天偏好归给当时活跃的人设。[迁移与重置](./docs/AGENT_GUIDE.md#persona-model)
- **跨人格咨询（0.15.0 → 未发布源码版）**　沿用 `personaConsult`，默认关闭。主人在私聊中可以先问「现在能咨询谁？」。模型通过 `qqbot_persona_query` 只读查询，不唤醒对方。明确要求咨询时，可向已用人设提一个问题，无需切换会话。问题和回答会保留在对方历史中。[启用条件与验收](./docs/AGENT_GUIDE.md#persona-consult)

升级或重新构建后，在[插件管理器中重载并验证](./docs/AGENT_GUIDE.md#让新版插件生效)。仅刷新网页不会更新后端。宿主提示 `restart-required` 或不支持热替换时才需重启 `dsh`。

<details>
<summary>已验证的 DSH 版本与跨版本注意事项</summary>

已验证 `0.1.0-rc.8`、`0.2.0-rc.2`、`0.2.1-rc.5`、`0.2.2-rc.5` 和 `0.4.0-rc.1`。在 `0.4.0-rc.1` 上验证了 Web 插件加载、QQ 登录与心跳、会话恢复和模型目录。

升级 DSH 时，请用环境变量 `DSH_HOME` 为新版本指定独立目录，保留旧目录作为备份。只换 profile 名称仍会共用会话和工作区，旧版可能读不了新版写入的数据。

</details>

## 跑团

### 常用命令

默认情况下，群里的命令要和 @机器人 一起发。下表省略了 @，方括号表示可选参数。

| 命令 | 用途 |
|---|---|
| `/dnd dungeons` | 列出可用模组和 ID。 |
| `/dnd start [模组ID] [5e\|5r]` | 开团或续跑。新团用 `/dnd start 5r` 选 2024 版。旧团档沿用原规则。 |
| `/dnd status` | 查看团况。 |
| `/dnd checkin` | 在支持按钮的群里补发本场签到表。 |
| `/dnd delegate [目标]` | 填队友的角色名或 `dm`，把自己的角色交给对方。用 `none` 收回。 |
| `/dnd end [摘要]` | 停团并保存进度。 |
| `/dnd switch [编号]` | 不带编号列出归档。按编号切档后，用 `/dnd start` 续跑。 |
| `/dnd new [模组ID] [blank] [5e\|5r]` | 归档旧团，带角色卡开新团。加 `blank` 从空卡开始。 |
| `/dnd checkpoint [名称\|list]` | 保存命名检查点或列出已有检查点。 |
| `/dnd undo [list\|N\|cp-编号\|名称]` | 不带参数查看记录。用 `/dnd undo 1` 撤销一步，或指定步数、检查点编号或名称。 |
| `/dnd ruleset [5e\|5r]` | 查看规则版本。战斗外可切换 2014 版（`5e`）或 2024 版（`5r`）。 |
| `/dnd combat` | 查看最近一场战斗代理使用的模型和 token 用量。 |

### 地图、讲义和规则查询

房间图和讲义要等 DM 公开后才能查看。房间图和解谜图的命令末尾可加 `grid`。这两种图的网格只用于指认位置，不表示战斗距离。

| 命令 | 用途 |
|---|---|
| `/dnd map [battle\|explore]` | 查看战场或已探索区域。安装 `sharp` 可生成 PNG 地图，否则显示字符图。 |
| `/dnd scene [party]` | 查看自己或主队所在房间的公开面板。 |
| `/dnd map room [房间编号] [grid]` | 查看已共享房间的高清图。 |
| `/dnd map puzzle [grid]` | 查看已出示的解谜图。 |
| `/dnd handouts` | 列出本团已成功出示的玩家讲义。 |
| `/dnd handout <序号或标题>` | 重发指定讲义。 |
| `/dnd search <词条>`、`/dnd spells [职业]` | 查询规则词条或职业法术表的 wiki 链接。 |

### 裁定与存档

每张玩家角色卡绑定一名 QQ 玩家。借机攻击等反应要等玩家点按钮或明确表态后才结算。战斗按先攻顺序推进，插件在方格或六边形地图上计算距离，处理骑乘、飞行和持续区域。玩家能看到敌人的伤势，例行团况不列出怪物的 AC、HP 或检定难度。

每个群的团档都保存在本地。插件保留最近 40 步改动，还可以另存命名检查点。停团时，插件会保存未结束的战斗，DM 可以私下准备下一场。切换团档不会覆盖其他团档的进度和检查点。

跑团也可以用 DSH 的 PTC 预设（Programmatic Tool Calling，Code 模式）。开启后，DM 可以在一次调用里连续查卡、掷骰和扣除资源。

### 独立战斗代理

默认由主 DM 主持整场。要让另一个模型负责战斗，在跑团设置中启用「独立战斗代理」，选择 DSH 已配置的渠道和模型。手动编辑配置时，把下面的示例合并到 `im-qqbot` 的 `config` 下。

```yaml
dnd:
  combatAgent:
    enabled: true
    provider: <your-provider-id>
    model: <your-model-id>
    reasoningEffort: high
    contextChars: 8000
```

主 DM 宣布开战后，战斗代理接手回合，战斗结束后再交还主 DM。代理可以私下请示主 DM，无需群终端权限。用 `/dnd combat` 查看用量。

<details>
<summary>DM 在跑团时会调用哪些工具？</summary>

这些工具由 DM 调用。玩家只需描述行动。开团前不加载这些工具，停团后只保留查档、备团和回退功能。

| 工具 | 用途 |
|---|---|
| `dnd_roll`、`dnd_check`、`dnd_apply` | 掷骰，判定攻击与豁免，结算伤害、治疗和反应。 |
| `dnd_character`、`dnd_resource`、`dnd_rest` | 管理角色卡、消耗资源与休息。 |
| `dnd_initiative`、`dnd_position`、`dnd_consult_dm` | 推进回合、调整站位。只有战斗代理可私下请示 DM。 |
| `dnd_move`、`dnd_map`、`dnd_lookup`、`dnd_story` | 探索房间、展示地图、查模组资料和触发剧情。 |
| `dnd_scene`、`dnd_handout` | 记录行动角色所在房间的地标、机关、标注与分队探索。确认公开后用 `share` 共享。`dnd_handout` 可出示已登记的玩家讲义。 |
| `dnd_hook`、`dnd_chronicle`、`dnd_clock`、`dnd_faction` | 记录角色线索与裁定，跟踪事件进度和势力关系。 |
| `dnd_progress`、`dnd_undo`、`dnd_prepare`、`dnd_end` | 存进度、回退、私下备团和停团。 |
| `dnd_rule`、`dnd_srd` | 添加本团或全局规则，查询 SRD 怪物与法术。 |

</details>

### 模组与配置

内置「沉钟修道院」有 7 个房间，适合 1–3 级角色。

<details>
<summary>添加自编模组和检查战场图</summary>

自编模组可参考[格式指南](./skills/dnd-module-authoring/guide.md)和[模组编写技能](./skills/dnd-module-authoring/SKILL.md)。JSON 模组默认放在 `dnd/adventures/`，相对于插件配置的工作目录（未设置时用 DSH 进程的工作目录）。自定义了「跑团数据目录」时，放在 `<dnd.root>/adventures/`。在源码仓库运行 `npm run validate:adventures -- --strict` 检查模组。请勿提交商业模组。

草稿战场图（`review: draft`）禁用自动阵型和 `near` 落点。请对照原图与正文手绘地形，或为每个单位指定 `x/y` 坐标。自动选点会避开已标明的危险地表。详见[模组战场验收](./docs/battlemap-authoring.md)。

</details>

| 配置项 | 默认值 | 用途 |
|---|---|---|
| `dnd.enabled` | `true` | 启用跑团命令与工具。 |
| `dnd.defaultRuleset` | `5e` | 新团用 2014 版。选 `5r` 使用 2024 版。 |
| `dnd.root` | 空字符串 | 默认将模组和团档放在工作目录的 `dnd/` 下。 |
| `dnd.turnButtons` | `true` | 发送回合按钮，需要 QQ 按钮权限。 |
| `dnd.interjections` | `true` | 允许 DM 按群触发设置插话，不结算行动。关闭后只回复 @。 |
| `dnd.snapshotIntervalTurns` | `4` | 每隔多少轮对话向模型发送一次完整团况。 |
| `dnd.combatAgent.enabled` | `false` | 启用独立战斗代理。 |

在源码仓库中还可以查阅[自定义规则](./skills/dnd-rule-extension/SKILL.md)、[战斗统计](./skills/dnd-combat-stats/SKILL.md)和[团档与回退机制](./docs/dnd-long-lived-state.md)。

## 会话与人设

群聊默认只在被 @ 时接话，也可以在设置页按概率或消息内容调整接话方式。

| 命令 | 用途 |
|---|---|
| `/new` | 重开会话，加载当前工具或预设，先带入近期原话和已有的 DSH 摘要，再在后台补齐较早的要点。 |
| `/new blank` | 从空白会话开始。之后切换人设也不会接回这次重开前的会话。 |
| `/persona` | 主人和管理员可切换本会话的人设。各人设分别保留历史。 |
| `/steer 内容` | 给正在进行的回复补充指令。 |
| `/queue 内容` | 让机器人在本轮结束后再处理这条消息。 |
| `/stop` | 中止本轮回复。 |
| `/compact` | 手动压缩当前会话。 |
| `/unarchive` | 恢复已归档的会话。 |

`/new` 和 `/new blank` 都不会删除聊天归档。团档独立保存，重开聊天不会重开团。私聊默认由 DSH 管理上下文压缩，群聊在轮末压缩时保留近期原文。

### 笔记与聊天记录

- 让机器人记笔记或查笔记时，它会调用 `qqbot_notes`。主人和管理员可以私聊发送 `/bot-notes` 查看笔记使用记录。主人可在私聊用 [/learn](./skills/learn/SKILL.md) 审阅学习草稿。
- 机器人用 `qqbot_history_search` 按关键词或 `regex` 正则表达式检索聊天记录。
- 「私聊归档与周审」中的日终提炼和周审默认关闭。两项可以分别选择模型，启用后会把筛选过的片段发给相应模型。

## 图片、文件和音视频

这些是机器人调用的工具。你可以直接在 QQ 里描述想做的事。

| 任务 | 工具和条件 |
|---|---|
| 收藏或匹配表情 | `qqbot_sticker` 用 `save` 收藏，用 `match` 按哈希匹配。见[表情制作](./skills/qqbot-sticker-maker/SKILL.md)。 |
| 生图并发送 | 配置生图服务后，可以让机器人用 `qqbot_image_gen` 生图，再用 `qqbot_send_file` 发送选中的文件。见[生图指南](./skills/qqbot-image-studio/SKILL.md)。 |
| 搜图 | 同人图搜索 `qqbot_fanart` 和以图搜图 `qqbot_reverse_image` 默认关闭。 |
| 收发文件 | 用 `qqbot_send_file` 发送附件。开启群历史和媒体下载后，`qqbot_fetch_file` 可凭群历史里的 `qqfile:` 引用取回未自动下载的附件。 |
| 语音和视频 | `qqbot_speak` 发语音，`qqbot_transcribe` 转写录音，`qqbot_describe_video` 可读取本地视频和 B 站链接。视频抽帧和部分音频转码需要 `ffmpeg` 和 `ffprobe`。 |

## 权限与隐私

- 即使设为仅 @ 时回复，机器人收到且通过访问控制的普通群消息也会保存在本地。
- 开启富媒体后，支持音频输入的模型默认会收到 QQ 语音原声。即使关闭了在线转写，仍需设置 `asr.native: false` 才能禁止直传。
- 源码版首次确认主人后，私聊切换到白名单模式，原本禁用的私聊仍保持禁用。选「仅绑定机器人」会保留当前权限。
- 主人和管理员都留空时，其他获准聊天的用户也能执行部分配置和审批操作。设置主人时使用个人 `openid`，不要填群 ID。
- 如果只想让指定用户私聊机器人，请在「私聊权限」选择「白名单」，添加自己和其他授权用户的 `openid`。白名单模式下，空名单不放行。
- 默认只有主人私聊和已获终端授权的会话能调用终端。其他 QQ 会话也不能调用子代理，文件访问限于媒体、表情、临时目录和 `toolAccess.readRoots` 指定的位置，排除敏感路径。跑团时还可以只读访问当前模组目录。
- 在群里 @机器人 说「帮这个群申请生图权限」，机器人可用 `qqbot_access` 发起申请。主人需在 10 分钟内点击群里的「同意」。授权不包含终端权限。
- B 站扫码登录 `qqbot_bili_auth` 仅限主人或管理员私聊。
- 未发布源码版的 [`toolAccess.ownerPrivateFiles`](./docs/AGENT_GUIDE.md#owner-private-files) 默认关闭。开启后，主人可以在本人私聊中把额外路径的文件发回自己，或用图片匹配、收藏表情。终端权限不变。**所有人设共享表情库，其他聊天也可能用到私聊收藏的图片。**

凭据放在本地 profile 或环境变量里，不要写进共享笔记。仓库忽略根目录下的 `data/`、`media/`、`stickers/`、`notes/`、`dnd/` 和 `tmp/` 等运行数据。

## 日常维护

用 `/bot-me` 查自己的 `openid`，用 `/bot-ping` 检查连通性。主人和管理员还可以使用以下命令。

| 命令 | 用途 |
|---|---|
| `/bot-doctor` | 诊断配置和定时任务。 |
| `/bot-doctor fix-schedules dry` | 预览定时任务的绑定修复。 |
| `/bot-doctor fix-schedules` | 修复仍绑定旧人设的定时任务。 |
| `/bot-cleanup dry` | 预览将清理的临时文件。 |
| `/bot-cleanup run` | 清理临时文件。 |

定时任务可随会话或人设迁移。可以在 `im-qqbot` 的 `config` 中用 `modelFailover` 配置备用模型。

## 致谢与许可

本插件沿用[上游 QQ 插件](https://github.com/tencent-connect/dsh-qqbot)的 MIT 许可，运行于 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)。怪物与法术资料来自 Wizards of the Coast 的 SRD 5.1 和 5.2（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。规则查询使用[灰机 D&D wiki](https://dnd.huijiwiki.com/wiki/)，B 站功能参考了 [dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll)（MIT）。

[MIT 许可证](./LICENSE)
