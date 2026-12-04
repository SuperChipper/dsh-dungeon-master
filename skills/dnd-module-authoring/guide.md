# 跑团模组编写指南

这份指南讲怎么把一本冒险模组（或者你自己的剧本）写成 bot 能跑的 JSON。
类型定义在 `src/dnd/adventure.ts`、`src/dnd/dungeon.ts` 和 `src/dnd/terrain.ts`，这里讲的是怎么用。

> **版权**：商业模组（官方冒险、付费 PDF）转出来的 JSON 与地图只放在本机的 `<dnd 根目录>/adventures/`，
> 不要提交进仓库、不要分享。文本用自己的话转述，不要整段照抄朗读框。

## 1. 放在哪

`<dnd 根目录>` 默认是 agent 工作目录下的 `dnd/`（配置项 `dnd.root`）。

| 写法 | 适合 |
|---|---|
| `adventures/<id>.json` | 小模组，一个文件写完（不能挂本地地图图片） |
| `adventures/<id>/adventure.json` + `adventures/<id>/sites/*.json` | 中型模组，每个场景一个文件，方便分批写 |
| `adventures/<id>/build/*.json` → 合并成 `adventure.json` | 长篇模组（几十个场景，NPC、线索、地图也要按章分片维护） |
| `adventures/<campaignId>/adaptation.json` + `adaptation/*.md` + `adventure.json` + `sites/*.json` | 模组改编/多本整合战役：只读挂载一本或多本底座，支持跨本去重、跨本地图、`outline` 大纲占位与 `prep-queue.json` 按需精拆（详见第 7 节） |

拆文件时 `adventure.json` 可以不写 `sites`（或只写一部分），`sites/` 下的 `.json` 按文件名排序后追加进去。
目录形式的模组里，加载器只读 `adventure.json`、`sites/*.json`（以及可选的 `adaptation.json` 与 `adaptation/*.md`），同目录下放离线备团资料（`text-en/`、`text-zh/`、`img/`、`data/`、`译名对照表.md`、`build/`、`prep-queue.json`）互不干扰，`img/` 里的图片还能直接给场景地图和战斗底图引用。
旧的单地城格式（`dungeons/*.json`）还能用，会被当成只有一个场景的模组。

长篇模组用 `build/` 分片时，推荐按文件名定顺序：`00-core.json` 放顶层字段，`10-*.json`、`20-*.json` 按章放 `chapters` / `sites` / `npcs` / `leads` / `quests` / `flags`，`60-maps-*.json`（或 `60-maps.json`）按场景放探索地图矩形，`61-battlemaps-*.json`（或 `61-battlemaps.json`）按场景放战斗场地图。采用「主 Agent 冻结 `00-core.json` + `CONTRACT.md` 契约 → 剧情子 Agent 与地图子 Agent 分片并行拆解 → 主 Agent 合并与 `--strict` 验收」时，按章拆成 `1x-chX-*.json` / `60-maps-chX.json` / `61-battlemaps-chX.json` 可实现零文件冲突并行。合并脚本除拼接同名顶层数组外，支持三个增量键最省事：

- `addRooms: { "<场景id>": [房间...] }`：大地下城分几个文件往已定义的场景里追加房间。
- `siteMaps: { "<场景id>": [地图...] }`：把玩家版地图和房间像素框单独挂到场景的 `maps` 上。
- `roomBattlemaps: { "<房间id>": 场地图 }`：批量挂房间战斗图（房间已手写 `battlemap` 时不覆盖）。

加载与本地校验规则：

- 文件改了会自动重新读（按修改时间，`mtime` 同时监听战役目录与 `adaptation.json` 挂载的底座目录 `baseDirs`），不用重启 bot；但正在跑的团只在下一回合看到新内容。
- 结构错误：这个模组不加载，日志里有 `im-qqbot: 模组 xxx 加载失败: 原因`。
- 可疑但不致命的地方（没人设置的 flag、发布人 `offers` 漏列任务、线索太少的场景）：照样加载，日志里打 `im-qqbot: 模组 xxx: 警告`。
- 不用起 bot 也能在插件目录一行跑完结构、空间、防剧透与像素越界校验（加 `--strict` 可在存在警告时返回非零退出码）：
  ```bash
  npm run validate:adventures -- ../dnd/adventures --id <模组id>
  ```
- 群里发 `/dnd dungeons` 能看到加载成功的模组；`/dnd new <id>` 开团。

## 2. 拆书的顺序

一本模组按这个顺序拆最不容易漏：

0. **先备资料与定译名**（改编长篇时）：先把章节文本、干净的玩家版地图（去掉房间编号和暗门「S」标记的图，放进 `adventures/<id>/img/`）和一份固定译名对照表备齐，专有名词从头到尾用同一套译法。
1. **读背景和概览**，写 `truth`（DM 才知道的真相：反派是谁、要什么、东西真正在哪）和 `chapters`。
2. **每章定玩法**：线性（伏击→巢穴）、城镇枢纽（地点 + NPC + 传闻 + 任务）、沙盒（大地图多据点）、地城。
3. **每个场景**：通用规则（General Features）→ `features`；玩家版地图与房间像素框 → `site.maps`；房间坐标和出口 → `rooms`；
   朗读框 → `playerView`；正文拆成遭遇（`encounter`）、检定和宝物（`dmNotes`）、条件变化（`triggers`）。
   会打仗的房间顺手把方格图写成 `battlemap`（第 5 节），不写就由 DM 开战时现画。
4. **抽实体**：NPC 表 → `npcs`（具名反派和可能被俘审问的人，把「知道什么」和「不知道什么」都写进 `knows`）；「X 知道什么」侧栏 → `knowledge`；传闻 → 带 `leads` 的 `facts`；任务 → `quests`。
5. **画线索图**：每个隐藏的关键场景（写了 `knownWhen` 的）至少两条线索指过去，少于两条会打警告。
6. **最后补 flag**：所有条件里用到的状态都要在 `flags` 里声明，而且要有触发器/信息/任务奖励去设置它。

书里元素和字段的对照：

