---
name: dnd-module-authoring
description: 编写、拆分、校验与维护 dsh-dungeon-master 的 D&D 5e 跑团模组 JSON（adventure.json、sites/*.json、build/ 分片合并、玩家版迷雾地图与战斗场地图）。当用户要求写跑团模组、把本地备团资料/剧本转成可运行模组、标注地图矩形或排查模组加载错误与警告时加载。
metadata:
  version: "1.0.0"
---

# 跑团模组编写与维护

把原创剧本或本机备团资料写成 `dsh-dungeon-master` 可直接加载的模组 JSON（存放于 `<dnd.root>/adventures/`，默认 `cwd/dnd/adventures/`）。

> **版权与仓库边界**：商业模组（官方冒险、付费 PDF）整理出的文本、图片与 JSON 只放在本机 `<dnd.root>/adventures/`，严禁提交进插件仓库或随包分发。`playerView` 等面向玩家的文本一律用自己的话转述，不要照抄原书朗读框。

## 工作流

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

### 阶段 C：交付前自检

1. **结构、空间与像素校验**：在插件仓库根目录运行一键校验脚本（推荐加 `--strict` 把警告视为未通过），确保 **0 错误**，并逐条核查警告（未设来源的 `flag`、发布人 `offers` 漏列任务、指向隐藏场景少于 2 条的 `leads`、不可达房间、怪物漏填大体型 `size`、大体型塞不下/战图过小、缺 `outside`、疑似误用 DM 版地图，以及安装 `sharp` 时的 `site.maps` / `battlemap.art` 像素越界检查）：
   ```bash
   npm run validate:adventures -- ../dnd/adventures --id <模组id> --strict
   ```
   长篇模组交付前，主 Agent 还应抽样渲染至少 1 张探索迷雾图、1 张带 `art` 的方格战斗图和 1 张 `hex` 战斗图做肉眼验收，确认网格亚像素对齐、未探暗道/邻室被严密遮黑且单格物件文字不被截成无意义编号。
2. **防剧透、防现编与动态生态复核**：
   - `playerView` 只含进门即见即闻的内容，埋伏预兆、陷阱、暗门一律放 `dmNotes`，暗门出口标 `hidden: true`。
   - `site.maps` 与 `battlemap.art` 只引用无房间号、无「S」暗门标的玩家版地图（校验器会自动报警带 `dm` 字样或同目录存在 `-player` 兄弟图的引用）。
   - 具名反派与可被俘审问的 NPC，`knows` 同时写清「知道什么」和「不知道什么」；头目写成 NPC 时在 `dmNotes` 提醒开战调 `dnd_story action=npc fight=true`（带伤/被俘可加 `hp=<当前值>`）。
   - **动态地下城联动核对**：邻室驻军增援只写在邻室 `encounter`（切勿重复写进当前房 `trigger.spawn` 导致双刷，改在 `dmNotes` 标注轮次提醒与 `dnd_initiative reinforce from_room=...`）；有逃跑、暗道或增援线的房间确保 `battlemap` 画齐对应 `door(to)` 与 `outside`；有智力首领/人质房标清交涉/挟持/逃跑目标房（提示 `dnd_initiative pause / ready`）；涉及黎明机关重置、休息换防或按天倒计时的内容拆进 `site.features` / `dmNotes` 并标注建议的 `dnd_clock` 节奏；可破坏护盾节点或二阶段 Boss 注明事先征兆与 `dnd_rule`（`while_alive` / `phase_shift`）。
   - 若旧团档已在该房间开过战，改完模组里的 `battlemap` 后提醒 DM 用 `dnd_position action=clear_terrain` 恢复模组预设图。
