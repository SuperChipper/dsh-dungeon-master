---
name: dnd-module-authoring
description: 编写、拆分、改编、校验与维护 dsh-dungeon-master 的 D&D 5e/5R 跑团模组 JSON（adventure.json、sites/*.json、build/ 分片合并、adaptation.json 多底座改编层、outline 大纲占位与 prep-queue.json 按需精拆、玩家版迷雾地图与战斗场地图）。当用户要求写跑团模组、改编或整合多本模组、把本地备团资料/剧本转成可运行模组、按备团队列精拆后续副本、标注地图矩形或排查模组加载错误与警告时加载。
metadata:
  version: "1.1.0"
---

# 跑团模组编写与维护

把原创剧本或本机备团资料写成 `dsh-dungeon-master` 可直接加载的模组 JSON（存放于 `<dnd.root>/adventures/`，默认 `cwd/dnd/adventures/`）。

> **版权与仓库边界**：商业模组（官方冒险、付费 PDF）整理出的文本、图片与 JSON 只放在本机 `<dnd.root>/adventures/`，严禁提交进插件仓库或随包分发。`playerView` 等面向玩家的文本一律用自己的话转述，不要照抄原书朗读框。

## 工作流

> **两条路线按需选用**：
> - **经典原样拆书路线**（单本原创或按原书从头拆全）：直接走 **阶段 A（可选）→ 阶段 B → 阶段 C**。
> - **可选模组改编升级路线**（单本魔改、多本官方模组整合，或大体量模组「先总纲开团、再按队列按需精拆」）：走 **Phase 0（AI DM 改编规划）→ 阶段 A（底座资料只读准备）→ Phase B1（总纲全拆 + 首发区精拆 + 其余 `outline`）→ 阶段 C（`--strict` 验收）→ 跑团期 Phase B2（读 `prep-queue.json` + 团档按需精拆快车道）**。

### Phase 0：AI DM 改编规划（可选改编路线起点）

改编单本或整合多本原书时，**原书目录全程作为只读底座**（绝不写回原书目录内的正文、图片或 `adventure.json`），新战役独立存放于 `<dnd.root>/adventures/<campaignId>/`：

1. **扫底本目录与索引（禁止全书正文硬塞上下文）**：仅读取挂载底本的 `00-索引.md`、`00-图片索引.md`、`译名对照表.md` 及已有 `adventure.json` / `sites/*.json` 概览，摸清章节结构、等级跨度、核心 NPC/势力与可用 `-player.webp` 玩家图。
2. **输出 5 块 `PLAN.md`**（落盘到 `<campaignId>/PLAN.md` 供审阅）：
   - **① 底本挂载与取舍范围**：声明挂载哪些只读底座（`bases`）、保留或裁剪哪些章节/场景/NPC（`include` / `exclude`）。
   - **② 跨本实体去重与主线改编**：列出多底本同名或同 ID 的 NPC、场景、势力合并方案（`entities` 的 `canonicalId`、跨本 `aliases`、`canonNote` 防串味），以及反派动机/幕后真相/剧情覆写（`overrides`）。
   - **③ 战略时钟与势力关系表**：规划战役级 `clocks`（倒计时 `countdown` / 正向进度 `progress` 与 `milestones` 里程碑）及 `factions`（初始好感 `standing`、离散态势 `status` 与分档说明）。
   - **④ 等级曲线、总纲范围与首发精拆区**：确定全战役等级曲线、哪些首发区在 Phase B1 全量精拆（含 `start` 房间），以及其余哪些后期副本先挂 `status: "outline"`（标清 `recommendedLevels` 与 `sourceRef`）。
   - **⑤ 地图复用与自制需求**：列出通过 `baseId:img/...` 跨本复用的底座 `-player.webp` 地图清单、缺图或改地形需矢量/六边形（`grid: "hex"`）重画的区域，以及待宿主拍板的风险点。
3. **逐项与宿主确认**：将 `PLAN.md` 的 5 块结论逐项与宿主核对定案；未经确认不擅自更改主线真相或裁撤关键副本。
4. **落盘 `adaptation.json`**：按确认结果写入 `<campaignId>/adaptation.json`（及可选自由文本设定 `adaptation/*.md`，在 `dnd_lookup(kind="source")` 中优先级最高），字段格式见 [`guide.md`](./guide.md)。

### 阶段 A：整理本地备团目录（长篇模组前置，可选）

改编整本模组时，先把参考资料收进 `<dnd.root>/adventures/<id>/`（加载器只读 `adventure.json` 和 `sites/*.json`，同目录放参考文件互不干扰）：

```text
<id>/text-en/*.md          按章拆分的参考正文 + 00-索引.md
<id>/text-zh/...           中文对照参考（若有缺漏，房间细节以原版为准）
<id>/译名对照表.md          人名、地名、阵营统一译名，写 JSON 时全程照表
<id>/img/*                 原书图片（区分带编号/暗门的 DM 图与干净的玩家版图）+ 00-图片索引.md
<id>/data/*.json           专属怪物、背景等附录数据
```

- **本机私有导出脚本**：若本技能目录下存在 `scripts/README.md`（仅本机自用，已被 `.gitignore` / `.npmignore` 排除），需要拉取或转换离线备团资料时先读取 `scripts/README.md` 完成阶段 A。
- **原书 PDF 与 5e.tools 双源互补**：优先用 5e.tools 结构化 JSON + 官方成对 `-player.webp` 干净玩家图做主骨架（原书 PDF 通常只有带编号/暗门 `S` 的 DM 版地图）；若本机另备新版精装/修订版原书 PDF（哪怕是无文字层的纯扫描 PDF，可用 `uv run --with pymupdf` 低倍率抽页阅图），动笔前先核对三件事：① 修订版勘误（如 2019 合集版对初版检定/遭遇的修正）、② 地图图例标明的真实比例尺（`1 square = 5 / 10 / 20 feet`，绝不凭印象猜）、③ 中文精排书译名。
- **DM 图与玩家图分辨率差陷阱**：官方导出包里同一张图的 DM 版与 `-player.webp` 玩家版**像素尺寸常不相同**（例如 `4050×3000` vs `3375×2500` 或 `1980×2850` vs `3300×4750`）。标注像素前必须先把 DM 参考图等比缩放到玩家版尺寸，再以玩家版原图校准网格原点与每格像素 `cell`，严禁在 DM 图原始分辨率上量完直接写进玩家图。
- **两步分开做**：阶段 A 只管把资料落盘对齐译名，阶段 B 再动手写 `adventure.json`，不要边抓资料边写模组。

### 阶段 B：编写模组 JSON（必读 `./guide.md`）

1. **先读同目录 [`guide.md`](./guide.md)**：核对顶层字段（含 `partySize`、`opening`、`routes`）、场景（`kind: "dungeon" | "hub"`、`maps`）、房间（`exits`、`encounter`、`battlemap`、`triggers`、`variants`）、NPC（`knows` 必填）、线索与任务的精确结构。
2. **按体量选文件结构与协作方式**：
   - **单文件**（小模组、无本地地图图档）：`adventures/<id>.json`。
   - **按场景拆文件**（中型模组）：`adventures/<id>/adventure.json` + `adventures/<id>/sites/*.json`（自动按文件名排序追加进 `sites`）。
   - **`build/` 分片合并 + 主-子 Agent 分章并行**（长篇官模强烈推荐，防止单 Agent 拆到后半本出现上下文污染、译名/ID 漂移或漏项）：
     1. **主 Agent 冻结全局契约**：先写 `build/00-core.json`（顶层元信息、`chapters`、`flags` 白名单、`quests`、`routes`、`milestones`）、`build/merge.mjs` 与 1 页纸 `build/CONTRACT.md`（锁死每章 `siteId` / `roomId` / `npcId` / 出口拓扑 / 统一译名表 / 修订版勘误 / 玩家图网格标定参数 `(origin_x, origin_y, cell)`），并在模组目录外生成一张叠加 `(col, row)` 格号的标尺参考图给地图子 Agent。
     2. **剧情子 Agent（按章隔离，可并行）**：只读本章正文 + `CONTRACT.md` + `guide.md` + 本章涉及的怪物条目，只写独立分片 `build/1x-chX-*.json`（仅含 `sites`/`npcs`/`leads` 等，不碰 `00-core.json` 与地图像素）。
     3. **地图子 Agent（按场景隔离，可并行）**：只读 `CONTRACT.md` + `guide.md` + 网格标尺参考图，只写独立分片 `build/60-maps-chX.json`（`siteMaps`）与 `build/61-battlemaps-chX.json`（`roomBattlemaps`）。文件名前缀 `60-`/`61-` 天然排在剧情分片之后合并，支持多子 Agent 并行且受重名拦截保护。
     4. **主 Agent 合并机审与定点打回**：运行 `node build/merge.mjs` 与 `npm run validate:adventures -- <目录> --id <id> --strict`，并抽检渲染实图；报错或瑕疵只打回对应子 Agent 修复其分片，主 Agent 保持上下文清爽。
   - 最小合并脚本模板：

```js
// adventures/<id>/build/merge.mjs — node build/merge.mjs
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ARRAYS = ['chapters', 'sites', 'npcs', 'leads', 'quests', 'flags', 'milestones', 'truth', 'opening'];
const out = {};

const seenBattlemaps = new Set();
for (const f of readdirSync(here).filter((n) => n.endsWith('.json')).sort()) {
  const part = JSON.parse(readFileSync(join(here, f), 'utf8'));
  for (const [k, v] of Object.entries(part)) {
    if (k === 'addRooms') {
      for (const [siteId, rooms] of Object.entries(v)) {
        const site = out.sites?.find((s) => s.id === siteId);
        if (!site) throw new Error(`${f}: addRooms 指向未定义的场景 ${siteId}`);
        site.rooms.push(...rooms);
      }
    } else if (k === 'siteMaps') {
      for (const [siteId, maps] of Object.entries(v)) {
        const site = out.sites?.find((s) => s.id === siteId);
        if (!site) throw new Error(`${f}: siteMaps 指向未定义的场景 ${siteId}`);
        site.maps = [...(site.maps ?? []), ...maps];
      }
    } else if (k === 'roomBattlemaps') {
      for (const [roomId, bm] of Object.entries(v)) {
        const room = out.sites?.flatMap((s) => s.rooms).find((r) => r.id === roomId);
        if (!room) throw new Error(`${f}: roomBattlemaps 指向不存在的房间 ${roomId}`);
        if (seenBattlemaps.has(roomId)) throw new Error(`${f}: roomBattlemaps 重复定义了房间 ${roomId}`);
        seenBattlemaps.add(roomId);
        room.battlemap ??= bm;
      }
    } else if (ARRAYS.includes(k)) {
      out[k] = [...(out[k] ?? []), ...v];
    } else if (!k.startsWith('_')) {
      out[k] = v;
    }
  }
}

writeFileSync(join(here, '..', 'adventure.json'), JSON.stringify(out, null, 2));
```

3. **战斗场地图比例尺、空间与网格选型（硬规则）**：
   - **比例尺换算**：原书地图标 `1 square = 10 feet` 时，生成 5 尺 `battlemap` 必须 **长宽 ×2**（`art.cell ÷ 2`）；标 `1 square = 20 feet`（如巨型城堡/终战神殿）必须 **长宽 ×4**（`art.cell ÷ 4`），超出 `40×40` 上限时按核心战区切分并在 `dmNotes` 说明外围边界。
   - **防单房鞋盒**：单房支持到 `40×40` 格；遇 `5×5`/`6×6` 小室时，不要紧贴门框死切，应主动把门外主走廊、相邻拐角或连通前厅画进 `outside`（未探邻室涂黑/画墙），保证远程风筝、大体型展开与邻室增援顺畅。
   - **方格 vs 六边形（`"grid": "hex"`）**：探索图（`60-maps.json`）一律沿用原书玩家版地图揭迷雾；战斗图（`61-battlemaps.json`）按场景分流——带官方 5 尺方格底图（`art`）的直角室内地城保持默认 `square`，野外遭遇、天然溶洞、圆形大厅、浮空堡/龙巢或纯矢量无底图房间直接写 `"grid": "hex"`（6 向等距 + 1/3/7/12 格花簇，且免去逐像素标 `art`）。
   - **大体型怪物、忠于原书与单格物件命名**：龙、巨人、食人魔、魔像、绳妖等大型及以上生物务必填写 `size` 与非 5 尺 `reach`（超巨型可补 `footprint`），并确认所在房 `battlemap` 容得下其占地；有官方底图或正文已写清布局的地城/据点房间，**只画原图或正文明确提及的柱子/高差/家具/障碍，严禁凭空脑补多余 `object`**（免得卡死大体型、破坏手绘底图观感或诱发搜刮现编；只有原书无配图的纯野外遭遇可补少量不挡路的自然地形掩体）；`1×1` 单格方格或单格六边形的 `object.name` 尽量写 **2 个汉字短名**（如 `石柱`、`木桌`、`兵架`、`岩坎`），避免带区域编号前缀（如 `10A钟乳石柱` 渲染时会被截成 `10`）。
4. **可选改编路线 · Phase B1（总纲全拆 + 首发区精拆 + 其余副本标 `status: "outline"`）**：
   - **独立目录与只读底座**：所有产物写进 `<dnd.root>/adventures/<campaignId>/`（`adaptation.json`、可选 `adaptation/*.md`、`adventure.json`、`sites/*.json`），严禁修改挂载的原书底座目录。
   - **总纲全拆**：写全顶层 `truth`、`hook`、`opening`、`chapters`、`flags`、`quests`、`leads`、`routes`、`milestones`、`clocks`（战略时钟）、`factions`（势力表）与核心跨章 `npcs`；多底座重名或同 ID 的 NPC/场景/势力必须在 `adaptation.json` 的 `entities` 中显式合并（可用 `primaryBook` 指定主底座以免后序短条目覆盖详尽设定）或 `exclude`（可附 `reason` 说明裁剪原因），并给关键改动实体补 `canonNote` / `override` 防串味。
   - **首发区精拆**：开局 `start` 所在场景及首场必经区按完整规范拆出全部 `rooms`、`exits`、`encounter`、`battlemap`、`triggers` 与 `maps`；引用只读底座玩家图时直接写 `"baseId:img/..."`（如 `"baseA:img/scene-player.webp"`），不要复制大文件，且严禁 `..` 路径逃逸。
   - **其余副本标 `status: "outline"`**：暂不提前细拆后期地城，在 `sites`（或 `sites/<siteId>.json`）保留占位骨架：`status: "outline"`、`entry`（建议固定为 `<siteId>-entry` 或最终真实入口房 id）、`knownWhen`、`summary`、`arrival`、`recommendedLevels: { min, max }`、`sourceRef: { book, chapter, notes }`，可省略 `rooms`（加载器自动合成稳定入口房，校验器免报无房间/战图误警）。

### 阶段 C：交付前自检

1. **结构、空间与像素校验**：在插件仓库根目录运行一键校验脚本（推荐加 `--strict` 把警告视为未通过），确保 **0 错误**，并逐条核查警告（未设来源的 `flag`、发布人 `offers` 漏列任务、指向隐藏场景少于 2 条的 `leads`、不可达房间、怪物漏填大体型 `size`、大体型塞不下/战图过小、缺 `outside`、疑似误用 DM 版地图，以及安装 `sharp` 时的 `site.maps` / `battlemap.art` 像素越界检查；走改编路线时还会硬拦截未声明的跨本重名/同 ID 实体冲突与 `baseId:img/...` 越界路径）：
   ```bash
   npm run validate:adventures -- ../dnd/adventures --id <模组id> --strict
   ```
   长篇模组交付前，主 Agent 还应抽样渲染至少 1 张探索迷雾图、1 张带 `art` 的方格战斗图和 1 张 `hex` 战斗图做肉眼验收，确认网格亚像素对齐、未探暗道/邻室被严密遮黑且单格物件文字不被截成无意义编号。
2. **防剧透、防现编与动态生态复核**：
   - `playerView` 只含进门即见即闻的内容，埋伏预兆、陷阱、暗门一律放 `dmNotes`，暗门出口标 `hidden: true`。
   - `site.maps` 与 `battlemap.art` 只引用无房间号、无「S」暗门标的玩家版地图（校验器会自动报警带 `dm` 字样或同目录存在 `-player` 兄弟图的引用）。
   - 具名反派与可被俘审问的 NPC，`knows` 同时写清「知道什么」和「不知道什么」；头目写成 NPC 时在 `dmNotes` 提醒开战调 `dnd_story action=npc fight=true`（带伤/被俘可加 `hp=<当前值>`）。
   - **动态地下城联动核对**：邻室驻军增援只写在邻室 `encounter`（切勿重复写进当前房 `trigger.spawn` 导致双刷，改在 `dmNotes` 标注轮次提醒与 `dnd_initiative reinforce from_room=...`）；有逃跑、暗道或增援线的房间确保 `battlemap` 画齐对应 `door(to)` 与 `outside`；有智力首领/人质房标清交涉/挟持/逃跑目标房（提示 `dnd_initiative pause / ready`）；涉及黎明机关重置、休息换防或按天倒计时的内容拆进 `site.features` / `dmNotes` 并标注建议的 `dnd_clock` 节奏（或写入顶层 `clocks` / `factions`）；可破坏护盾节点或二阶段 Boss 注明事先征兆与 `dnd_rule`（`while_alive` / `phase_shift`）。
   - 若旧团档已在该房间开过战，改完模组里的 `battlemap` 后提醒 DM 用 `dnd_position action=clear_terrain` 恢复模组预设图。

### Phase B2：跑团期按需精拆快车道（读 `prep-queue.json` + 团档）

开团进入停团备团循环后，DM 会通过 `dnd_prepare(action="save", unpack_targets=[...], adaptation_notes=...)` 把下一场即将踏入的 `outline` 副本写进 `<campaignId>/prep-queue.json`，并在群停团确认末尾提示宿主安排备团精拆。收到宿主指令后按以下 4 步走快车道：

1. **读双真源（严禁手改团档）**：
   - 读 `<dnd.root>/adventures/<campaignId>/prep-queue.json`，获取待精拆的 `siteId` 列表与 DM 备团附注（`adaptation_notes`）；
   - 只读读取对应团档 `dnd/campaigns/<key>.json`（或相关团档），提取：**队伍当前均级 / 最低等级、在场 PC 人数与职业配置、已达成 `flags`、活跃 `clocks` 进度、势力 `factions` 好感与态势**，以及最近 `preparation` 导演笔记。
2. **分级决策（常规调难直出 vs 主线大改先确认）**：
   - **常规调难 / 按原书精拆**：依据目标场景的 `sourceRef` 查阅对应只读底座章节正文，结合当前队伍等级与人数微调遭遇规模、补全 `rooms` / `exits` / `encounter` / `battlemap` / `triggers` / `maps`（优先 `baseId:img/...`）以及衔接已有 `flags` / `clocks` / `factions` 条件后，**直接落盘精拆 `sites/<siteId>.json`**（将 `status` 改为 `"unpacked"` 或省略），并在交付回复中附一份《**调难与改动清单**》（标明原书推荐基准 vs 本桌实装数值、引用/重绘地图情况、联动时钟/势力）。
   - **涉及主线真相、反派动机、核心 NPC 归属或跨章势力格局大改**：**先暂停写盘，向宿主列出改动方案与影响面确认**，获批后再同步更新 `sites/<siteId>.json`、`adaptation.json` 及 `adaptation/*.md`。
3. **稳定 `entry` 无损热替换**：
   - 新精拆的 `sites/<siteId>.json` **推荐沿用原 `outline` 场景的 `entry` 房间 ID**（如 `<siteId>-entry` 或原显式 `entry`）；即便正式精拆更换了 `entry` ID，只要同 `site` 仍在，加载器与 `reconcileAdventureState` 也会自动把旧团档中失效的旧入口房迁移至新 `site.entry`，保障热重载零破坏旧团档里的 `currentRoom`、`revealed` 与 `knownSites`。
   - 若旧房间已在先前场次开过战，避免无故改动其 `battlemap`（确需更新时务必提醒 DM 调 `dnd_position action=clear_terrain`）。
4. **严格校验并标记队列已处理**：
   - 运行 `npm run validate:adventures -- ../dnd/adventures --id <campaignId> --strict` 确认 0 错误与无遗留警告；
   - 验收通过后，更新 `prep-queue.json` 中对应条目的 `status` 为 `"done"`（或移除已完成的 `unpackTargets`），保持 JSON 结构完整。