| 书里 | 写成 |
|---|---|
| 背景、反派计划 | `truth`（每条一句） |
| 冒险钩子 | `hook` |
| 章节、本章目标 | `chapters[].goal` / `dmGuide` |
| 地图上的一个地点 | `sites[]` |
| General Features（光照、声音、地形、休息/黎明生态时钟） | `site.features`（涉及黎明重置/派系换防时顺手标 `dnd_clock` 建议节奏） |
| 书里的玩家版地图（无编号、无暗门标记） | `site.maps` |
| 编号区域 | `rooms[]` |
| 区域的战斗方格图（墙、门、柱子、碎石、水渠） | `room.battlemap` |
| 朗读框 | `room.playerView`（转述） |
| 区域正文的 DC、陷阱、宝物、怪物动机 | `room.dmNotes` |
| 粗体怪物名 | `room.encounter`（具名的头目写成 NPC） |
| Developments（如果……就……） | `room.triggers` |
| 状态变了之后的描述或 DM 笔记（水放干了、强盗被清掉） | `room.variants` |
| 暗门 | `exit.hidden: true` |
| 要爬、要游、要跳的通道 | `exit.check` |
| 锁着、要钥匙或口令的门 | `exit.requires` + `lockedText` |
| 具名 NPC、扮演提示 | `npcs[]` |
| 「What the X Know」侧栏 | `knowledge`（挂在场景或房间上） |
| 酒馆传闻 | NPC 或地点的 `facts`，`via: "rumor"` |
| 任务（谁给、做什么、奖励） | `quests[]` |
| 剧情里程碑升级 | `milestones[]` |

## 3. 字段参考

所有 id 用小写字母、数字、短横线。**房间 id 在整本模组里唯一**（建议加场景前缀，如 `ch-a3`）。

