# DSH Dungeon Master

[English](./README_EN.md) | 简体中文 | [Agent 安装与迁移指南](./docs/AGENT_GUIDE.md) | [更新日志](./CHANGELOG.md)

这是一个在 QQ 群里主持 D&D 5e 的 DeepSeek Harness（DSH）插件：玩家描述行动，工具掷骰并更新角色卡，AI 地下城主（DM）讲述结果。本项目基于 [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot#readme)；两者共用插件 ID `im-qqbot`，请勿在同一 profile 同时启用。

## 快速开始

当前版本 `0.15.0`，需要 Node `>=20.3.0`、DSH `>=0.1.0-rc.6 <1.0.0`。跨版本升级或从上游 `@tencent-connect/dsh-qqbot` 迁移（含备份配置与保留凭据）见[迁移指南](./docs/AGENT_GUIDE.md)，版本改动见[更新日志](./CHANGELOG.md)。

**从 0.15.0 升级到未发布源码版**　首次保存设置前，把仍需使用的 `replyDesire.names` 移入[默认群人设](./docs/AGENT_GUIDE.md#persona-migration)。生图和发送已拆开，旧脚本请按[媒体工具迁移表](./docs/AGENT_GUIDE.md#image-delivery)更新参数和返回值。

**DSH 兼容性**　已验证 `0.1.0-rc.8`、`0.2.0-rc.2`、`0.2.1-rc.5`、`0.2.2-rc.5` 和 `0.4.0-rc.1`。0.4 验证覆盖 Web 插件加载、QQ 登录与心跳、会话恢复和模型目录。跨宿主版本使用独立的 `DSH_HOME`，保留原目录作为备份。

**从 0.14.1 升级**　请核对[语音、归档与轮中消息设置](./docs/AGENT_GUIDE.md#voice-and-turns)。开启富媒体后，支持音频输入的当前模型默认会收到 QQ 语音原声。只关闭在线转写仍可发送原声，若要禁用直传，请设置 `asr.native: false`。日终提炼和周审默认关闭。可用 `/queue 内容` 或 `/steer 内容` 逐条指定轮中消息的处理方式。

### 方式一：复制提示词交给 AI Agent 安装或升级

```text
请帮我安装或升级本地 DSH 插件 dsh-dungeon-master（ID：im-qqbot）。
1. 先读 docs/AGENT_GUIDE.md 并遵守其中的操作限制。没有仓库时看 https://github.com/SuperChipper/dsh-dungeon-master/blob/main/docs/AGENT_GUIDE.md；npm 包内也有 node_modules/dsh-dungeon-master/docs/AGENT_GUIDE.md。
2. 向我确认目标 profile（默认 web），检查 Node >=20.3.0、DSH >=0.1.0-rc.6 且 <1.0.0。若同一 profile 已安装 @tencent-connect/dsh-qqbot，先备份 ~/.dsh/profiles/<profile>/cordis.patch.yml，再卸载冲突包，保留已有凭据。
3. 运行 dsh plugin --profile <profile> add dsh-dungeon-master；用源码时先构建再挂载。从旧版升到 0.15.0 时逐项执行迁移检查表。改配置前先备份，用 YAML 解析器仅合并 im-qqbot 的 config，不覆盖其他条目或权限名单。
4. 不在聊天或日志中显示 appSecret、apiKey 或私人 voice_id。第三方网关、模型 ID 和密钥环境变量名须经我确认。
5. 按指南检查插件加载结果，只有宿主要求重启或不支持热替换时才征得我同意后重启。在 DSH Web「插件 → QQ 机器人」扫码绑定，用 /bot-me 配好主人 openid，再运行 /bot-doctor 和群内 /dnd start 验收。旧定时任务仍绑在旧人设时，用 /bot-doctor fix-schedules 修复。
```

### 方式二：手动命令行安装

从 npm 安装到 `web` profile：

```bash
dsh plugin --profile web add dsh-dungeon-master
```

或从源码构建并挂载：

```bash
pnpm install && pnpm build
npx @deepseek-ai/dsh plugin --profile web add /path/to/dsh-dungeon-master
npx @deepseek-ai/dsh --profile web
```

升级或重新构建后，按[让新版插件生效](./docs/AGENT_GUIDE.md#让新版插件生效)通过插件管理器重载，若显示 `restart-required` 或宿主不支持热替换再重启 `dsh`（仅刷新网页不会更新后端）。建议在宿主开启 PTC（Programmatic Tool Calling，Code 模式），让 DM 在单次调用中连续查卡、掷骰并扣除资源；PNG 地图需要 `sharp`，音视频处理需要 `ffmpeg` 和 `ffprobe`。

### 三步开团

1. 在 DSH Web「插件 → QQ 机器人」扫码绑定，或在设置页填写 AppID 和 AppSecret。
2. 邀请机器人入群。需要主人权限时，发送 `/bot-me`，把返回的个人 `openid` 填入「主人 openid」；群内还会返回群 ID，两者不要混用。
3. 群内发送 `/dnd start`。支持按钮时，玩家点击签到，人齐后开场，也可点「开始」提前开场。之后直接 @机器人 描述行动（例如「我潜行到门口听动静」），无需切换预设。

## 跑团

### 裁定与存档

每张玩家角色卡绑定一个 QQ 玩家。玩家可把角色临时托给队友或 DM；借机攻击等反应要等玩家点击按钮或明确表态再结算。战斗按先攻推进，在方格或六边形地图上计算距离，处理骑乘、飞行和持续区域。玩家能看到敌人的伤势，例行团况不列怪物的 AC、HP 或检定难度。

每个群的进度保存在本地。插件保留最近 40 步改动，也可另存命名检查点。停团时保存未结束的战斗，DM 私下准备下一场；换团档后，各档的进度和检查点仍各自保留。

### 常用命令

| 命令 | 用途 |
|---|---|
| `/dnd start [模组ID] [5e\|5r]` | 开团或续跑；旧档沿用原规则。 |
| `/dnd new [模组ID] [blank] [5e\|5r]` | 归档旧团，带角色卡开新团；加 `blank` 从空卡开始。 |
| `/dnd end [摘要]`、`/dnd switch [编号]` | 停团后可按编号切档。不带编号列出归档，再用 `/dnd start` 续跑。 |
| `/dnd ruleset [5e\|5r]` | 查看规则版本；战斗外可切换 2014 或 2024 版。 |
| `/dnd status`、`/dnd map [battle\|explore]` | 查看团况、战场或已探索区域。没有 PNG 图时使用字符图。 |
| `/dnd scene [party]`、`/dnd map room [房间编号] [grid]`、`/dnd map puzzle [grid]` | 本人所在房间或主队的公开面板、已共享房间高清图与已出示的解谜图。 |
| `/dnd handouts`、`/dnd handout <序号或标题>` | 查看、重发已经向本团成功出示的玩家讲义。 |
| `/dnd checkin`、`/dnd delegate [目标]` | 补发签到；将自己的角色托给队友或 `dm`，用 `none` 收回。 |
| `/dnd checkpoint [名称\|list]` | 保存命名检查点或列出已有检查点。 |
| `/dnd undo [list\|N\|cp-编号\|名称]` | 查看回退记录、撤销最近 N 步或恢复检查点。 |
| `/dnd combat` | 查看最近一场战斗代理使用的模型和 token 用量。 |
| `/dnd dungeons`、`/dnd search <词条>`、`/dnd spells [职业]` | 列出模组，或获取规则词条、职业法术表的 wiki 链接。 |

### 独立战斗代理

默认由主 DM 跑完整场。要把战斗交给另一个模型，在跑团设置中启用独立战斗代理，并选择 DSH 已配置的渠道和模型：

```yaml
dnd:
  combatAgent:
    enabled: true
    provider: <your-provider-id>
    model: <your-model-id>
    reasoningEffort: high
    contextChars: 8000
```

主 DM 宣布开战后，战斗代理接手回合。它可以私下请示主 DM，不需要群终端权限。战斗结束后由主 DM 接着主持；用 `/dnd combat` 查用量。

### DM 工具概览

| 工具 | 用途 |
|---|---|
| `dnd_roll`、`dnd_check`、`dnd_apply` | 掷骰，判定攻击与豁免，结算伤害、治疗和反应。 |
| `dnd_character`、`dnd_resource`、`dnd_rest` | 管理角色卡、消耗资源与休息。 |
| `dnd_initiative`、`dnd_position`、`dnd_consult_dm` | 推进回合、调整站位；只有战斗代理可私下请示 DM。 |
| `dnd_move`、`dnd_map`、`dnd_lookup`、`dnd_story` | 探索房间、展示地图、查模组资料和触发剧情。 |
| `dnd_scene`、`dnd_handout` | 记录行动角色所在房间的地标、机关、标注与分队探索（确认公开后用 `share` 共享）；出示已登记的玩家讲义。 |
| `dnd_hook`、`dnd_chronicle`、`dnd_clock`、`dnd_faction` | 记录角色线索与裁定，跟踪事件进度和势力关系。 |
| `dnd_progress`、`dnd_undo`、`dnd_prepare`、`dnd_end` | 存进度、回退、私下备团和停团。 |
| `dnd_rule`、`dnd_srd` | 添加本团或全局规则，查询 SRD 怪物与法术。 |

尚未开团的 QQ 会话不加载这些工具；停团后仅保留查档、备团与回退子集。

### 模组与配置

内置「沉钟修道院」有 7 个房间，适合 1–3 级角色。把自编 JSON 模组放入 `<dnd.root>/adventures/` 即可加载。在源码仓库运行 `npm run validate:adventures -- --strict` 检查模组。请勿提交商业模组。

标记为草稿（`review: draft`）的战场图会禁用自动阵型和 `near` 落点，需据原图与正文手绘地形，或为每个单位指定 `x/y` 坐标；已标明的危险地表不会被选为自动落点，验收流程见[模组战场验收](./docs/battlemap-authoring.md)。

| 配置项 | 默认值 | 用途 |
|---|---|---|
| `dnd.enabled` | `true` | 启用跑团命令与工具。 |
| `dnd.defaultRuleset` | `5e` | 新团用 2014 版；选 `5r` 使用 2024 版。 |
| `dnd.root` | 空字符串 | 默认将模组和团档放在工作目录的 `dnd/` 下。 |
| `dnd.turnButtons` | `true` | 发送回合按钮，需要 QQ 按钮权限。 |
| `dnd.interjections` | `true` | 允许 DM 按群触发设置插话，不结算行动；关闭后只回 @。 |
| `dnd.snapshotIntervalTurns` | `4` | 两次常规完整团况同步之间的对话轮数。 |
| `dnd.combatAgent.enabled` | `false` | 启用独立战斗代理。 |

进阶资料：[模组编写技能](./skills/dnd-module-authoring/SKILL.md)、[格式指南](./skills/dnd-module-authoring/guide.md)、[自定义规则](./skills/dnd-rule-extension/SKILL.md)、[战斗统计](./skills/dnd-combat-stats/SKILL.md)和[团档与回退机制](./docs/dnd-long-lived-state.md)。

## 其他功能

| 功能 | 用法 |
|---|---|
| 会话与上下文 | 发 `/new` 重开会话以加载当前工具或预设（先承接近期原话和已有 DSH 摘要，较早要点后台补齐）；发 `/new blank` 从空白开始且跨人设不接回旧会话，两者都不删除聊天归档。私聊默认由 DSH 管理上下文压缩，群聊轮末压缩保留近期原文，手动 `/compact` 照常可用。对话中可用 `/steer <补充>` 追加指令、`/stop` 中止本轮回复，归档会话可用 `/unarchive` 恢复。 |
| 群聊与人设 | 可按概率或消息内容决定是否接话。主人和管理员可用 `/persona` 切换本会话的人设，各人设保留自己的历史。 |
| 笔记 | `qqbot_notes` 保存或检索笔记；`qqbot_history_search` 支持关键词和 `regex` 正则。主人和管理员可在私聊用 `/bot-notes` 查阅笔记使用记录。「私聊归档与周审」可分别选模型（默认关闭，开启后会发送筛选过的片段）。草稿审阅见 [/learn](./skills/learn/SKILL.md)。 |
| 表情与图片 | `qqbot_sticker` 用 `save` 收藏，用 `match` 按哈希匹配。用 `qqbot_image_gen` 生成图片，再用 `qqbot_send_file` 发送选中的文件。见[表情制作](./skills/qqbot-sticker-maker/SKILL.md)和[生图指南](./skills/qqbot-image-studio/SKILL.md)。同人图搜索 `qqbot_fanart` 和以图搜图 `qqbot_reverse_image` 默认关闭。 |
| 文件与音视频 | `qqbot_send_file` 发送附件；开启群历史和媒体下载后，未自动下载的群附件可用 `qqbot_fetch_file` 按群历史中的 `qqfile:` 引用按需取件。`qqbot_speak` 发语音，`qqbot_transcribe` 转写录音，`qqbot_describe_video` 可读本地视频和 B 站链接。 |
| 运维 | `/bot-me` 查自己的 openid；主人和管理员可用 `/bot-doctor [fix-schedules [dry]]` 诊断配置和定时任务（`fix-schedules dry` 预览修复），用 `/bot-cleanup dry` 预览、`/bot-cleanup run` 清理临时文件。定时任务可随会话或人设迁移；可用 `modelFailover` 配置备用模型。源码构建用户更换宿主后，可运行 `node scripts/check-persona-handoff-host.mjs <宿主包目录>` 检查人设交接兼容性。 |

### 权限与隐私

未发布源码版新增 [`toolAccess.ownerPrivateFiles`](./docs/AGENT_GUIDE.md#owner-private-files)，默认关闭。显式开启后，主人可在本人私聊中将额外路径的文件发回自己，或用图片匹配、收藏表情。**表情库由所有人设共享，其他聊天也可能使用收藏的图片。** 这项设置不改变终端权限。

白名单模式下，空名单不放行。受限 QQ 会话不能调用终端或子代理；文件访问限于媒体、表情、临时目录和 `toolAccess.readRoots` 指定的位置，并排除敏感路径。`qqbot_access` 在群内发起的生图授权需主人在 10 分钟内确认，不授予终端权限。B 站扫码登录 `qqbot_bili_auth` 仅限主人或管理员私聊。

凭据放在本地 profile 或环境变量里，不要写进共享笔记。仓库忽略根目录下的 `data/`、`media/`、`stickers/`、`notes/`、`dnd/` 和 `tmp/` 等运行数据。

## 致谢与许可

本插件沿用[上游 QQ 插件](https://github.com/tencent-connect/dsh-qqbot)的 MIT 许可，运行于 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)。怪物与法术资料来自 Wizards of the Coast 的 SRD 5.1 和 5.2（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。规则查询使用[灰机 D&D wiki](https://dnd.huijiwiki.com/wiki/)，B 站功能参考了 [dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll)（MIT）。

[MIT 许可证](./LICENSE)