### 模组（顶层）

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` / `name` | ✓ | |
| `credits` | | 来源或重用许可说明（如 SRD 5.1 CC BY 4.0） |
| `levels` | | `{ "start": 1, "end": 5 }`，只是说明 |
| `partySize` | | 模组按几人写的遭遇，缺省 `4`（官方模组默认）。本桌在场 PC 多于这个人数时，`dnd_move` 刷怪会自动提醒 DM 上调上限（小怪不超过 `PC 数 × 1.5` 只，首领 HP 不超过模组卡 `× 1.5`） |
| `truth` | | DM 机密，每回合注入，写短 |
| `hook` | | 开团时念给玩家（`/dnd new` 直接发到群里） |
| `opening` | | 进第一个场景前 DM 带玩家做的事，一步一条（互相介绍、和委托人的交情、行进队形……）。**所有新团都会先停在开场阶段**：没写 `opening` 时走默认两步（角色介绍 + 行进队形），若有 PC 还没留过背景钩子还会顺带提示 `dnd_hook add`；写了 `opening` 就替换默认步骤。开场期间不注入第一个房间的 DM 笔记，做完调 `dnd_story action=begin` 才进起始场景 |
| `start` | ✓ | 开局所在房间 id；这个房间的 `encounter` 在 `begin` 结束开场时刷出（适合开场伏击） |
| `chapters` / `sites` / `npcs` / `leads` / `quests` / `flags` | | `sites` 至少一个，其余缺省为空数组 |
| `routes` | | `[{ "from": "场景a", "to": "场景b", "days": 3, "note": "..." }]`，双向连通。写了就只能沿路在已知场景间移动（地城只能从 `entry` 出发，城镇从哪都能走）；不写则所有已知场景互通 |
| `milestones` | | `[{ "level": 2, "when": 条件, "text": "说明" }]`，满足时提示一次 |
| `clocks` | | `AdventureClockDef[]`，模组预设战略时钟，建团自动入档、旧团懒同步且不覆盖已有进度 |
| `factions` | | `AdventureFactionDef[]`，模组预设势力关系表，建团自动入档，运行期用 `dnd_faction` 读写 |

### 战略时钟（`Adventure.clocks`）与势力表（`Adventure.factions`）

两者均**仅对 DM 可见**（只进 DM 私有 `summarize()` 与 `dnd_prepare`，**严禁**泄露到 `playerStatus()` 或群聊状态）：

- **`Adventure.clocks`（`AdventureClockDef[]`）**：
  - `id`（必填，模组内唯一时钟 id）/ `name`（必填）/ `effect`（必填，DM 私有后果描述）
  - `mode`：`CLOCK_MODES` 之一——`'countdown'`（默认，倒计时减至 0 触发）或 `'progress'`（正向累积 `current/total`）
  - `total`（必填）：总刻度数（正整数 `>= 1`）；`initial?`：可选初始刻度（`progress` 默认 `0`）
  - `cadence?`：`'long_rest'` | `'short_rest'` | `'any_rest'` | `'manual'`（默认由 `clocks.ts` 处理：`countdown` 默认 `'long_rest'`，`progress` 默认 `'manual'`）
  - `repeat?`：触发后是否自动重置；`setFlags?`：到期/满格时自动设置的 flag；`notes?`：DM 备注
  - `milestones?`（`ClockMilestone[]`）：`[{ "at": 2, "text": "阶段提示", "setFlags": ["flag-id"] }]`，`dnd_clock` 支持正/负 `steps` 推进或回退（安全夹紧在 `[0, total]`）。**注意刻度口径**：`progress` 模式下 `at` 按正向进度 `current` 计；`countdown` 模式下 `at` 按**已流逝刻度**（`total - remaining`）计（而 `Condition` 条件里的 `min`/`max` 在 `countdown` 模式下比的是剩余刻度 `remaining`）。多格推进按**区间跨越（`prev < at && at <= next`）**判定里程碑，并在时钟上持久化 `reachedMilestones: number[]`（随 `dnd_undo` 原子回滚，避免负步进回退后再推进重复触发同一里程碑与 `setFlags`）。
- **`Adventure.factions`（`AdventureFactionDef[]`）**：
  - `id`（必填，小写短横线）/ `name`（必填）/ `aliases?`（跨本检索别名）
  - `summary?` / `goal?`：DM 视角简述与势力动机
  - `standing?`：初始数值好感（默认 `0`）；`minStanding?`（默认 `-10`）/ `maxStanding?`（默认 `10`）/ `tiers?`（分档说明，如 `{ "-5": "敌对追杀", "5": "愿意补给" }`）
  - `status?`：离散态势，取自 `FACTION_STATUSES` 枚举：`'hostile' | 'wary' | 'neutral' | 'friendly' | 'allied' | 'subdued' | 'recruited' | 'defeated'`（默认 `'neutral'`）
  - `notes?`：DM 私有初始备注/势力动向

```json
"clocks": [
  {
    "id": "winter-festival",
    "name": "冬潮祭典筹备",
    "mode": "progress",
    "total": 6,
    "cadence": "long_rest",
    "effect": "祭典圆满举行，北境盟约正式签署",
    "milestones": [
      { "at": 3, "text": "各部族代表抵达镇外营地", "setFlags": ["envoys-arrived"] },
      { "at": 6, "text": "祭典开启，进入终幕", "setFlags": ["ritual-ready"] }
    ]
  }
],
"factions": [
  {
    "id": "iron-guild",
    "name": "铁砧行会",
    "standing": 0,
    "minStanding": -10,
    "maxStanding": 10,
    "tiers": { "-5": "撤销商路担保", "5": "提供半价补给" },
    "status": "neutral",
    "notes": "看重商业契约与矿道安全，反感无故动武。"
  }
]
```

### 章节

`{ id, name, mode, goal, dmGuide, exitWhen?, next? }`。`mode` 是 `linear | hub | sandbox | dungeon`（只是说明）。
只注入当前章的 `dmGuide`。`exitWhen` 满足时提示 DM 可以翻章；**全队都进了 `next` 章的场景时自动翻章**
（有人先去探路不算，回到旧场景也不会翻回去）。场景用 `site.chapter` 归章。

### 场景

| 字段 | 说明 |
|---|---|
| `kind` | `dungeon`（默认）或 `hub`（城镇） |
| `status` | `'unpacked'`（默认，已完整拆解）或 `'outline'`（大纲占位，用于先总纲开团、后期按 `prep-queue.json` 按需精拆） |
| `recommendedLevels` | `{ "min": 3, "max": 5 }`，推荐挑战等级区间；进入 `outline` 场景时与队伍当前均级比对提醒 |
| `sourceRef` | `{ "book": "底座id", "chapter": "第3章", "notes": "原书区域定位说明" }`，指引 Phase B2 精拆或 `dnd_lookup(source)` |
| `entry` | 从别的场景过来时进入的房间（`outline` 占位可显式指定或省略，省略 `rooms` 时加载器自动合成 `<siteId>-entry`；日后精拆推荐沿用同一 `entry`；即使正式精拆更换了 `entry` ID，旧团档读取时 `reconcileAdventureState` 也会将失效的旧入口房自动迁至新 `site.entry`） |
| `features` | 通用规则，首次抵达和每回合注入 |
| `arrival` | 首次抵达时念给玩家 |
| `summary` | DM 一两句概述 |
| `knownWhen` | 满足前玩家不知道这个地方；不写 = 一开始就知道。线索 `points.site`（或 `points.room` 落在本场景）揭示后也会变成已知 |
| `knowledge` | 场景里无名群体知道的事 |
| `maps` | 书里的玩家版地图：`[{ image, reveal?: "fog"\|"full", rooms: { 房间id: [x,y,宽,高] 或 [[x,y,宽,高], ...] } }]`。`image` 相对模组目录，或用 `"baseId:img/..."` 跨本引用 `adaptation.json` 声明底座的玩家图（由 `resolveAdventureImagePath` 校验严禁 `..` 越界；**只有目录形式的模组能用**，单文件模组会打警告跳过），要用**无房间号、无暗门标记的玩家版图**。`fog`（默认）只露去过的房间、边缘羽化并裁剪画布（不泄露全层有多大），连着房间的走廊可作为第 2 个矩形写进同一房间下，队伍红点画在**第一个矩形**中心；`full` 整张不裁（城镇、区域图），本场景未标进 `rooms` 的小地点也会回退发这张 `full` 图。有可用地图时 `dnd_map` 与 `/dnd map` 优先发它（需装 `sharp`），不再画方框示意图 |

**`outline` 大纲占位规则**：标为 `"status": "outline"` 的场景可省略 `rooms`（或仅留入口占位），`validateAdventure` 与 `--strict` 免报缺房间/缺战图警告；`dnd_move` 进入时不拦截，仅向 DM 输出队伍当前均级/人数与 `recommendedLevels` 的对比及 `sourceRef`，提示用 `dnd_lookup(kind="source")` 叙事过渡并在停团后按需精拆。日后落盘正式 `sites/<siteId>.json` 时即使更换了入口房 ID，只要同 `site` 仍在，`reconcileAdventureState` 会自动把旧团档中失效的 `<siteId>-entry`（或先前大纲入口）在 `currentRoom`、角色 `room` 与 `revealed` 中平滑迁移至新 `site.entry`。

**dungeon**：房间要写坐标 `x y w h`（网格，示意图回退用）和 `exits`，只能走相邻房间，离开场景要回到 `entry`。
**hub**：地点不用写坐标和出口（自动排成网格），已知地点之间随便走，从任何地点都能出发去别的场景；
地点可以用 `knownWhen` 藏起来，用 `shop: { "sells": "...", "maxPrice": 25 }` 标成店铺。`knownWhen` 只能用在城镇地点，入口不能藏。

### 房间

| 字段 | 说明 |
|---|---|
| `playerView` | 可以说给玩家的描述（短，3 句以内） |
| `dmNotes` | DC、陷阱、宝物、怪物战术；工具结果和注入里都有 |
| `exits` | `[{ to, label, hidden?, check?, requires?, lockedText?, oneWay? }]`；只写一边就双向连通。传送阵、滑道、陷坑这种回不去的写 `oneWay: true`，否则玩家能从落点反着走回来 |
| `encounter` | 首次进入时刷出的怪物，见下 |
| `battlemap` | 战斗场地图（5 尺一格的墙、门、障碍，可挂原书底图 `art`），见第 5 节；不写就由 DM 开战时画 |
| `triggers` / `variants` | 见第 4 节 |
| `npcs` | 住在这里的 NPC id（`npc.home` 指过来的也算） |
| `knowledge` | 只在这个房间的群体知道的事 |

出口检定：`"check": { "skill": "运动", "dc": 10, "fail": "失败的后果" }`（或 `ability: "力量"`）。
工具给每个移动的人掷骰，没过的留在原地，`fail` 交给 DM 用 `dnd_apply` 结算（桌上若已先用 `dnd_check` 投过这道检定，DM 传 `check_done` 骰子编号即可跳过重掷）。技能和属性中英文都行。

### 怪物（encounter / spawn / NPC 的 stat / escort）

```json
{ "srd": "goblin", "name": "地精", "count": 2, "hp": 7, "ac": 15, "initBonus": 2,
  "attackBonus": 4, "damage": "1d6+2", "abilities": { "dex": 14 },
  "size": "small", "reach": 5,
  "resources": { "1环法术位": 4, "2环法术位": { "max": 3, "reset": "long" } },
  "notes": "灵巧脱逃……" }
```

房间 `encounter`、触发器 `spawn` 与 NPC `escort` 直接按上面写的数值刷怪，运行时不联网拉数据，所以 `hp`、`ac`、`initBonus`、`attackBonus`、`damage` 都要填齐；大型及以上怪物务必补上 `size`（`large`/`huge`/`gargantuan`，默认 `medium`）与非 5 尺默认近战 `reach`（如 `10` / `15`），以启用多格占格、边缘测距与触及借机；`srd` 是 dnd5eapi.co 的 index，留在卡上供 DM 用 `dnd_srd` 查完整动作与法术。不在 SRD 的怪物把数据填全即可。
`count > 1` 时自动编号（地精1、地精2）。`traits: ["不死坚韧"]` 由工具自动结算。
施法者/首领怪务必补齐 `resources`（法术位、传奇抗性、充能次数，支持简写数字或 `{ max, reset?, current? }`），开战刷卡时会自动入库，避免主 DM 临场手调十几次 `dnd_resource set`。

### NPC

| 字段 | 说明 |
|---|---|
| `name` / `aliases` | 玩家怎么称呼都能找到 |
| `role` | DM 一句话：是谁、和主线的关系 |
| `look` | 玩家看得到的外貌神态 |
| `voice` / `motive` / `faction` | 扮演提示 |
| `home.room` | 平时在哪 |
| `attitude` | `friendly | indifferent | hostile` |
| `stat` | `{ "srd": "bugbear" }`（上场时在线拉 SRD）或完整怪物数据（施法者/首领推荐写全并含 `resources`）；不写 = 平民 |
| `spellbook` | 具名施法者的可抄/随身法术清单（字符串数组，如 `["火球术", "解除魔法", "法术反制"]`）；`dnd_lookup npc` 直接展示，避免查战利品法术书时临时翻原书 |
| `escort` | 开战（`fight=true`）时同房间自动刷出的随行护卫/扈从怪物数组，避免主 DM 临场手建整队小怪 |
| `knows` | 必填数组（没有写 `[]`），能透露的信息（`facts`）。`knows` 非空时 `dnd_lookup npc` 会约束 DM「这几条之外他不知道别的」 |
| `offers` | 发布的任务 id（任务写了 `giver` 时这里也要列上，漏了会打警告） |
| `canJoin` | 会入队 |

NPC 只在两种情况下建角色卡：入队（`dnd_story action=npc join=true`，跟着队伍走）、和队伍打起来
（`fight=true`，留在自己房间、进那个房间的先攻）；被俘或带伤上场时可传 `hp=<当前血量>`（不传默认满血）。光聊天的 NPC 不建卡。
**具名头目写成 NPC 时，开打要 `fight=true` 才会进先攻**，在 `dmNotes` 里提醒一句。

### 信息（facts）与知识块

```json
{ "id": "gob-leader", "text": "头目是一只熊地精，住在最里面的洞。", "via": "captured",
  "dc": 12, "requires": { "flag": "..." }, "leads": ["..."], "set": ["..."] }
```

`via`：`ask` 直接问；`persuade` / `intimidate` / `insight` 要检定（写 `dc`，DM 先 `dnd_check` 成功再传 `passed=true`）；
`captured` / `charmed` 对方被俘/被魅惑时；`rumor` 传闻。透露过的不会重复生效。
知识块：`{ "holder": "任意被俘的地精", "facts": [...] }`，挂在场景或房间上。

### 线索与任务

线索：`{ id, text, points: { site?, room?, npc?, quest? }, resolvedWhen? }`。玩家得知后指向的场景变成已知；
`resolvedWhen` 满足后不再进摘要。`points` 可以为空（只是一条记录在案的情报）。

任务：`{ id, name, giver?, brief, dmNotes?, target, completeWhen, failWhen?, reward }`。
`reward`：`{ gp?, items?, set?, text?, atGiver? }`。进行中的任务满足 `completeWhen` 时自动变成「目标达成」；
领奖用 `dnd_story quest status=rewarded to=<角色>`，金币和物品直接进那个角色的卡。

## 4. 触发器、变体和条件

**触发器**是书里的 Developments：「如果玩家在门厅吵闹，隔壁的守卫就会赶过来」。

```json
{ "id": "hall-noise", "when": "队伍在门厅大声争吵、砸东西或打起来",
  "then": "隔壁营房的两个守卫听到动静，拔出武器冲进门厅",
  "set": ["guards-alerted"], "requires": "...", "mutex": ["hall-sneak-clear"], "leads": [], "spawn": [], "once": true }
```

- `when` 是自然语言，**由 DM（模型）判断**局面吻合时调用 `dnd_story trigger`（战斗中含增援可直接用 `dnd_initiative action="reinforce" trigger="<id>"`）；当前房间没触发的事件会列在团况与开战交接里。
- `then` 是发生了什么（DM 视角）；`set` / `clear` 改 flag；`leads` 给线索；`spawn` 在这个房间追加怪物（援兵）。
- **邻室驻军增援 vs `trigger.spawn`（防双刷）**：如果援兵本身就是相邻房间 `encounter` 里已写好的守卫，**不要**再在当前房间的 `trigger.spawn` 里复制同一批怪（否则打完援兵进隔壁会再刷一遍）；留在本房 `dmNotes` 或无 `spawn` 的 `trigger` 里注明「第 N 轮 / 巨响用 `dnd_initiative reinforce from_room=<邻室id>` 调入」，引擎会自动标记该邻室已刷出并防重刷。只有不属于任何已建模房间驻军的外部巡逻队或召唤物，才写进 `trigger.spawn`。
- `mutex`：同一房间里互斥的机关/分支结果（如「沙漏流完二门沉下开启」与「强拉拉杆触发地板陷坑」）互相列出对方 id（双向生效）：任一方触发后另一方自动从待触发列表隐藏且强制拦截二次触发，避免团档落入矛盾态。
- 默认只触发一次，`"once": false` 可重复。同房间有多个无 `requires` 且无 `mutex` 的 `once: false` 触发器时，加载校验会自动发警告。
- 一条 Development 一个触发器；后续步骤用 `requires` 串起来（先放第一波水，才能放第二波）。

**变体**：条件满足时换一套玩家描述或 DM 笔记（`playerView` / `dmNotes` 可只写其一），后面的覆盖前面的。

```json
"variants": [{ "when": "flood-1", "playerView": "东边的水池已经见底……", "dmNotes": "池底露出暗格，调查 DC 12。" }]
```

**条件**写法（用在 `requires`、`knownWhen`、`completeWhen`、`when` 等处）：

| 写法 | 意思 |
|---|---|
| `"flag-id"` 或 `{ "flag": "flag-id" }` | flag 开着 |
| `{ "visited": "房间或场景 id" }` | 去过 |
| `{ "quest": "id", "status": "active" }` | 任务状态（可以写数组） |
| `{ "npc": "id", "alive": false }` | NPC 死了（还能写 `attitude`、`met`） |
| `{ "lead": "id" }` | 玩家知道这条线索 |
| `{ "level": 3 }` | 全队最低等级 ≥ 3 |
| `{ "clock": "时钟id", "min": 2, "max": 5, "triggered": true }` | 战略时钟当前值落在 `[min, max]` 内（`validateAdventure` 仅认时钟 `id`；`progress` 模式比 `current`，`countdown` 模式比剩余刻度 `remaining`）或已触发过至少一次（`triggered` 可选） |
| `{ "faction": "势力id", "minStanding": 1, "maxStanding": 5, "status": "friendly" }` | 势力好感落在 `[minStanding, maxStanding]` 内，或离散态势匹配 `status`（支持单个值或 `FACTION_STATUSES` 数组） |
| `{ "all": [...] }` / `{ "any": [...] }` / `{ "not": ... }` | 组合 |

## 5. 战斗场地图（battlemap）

房间的 `x y w h` 只管方框示意图画在哪，打仗用不上。战斗时的站位、寻路、借机、范围法术和战斗图使用的是另一张 5 尺一格的场地图（默认 `'square'` 方格；无原书方格底图的野外/天然溶洞/空旷竞技场可选写 `"grid": "hex"` 启用 DMG 5 尺六边形宫格）。房间上写了 `battlemap`，第一次在这个房间开战时就拷进团档；没写的话，DM 开战时会被要求用 `dnd_position terrain` 照房间描述现画一张，也存进团档。以后再在这个房间打仗，用的都是团档里的那张。

```json
"battlemap": {
  "width": 10, "height": 6,
  "areas": [
    { "kind": "wall", "x": 0, "y": 0, "w": 10 },
    { "kind": "wall", "x": 0, "y": 5, "w": 10 },
    { "kind": "wall", "x": 0, "y": 0, "w": 3, "h": 6 },
    { "kind": "wall", "x": 9, "y": 0, "h": 6 },
    { "kind": "outside", "x": 0, "y": 2, "w": 2, "name": "门外走廊", "to": "mine-mouth" },
    { "kind": "door", "x": 2, "y": 2, "name": "铁门", "to": "mine-mouth" },
    { "kind": "object", "x": 5, "y": 1, "h": 2, "name": "石柱" },
    { "kind": "difficult", "x": 6, "y": 4, "w": 2, "name": "碎石" }
  ]
}
```

装有 `sharp` 时，`dnd_map` 和战斗中的 `/dnd status` 会把场地图渲染成带网格坐标、站位圆片和图例的图片发给玩家；DM（模型）在工具结果里看到的则是下面的字符网格（没装 `sharp` 时玩家侧也会退回字符网格）：

```
     0  1  2  3  4  5  6  7  8  9
  0  #  #  #  #  #  #  #  #  #  #
  1  #  #  #  .  .  a  .  .  .  #
  2  :  :  +  .  K  a  .  .  .  #
  3  #  #  #  .  .  .  .  1  .  #
  4  #  #  #  .  .  .  ~  ~  .  #
  5  #  #  #  #  #  #  #  #  #  #
```

- 坐标和战斗里一致：左上角 `(0,0)`，x 向东（右）、y 向南（下）。`width` / `height` 最大 40。
- `areas` 是矩形，`w` / `h` 默认 1，**后写的盖住先写的**：先画整面墙，再在墙上开门。没盖到的格子是空地。

| `kind` | 字符图上 | 规则 |
|---|---|---|
| `wall` | `#` | 走不进、挡视线（隔着打会提醒 DM） |
| `object` | 小写字母 | 同上，必须有 `name`（熔炉、石柱、矿车） |
| `difficult` | `~` | 能走，进去每格算 10 尺（碎石、浅水、干水渠） |
| `door` | `+` | 能走的门洞；`to` 写通往的房间 id |
| `outside` | `:` | 门外的走廊或隔壁一角；站在那里还算这个房间，距离和借机照常算 |

### 挂书里的底图（`battlemap.art`）

目录形式的模组可以给 `battlemap` 加上 `art`，让发给玩家的战斗图直接裁原书的玩家版地图做底图（移动、借机、视线规则仍只看 `areas` 和 `shade`）：

```json
"art": {
  "image": "img/mine-player.webp",
  "left": 312.5, "top": 148.0, "cell": 49.6,
  "shade": [[0, 0, 3, 6]]
}
```

- `image` 相对模组目录（改编战役也支持 `"baseId:img/..."` 跨本引用只读底座里的干净玩家图，严禁 `..` 路径逃逸）；`left`、`top` 是格子 `(0,0)` 左上角在原图上的**像素坐标**，`cell` 是一格对应的**原图像素数**（≥ 8，可写小数对齐原图网格线）。**注意**：官方导出的 DM 版与 `-player.webp` 玩家版地图像素分辨率可能不同，务必先将 DM 参考图等比缩放到玩家版尺寸，再以玩家版原图校准 `(origin_x, origin_y, cell)`，避免量图与挂图错位。
- `shade` 是 `[x, y, 宽, 高]` 的**场地图格子坐标**（不是像素），标出裁剪框里不属于本房间的区域（隔壁未探索房间、外围岩体）：出图时涂黑，规则上自动算作墙，但 `areas` 里画在上面的 `door` / `outside` 仍然优先通行。
- 从原书地图批量生成场地图草稿时，可以只标外墙和 `art`：只要 `areas` 里还没有门、石柱这类非墙地形，开战时系统会提示 DM 按房间描述用 `dnd_position terrain` 补上——**保持 `width` 和 `height` 不变重画时，原有的 `art` 底图和 `shade` 会自动保留**。

### 网格形态选型：方格（默认）vs 六边形（`"grid": "hex"`）

- **探索大地图（`60-maps.json` / `site.maps`）**：一律沿用原书无编号玩家版地图揭迷雾，不受战斗网格形态影响。
- **战斗场地图（`61-battlemaps.json` / `room.battlemap`）**：按场景分流最稳妥：
  - **带官方 5 尺方格底图（`art`）的直角室内地城**：保持默认 `square`，保留手绘石砖与家具，避免原图方格线与六边形线双网打架（引擎也会禁止 `grid: "hex"` 与方格 `art` 同时使用）。
  - **野外遭遇、天然溶洞、圆形大厅、浮空堡/龙巢、大型/巨型 Boss 空旷战区，或纯矢量不挂 `art` 的房间**：直接标 `"grid": "hex"`，享受 DMG 6 向等距、无斜走失真、大体型 3/7/12 格圆润花簇，并省去逐房标像素 `left/top/cell/shade` 的工作量。

### 比例尺换算与防小房间过挤（拆书硬检）

1. **原书 10 尺 / 20 尺比例尺必须展开成 5 尺格**：
   - 动笔前**先看原书地图图例确认真实比例尺**（例如龙蛋孵化场 Map 3.1 为 5 尺格，而潮音洞穴、卡纳斯路屋、纳瑞塔地下、迪德里乌斯之墓等常见 `1 square = 10 feet`，纳瑞塔地面、云端城堡、提亚马特神殿等为 `1 square = 20 feet`）。
   - **10 尺格必须长宽 ×2**（可用面积扩大 4 倍；若挂原书 `art`，`art.cell` 同步除以 2）。
   - **20 尺格必须长宽 ×4**（`art.cell` 同步除以 4）；若单张图展开后超过 `40×40`（200×200 尺）硬上限，按核心交战区域切分，并在 `dmNotes` 说明外围视野与追击边界。
   - 运行 `npm run validate:adventures -- <目录> --id <id> --strict`（装有 `sharp` 时）会自动校验 `art.left + width * art.cell` 是否越出原图，忘除 `art.cell` 或用错 DM 图尺寸都会第一时间报警。
2. **小房间主动把门外走廊/前厅包进 `outside`**：
   - 单房地图上限高达 `40×40` 格，**不要把 `5×5` / `6×6` 小室紧贴门框死切**。
   - 拆 `61-battlemaps.json` 时，顺手把门外主走廊、相邻拐角、甚至隔门相连的前厅一并画进 `outside`（`to` 指向对应邻室），未探索邻室涂黑或画墙——这样远程能退进走廊风筝、大体型能在走廊卡门护队友、邻室增援也能从走廊远端跑过来，且不破坏原书的房间探索编号。
3. **大体型生物容积校验**：
   - 房间里有大型（2×2 / 3 格）、巨型（3×3 / 7 格）或超巨型（4×4 / 12 格）生物时，务必填齐 `size` 与 `reach`，并核对内厅与通道宽度；`validate:adventures` 会自动扫描 `battlemap` 能否容下该体型及可通行格数是否过窄。

写的时候注意：

- **门外留两三格以上 `outside`**。玩家常说「退到门外」「守在门口」，怪物逃跑或邻室增援也要经由门口/门外格；小室优先把整段门外走廊包进来。
- **门的 `to` 和房间出口严格对上**。队伍从哪个房间进来，开战时 DM 就被提示把 PC 摆在 `to` 等于那个房间的门边；同时**战中逃跑路线校验（`assertCombatExit`）与跨房增援定位（`near="<门名>"`）**也都依赖 `door.to` 和 `outside`，凡有逃跑、暗道或邻室增援线的房间务必画齐对应门与门外格。
  `to` 写错（指向不存在的房间，或指向本房间自己）会在加载时直接报错，指向非连通邻室也会打警告。
- **不凭空脑补多余 `object`**：`object` 在引擎里是硬性的不可通行且挡视线格。凡有官方底图（`art`）或正文已写清布局的地城/据点房间，**只画原图或正文明确提及的柱子、高差、家具与障碍**，原书未绘的空地板留空即可（避免卡死大体型、在手绘底图上「贴膏药」或诱发玩家搜刮不存在的家具）；仅原书无配图的野外遭遇允许适度补 2–3 处不挡路的自然地形掩体（树干、巨石、灌木难行地）。
- **单格 `object.name` 用 2 字短名**：单个方格/六边形里只放得下前 2–3 个汉字，优先写 `石柱`、`木桌`、`兵架`、`岩坎`、`宝箱`，不要加 `10A`/`10B` 区域号前缀（否则图上会被截断成 `10`），详细描述留在 `dmNotes`；跨多格的宽屏障（如 `w >= 3`）再写长一点的名字。
- **没有底图时宽度尽量不超过 22 格**（需包大段走廊或大体型战区时可放宽至 28–40 格，字符网格会自动围绕在场单位截取视口）。
- **怪物开场站哪不在这里写**，放进 `dmNotes`（「丧尸散在大厅各处，焰颅浮在熔炉上方」），DM 开战时照着摆。
- **改模组不会自动覆盖已经开过战的存档**：那个房间的场地图已经拷进团档了，而团档受保护不能手改 JSON。想让旧团换上模组里的新预设图，让 DM 调 `dnd_position action=clear_terrain`（清除存档里的图并恢复模组预设 `battlemap`），或直接 `dnd_position action=terrain` 重画。
- 越界、`object` 没写名字、`to` 指向不存在的房间或本房间自己、`art.shade` 超出宽高、`grid: "hex"` 与 `art` 混用，模组都会加载失败，日志里写明是哪个房间哪一项。

## 6. 写作建议

- `playerView` 短，只写看得见听得见的；DC、敌人位置、宝物全放 `dmNotes`。
  `playerView` 里不要写埋伏的预兆或要检定才看得出的东西，模型会照着念出来。
- `dmNotes` 里要等检定或近看才能说的内容，开头写清楚「以下要等……才能说」，模型更不容易剧透。
- `dmNotes` 里写清楚检定（技能 + DC + 后果），DM 才不会临场编。
- 具名反派、俘虏的 `knows` 不要留空：除了他知道的情报，把**他不知道什么**（如「只跟信使接头，没见过幕后主使，也不知道老巢在哪」）也写成一条 `fact`；否则审问时 DM 容易现编口供把主线带偏。
- 暗门用 `hidden` 出口，不要只写在笔记里，否则地图和移动都不知道它存在。
- 不在书里的东西不要补：DM 规则要求它不编暗道和捷径，模组里没写的路就是走不通。
- 被俘、受伤的 NPC 入队或开战时，在 `dmNotes` 标清当前血量，提醒 DM 用 `dnd_story action=npc join=true hp=1`（不传 `hp` 默认满血）。
- **动态生态与非死战战术写进 `dmNotes` / `site.features`**：
  - **邻室警戒与轮次提醒**：若交战超 N 轮或轰击法术会惊动邻室，在 `dmNotes` 标明轮次与邻室 id（便于开战时挂 `dnd_initiative start alerts=[...]`，触发时用 `reinforce from_room=...` 调入）。
  - **非死战终局、逃跑与预备动作**：有智力的首领、信使或人质房，在 `dmNotes` 明确半血/头目倒下时的挟持、诈降交涉条件（提示 `dnd_initiative pause` / `ready`）与逃跑目标房间 id；无心智不死生物/构装体标明死战不谈判。
  - **世界/派系时钟**：涉及次日黎明机关修复、敌方趁休息换防或按天推进的诅咒/局势，拆进 `site.features` 或对应房 `dmNotes`，顺手标注建议的 `dnd_clock` 节奏（`long_rest` / `short_rest` / `any_rest` / `manual` 与是否 `repeat`）。
  - **Boss 护盾节点与神话转阶段**：可破坏符石/祭坛节点可直接作为独立怪物卡放进 `encounter` / `escort`，并在 `dmNotes` 写明事先可察的视觉征兆及对应的 `dnd_rule`（`defense_mod.while_alive` / `phase_shift`）挂法。
- **模组拆解验收清单**（运行 `npm run validate:adventures -- ../dnd/adventures --id <id>` 会自动巡检以下项）：
  1. 凡涉及法术书战利品或重要施法者的具名 NPC（红袍法师、巫妖、大法师等），写全 `stat`（含法术位 `resources`）与结构化 `spellbook` 清单，不再只留裸 `{ "srd": "mage" }`；带随行护卫的 Boss 同步写进 `escort`。
  2. 大型及以上怪物（龙、巨人、食人魔、魔像、霸王龙等）补齐 `size` 与非 5 尺 `reach`，确认所在房 `battlemap` 已按 5 尺比例尺展开（原书 10 尺 ×2、20 尺 ×4）并容得下其占地。
  3. 同房间的互斥机关/多结局触发器（例如门开 vs 掉坑）必须声明 `mutex` 或 `requires`，不要全标成无约束的 `once: false`。
  4. 邻室已有 `encounter` 的驻军不要再重复写进当前房 `trigger.spawn`（改为提示 `dnd_initiative reinforce from_room=...`）；有逃跑或邻室增援线的房间，`battlemap` 须画齐对应 `door(to)` 与 `outside`（小室顺手把门外主走廊包进 `outside`）。
  5. 非线性沙盒/多章模组务必为每个 `site` 填准 `chapter` 字段——全队 PC 进入新章场景时系统会自动对齐章节并输出新章 `dmGuide`，无须依赖严格线性 `next`。
  6. 写完先跑一遍 `npm run validate:adventures` 确认 0 报错并核清警告（含不可达房间、防误用 DM 版图与像素越界），再用 `/dnd new <id> blank` 在测试群跑一遍。

## 7. 改编层与按需精拆队列（`adaptation.json` / `prep-queue.json`）

多本模组整合或单本深度改编时，战役独立存放在 `adventures/<campaignId>/`，通过只读挂载底座 + 独立改编清单合并运行，**绝不写回原书目录**。

### `adaptation.json`（`AdaptationManifest`）

加载器按「`bases`（按声明顺序合并）→ `adaptation.json`（`include`/`exclude`/`overrides`/`entities` 裁剪与合并）→ 本地 `adventure.json` + `sites/*.json`」顺序在内存中组装最终 `Adventure`：

| 字段 | 类型 / 结构 | 说明 |
|---|---|---|
| `id` / `name` | `string`（推荐显式填写） | 改编战役唯一 ID 与标题；**`id` 缺省取战役目录名，且严禁与 `bases[].id` 任一挂载底座 ID 相同**（避免覆盖原底座） |
| `summary` / `notes` | `string` / `string[]` | 可选改编主题总纲与 DM 私有设计要点 |
| `bases` | `[{ id, dir?, label?, priority? }]` | 挂载的一本或多本只读底座（兼容已拆 `adventure.json` 底座与仅含 `text-en/`、`text-zh/`、`img/`、`data/` 的纯原书资料底座）。`dir` 缺省按 `id` 定位同级 `adventures/<id>/`，可用 `priority` 控制同层顺序 |
| `include` / `exclude` | 按章节 / 场景 / NPC 过滤 | 显式纳入或排除底座中的章节、场景或 NPC（支持附可选裁剪原因 `reason?`；保留已裁剪实体的 id/name/aliases/kind/reason 元数据，供 `dnd_lookup` 与 `source` 检索明确提示「【本战役已裁剪/移除】」，且被 `exclude` 的重名实体不触发跨本冲突报错） |
| `overrides` | 动机 / 真相 / 场景 / 房间覆写 | 对底座 `truth`、`site`、`room`、`npc` 等作局部或整体覆写 |
| `entities` | `AdaptationEntity[]` | 跨本实体去重与别名映射表（详见下表） |

**`entities` 去重表（`AdaptationEntity`）与多底座归并优先级**：

| 字段 | 必填 | 说明 |
|---|---|---|
| `canonicalId` | ✓ | 合并后的全战役唯一 ID |
| `kind` | ✓ | `'npc' \| 'site' \| 'faction' \| 'lore'` |
| `name` | ✓ | 统一显示名 |
| `aliases` | | 旧名或各底座异名列表；`dnd_lookup`、`findNpc`、`findSite` 搜任一旧 ID 或别名均解析到 `canonicalId` |
| `primaryBook` | | 指定主底座 ID（缺省取 `sources[0].book`）；多底座归并时**以主底座作完整主条目 → 其余底座仅补充 `aliases`、`knows`（按 `fact.id` 去重）、缺失可选字段与 `source` 引用（绝不覆盖主底座已有非空字段）→ `override` 最高优先级覆写**，防止后序底座的过场短条目覆盖详尽设定 |
| `sources` | ✓ | `[{ "book": "<baseId>", "ref": "<原书id或章节定位>" }]`，声明该实体合并自哪些底座条目 |
| `canonNote` | | 一两句 DM 防串味定调；`entityCanonNotesForText` 大小写不敏感匹配 `canonicalId`、`name` 及全部中英文 `aliases`，命中时在 `dnd_lookup(kind="source")` 顶部置顶「【改编覆写优先】」卡片（总预算硬限 600 字，超出截断并提示余项数，避免挤爆 3000 字检索预算） |
| `override` | | 可选结构化覆写字段（优先级最高） |

> **跨本冲突硬拦截**：若多个底座存在同 ID 或同名的 NPC / 场景 / 势力，且既未在 `entities` 显式声明合并也未在 `exclude` 排除，`validateAdventure` 与 `npm run validate:adventures --strict` 会直接报错拦截。

```json
{
  "id": "twin-bells-adapted",
  "name": "双钟改编战役",
  "bases": [
    { "id": "base-a", "label": "原书底座 A", "priority": 1 },
    { "id": "base-b", "dir": "../base-b", "label": "原书底座 B", "priority": 2 }
  ],
  "exclude": {
    "sites": [{ "id": "unused-side-cave", "reason": "本战役裁剪支线洞窟，改由主城线推进" }]
  },
  "entities": [
    {
      "canonicalId": "lord-veil",
      "kind": "npc",
      "name": "维尔领主",
      "aliases": ["幕后使者", "Baron Veil"],
      "primaryBook": "base-a",
      "sources": [
        { "book": "base-a", "ref": "npc-veil" },
        { "book": "base-b", "ref": "baron-v" }
      ],
      "canonNote": "在本改编战役中已脱离原教团，真实目的是夺取古钟封印，不再效忠原书反派。"
    }
  ],
  "overrides": {
    "truth": ["两条线索幕后均为维尔领主在调虎离山。"]
  }
}
```

### 改编文档检索优先级与跨本地图路径

- **检索优先级（`dnd_lookup(kind="source")`）**：按「`adaptation/*.md` 及战役顶层文档 → 各挂载底座（中文/顶层 → `data` → 英文）」顺序检索，单次硬限 3000 字符；自动跳过 `adaptation.json` 与 `prep-queue.json`；当大小写不敏感命中 `entities` 中含 `canonNote` / `override` 的实体（含 `canonicalId`、`name` 与全部中英文 `aliases`）时置顶「【改编覆写优先】」卡片（≤ 600 字预算，超出提示余项），命中已 `exclude` 实体时置顶「【本战役已裁剪/移除】」提醒。
- **跨本地图引用（`baseId:img/...`）**：`site.maps[].image` 与 `room.battlemap.art.image` 支持写 `"base-a:img/castle-player.webp"`，由 `resolveAdventureImagePath(adv, relImage)` 解析并校验路径严禁包含 `..` 越出战役目录或声明底座目录。

### `prep-queue.json`（`PrepQueueFile` / `PrepQueueEntry`）与备团联动

DM 在停团或备团期间调用 `dnd_prepare(action="save", plan=..., unpack_targets=[...], adaptation_notes=...)` 时，引擎除写入团档外，还会通过 `upsertPrepQueueEntry(adventureDir, entry)` 将待精拆队列原子镜像到 `<adventure.dir>/prep-queue.json`：

- **`PrepQueueFile`**：`{ "version": 1, "updatedAt": 1733290000000, "entries": PrepQueueEntry[] }`，不会进入 `dnd_lookup(kind="source")` 检索结果。
- **`PrepQueueEntry` 核心字段**：
  - `campaignKey`（团档 `sessionKey`）与 `adventureId`（战役 id）
  - `unpackTargets`（对应 `dnd_prepare` 的 `unpack_targets`：`string[]`，待精拆的 `outline` 场景 ID 列表）
  - `adaptationNotes?`（对应 `dnd_prepare` 的 `adaptation_notes`：`string`，DM 针对下场队伍等级/剧情分支留下的调难与改编备忘）
  - `partySnapshot?`（可选：`{ averageLevel, partySize, chapter?, currentRoom? }`，辅助 Phase B2 调难）
  - `status?`（`'pending' | 'done'`，供 Phase B2 拆完并 `--strict` 通过后更新为 `'done'`）与 `updatedAt`

## 8. 最小示例

```json
{
  "id": "grey-mine",
  "name": "灰岩矿坑",
  "truth": ["工头被矿坑深处的东西控制了。"],
  "hook": "矿镇的矿工接连失踪。",
  "start": "camp-gate",
  "chapters": [{ "id": "town", "name": "矿镇", "mode": "hub", "goal": "打听矿坑的事", "dmGuide": "让玩家和老矿工聊天。" }],
  "flags": [{ "id": "vault-open", "label": "金库已开" }],
  "sites": [
    { "id": "camp", "name": "矿镇营地", "kind": "hub", "chapter": "town", "entry": "camp-gate",
      "rooms": [
        { "id": "camp-gate", "name": "营地大门", "playerView": "木栅栏围着几顶帐篷。" },
        { "id": "camp-tavern", "name": "酒棚", "playerView": "几张长凳。", "dmNotes": "老矿工在角落喝酒。" }
      ] },
    { "id": "mine", "name": "灰岩矿坑", "entry": "mine-mouth", "knownWhen": { "lead": "mine-map" },
      "rooms": [
        { "id": "mine-mouth", "name": "矿口", "x": 0, "y": 0, "w": 3, "h": 3, "playerView": "矿车倒在铁轨边。", "dmNotes": "",
          "exits": [{ "to": "mine-vault", "label": "铁门", "requires": "vault-open", "lockedText": "铁门锁着" }] },
        { "id": "mine-vault", "name": "金库", "x": 4, "y": 0, "w": 3, "h": 3, "playerView": "矿石箱。", "dmNotes": "50 gp。", "exits": [] }
      ] }
  ],
  "npcs": [
    { "id": "old-miner", "name": "老矿工", "role": "退休矿工", "look": "满脸煤灰的老头", "motive": "找侄子",
      "home": { "room": "camp-tavern" }, "attitude": "friendly",
      "knows": [
        { "id": "mine-rumor", "text": "矿坑在北边山腰上。", "via": "ask", "leads": ["mine-map"] },
        { "id": "vault-word", "text": "铁门口令是「灰岩」。", "via": "persuade", "dc": 13, "set": ["vault-open"] },
        { "id": "miner-limit", "text": "只听见矿坑深处有怪声，没进过金库里面，不知道是谁在背后操纵工头。", "via": "ask" }
      ] }
  ],
  "leads": [{ "id": "mine-map", "text": "矿坑在北边山腰", "points": { "site": "mine" } }],
  "quests": []
}
```

这个示例加载时会打一条警告「场景 mine 只有 1 条线索指向它」——故意留着，让你看看警告长什么样；
真写模组时给关键场景多铺一条线索。完整的可运行示例见 `src/dnd/adventure.test.ts` 里的 `fixture()`。
