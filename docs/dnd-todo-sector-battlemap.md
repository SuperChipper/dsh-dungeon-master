# TODO：D&D 战斗片区联图（`site.sectors`）、未探房自动涂黑与动态战术视口

记录时间：2026-11-29

## 一、背景与解决的问题

目前战斗场地图（`BattleMap`）按**单个房间**独立建模，硬上限为 `40×40` 格（200×200 尺）：
- **日常单房痛点（已通过拆书规范缓解）**：通过「10 尺图 ×2 / 20 尺图 ×4」+「小房间把门外主走廊/前厅包进 `outside`」+「`validate:adventures` 空间与大体型容积巡检」，绝大多数普通地城房间与走廊接敌已足够顺手。
- **单房模型的真正天花板**：
  1. **连环密室/城堡翼区跨房混战**：4–8 间小室与院墙紧密相连，战斗中频繁破门增援、隔门施法或跨室追击时，单房地图不得不靠 `outside` 手工重复画邻室，或者中途切房丢失连续坐标。
  2. **超巨型宏大战场与手机端清晰度矛盾**：原书 `1 格 = 20 尺` 的超大场地展开成 5 尺格很容易达到 `40×40` 甚至 `60×60`；若 `battle-image.ts` 始终把整张大图塞进单张图发到 QQ 群，手机端每个棋子会缩得很小。

---

## 二、《巨龙僭政》（Tyranny of Dragons）专项评估与拉起时机

针对《龙后宝藏（HotDQ）》+《提亚马特崛起（RoT）》两部曲的官方地图尺度实勘：

| 章节 / 核心场景 | 官方原书比例尺 | 5 尺展开特征 | 是否需要本待办 |
|---|---|---|---|
| HotDQ Ch3 龙蛋孵化场（实勘） | `1 格 = 5 尺` | 13 室天然溶洞+营房，溶洞用 `hex`、营房用 `square+art` 包 `outside` 走廊已实测跑通 | 不需要，方案 1 足够 |
| HotDQ Ch5 卡纳斯路驿 | `1 格 = 10 尺` | 院落与多室相连，×2 展开 + `outside` 包走廊即可 | 不阻塞，方案 1 足够 |
| HotDQ Ch6 纳瑞塔城堡（Castle Naerytar） | 地面 `20 尺` / 地牢 `10 尺` | 庭院 + 营房 + 塔楼多处警报、跨院墙混战 | **高收益拉起点 ①** |
| HotDQ Ch7 狩猎小屋 | `1 格 = 5 尺` | 紧凑庄园小室，门厅走廊打包 `outside` 够用 | 可选 |
| HotDQ Ch8 天际城堡（Skyreach Castle） | `1 格 = 20 尺` | 浮空云巨人堡垒上下庭院 + 冰道 + 白龙巢穴 | **高收益拉起点 ②** |
| RoT 冰山龙巢（Oyaviggaton）/ 迪德里乌斯之墓 | `1 格 = 10 尺` | 大尺度洞窟/墓穴 + 成年白龙（巨型），用 `grid: "hex"` + ×2 展开很舒适 | 中收益 |
| RoT 桑索尔之塔（Xonthal's Tower） | 室内 `5 尺` | 树篱迷宫 + 塔层 | 方案 1 足够 |
| RoT 终章 巨龙之井 / 提亚马特神殿 | `1 格 = 20 尺` | 超巨型提亚马特 + 五礼拜堂仪式法师 + 超 40×40 宏大祭坛 | **最高收益拉起点 ③** |

**结论**：
- **拆书前期（HotDQ Ch1–Ch5）无需先做本方案**：优先靠已落地的拆书规范（10/20 尺翻倍、`outside` 打包走廊、野外/龙巢/浮空堡切 `"grid": "hex"`、`validate:adventures` 巡检）推进即可。
- **建议拉起时机**：准备拆写 **HotDQ Ch6 纳瑞塔城堡**、**Ch8 天际城堡** 或 **RoT 提亚马特神殿** 前，优先落地 **阶段 A（动态战术视口 + 60×60 大画布 + 无网格底图叠六边形）**，如需要跨房无缝追打再补 **阶段 B（`site.sectors` 片区联图）**。

---

## 三、分阶段实现方案（100% 兼容现有单房 `battlemap` 与旧存档）

### 阶段 A：动态战术视口裁剪 + 大画布放宽 + Gridless 六边形底图（轻量高性价比）

- [ ] **1. `src/dnd/battle-image.ts` 动态战术视口裁剪**
  - 参考 `battlefield.ts` 字符网格的 `viewport()`：当画布超过阈值（如 `width > 24 || height > 24`）时，自动取**所有可见参战单位占地 + 持续法术区域（`zones`）+ 活跃标记（`marks`）**的外接框，四周各扩 3–4 格（最小保留 14×12 格视口）裁剪出战区渲染。
  - 同时支持方格与六边形（`buildHexBattleSvg`）两种模式；在标题栏注明当前视口坐标范围（如 `视口 x:8-28, y:4-20`），避免整张大图把手机端棋子压成芝麻。
  - 可选提供 `/dnd map full` 或 `dnd_map full=true` 强制输出全图鸟瞰。
- [ ] **2. `src/dnd/terrain.ts` 放宽大场地边长上限**
  - 配合动态视口裁剪，将 `MAX_SIDE` 从 `40` 放宽至 `60`（300×300 尺），直接容纳原书 20 尺格展开后的巨型神殿/庭院，无需硬切半截。
- [ ] **3. 支持无网格底图（Gridless Art）+ 半透明六边形叠层**
  - 为 `BattleArt` 新增可选 `gridless?: true`；当 `grid === 'hex' && art?.gridless === true` 时放行 `parseBattleMap`，在 `renderBattleImage` 中将底图铺在最下层并叠加半透明六边形网格与多格花簇棋子。

### 阶段 B：片区联图（`site.sectors`）+ 未探房间自动迷雾遮罩

- [ ] **1. 模组数据结构扩展（`src/dnd/adventure.ts`、`src/dnd/dungeon.ts`）**
  - `Site` 新增可选字段 `sectors?: BattleSector[]`：
    ```ts
    export interface BattleSector {
      id: string;
      name: string;
      map: BattleMap; // 共享连续坐标系（方格或 hex 均可）
      /** 联图内每个房间对应的逻辑格子矩形，用于判断未探房间遮罩与角色归属房 */
      roomBounds: Record<string, Array<[number, number, number, number]>>;
    }
    ```
  - 探索期（`dnd_move`、触发器、NPC、`revealed`、剧情摘要）完全不变，仍按房间运转。
- [ ] **2. 开战映射与未探房间自动涂黑（`src/dnd/battlefield.ts`、`src/dnd/terrain.ts`）**
  - 房间属于某个 `sector` 且没有手写独立 `room.battlemap` 时，直接绑定该 `sector` 的连续坐标系。
  - 渲染与寻路时动态叠加迷雾遮罩：**凡 `roomBounds` 中未进入 `campaign.revealed` 的房间，自动按 `shade` 涂黑并视为墙体阻挡视线与穿行**（不剧透隔壁布局）。
  - 战斗中角色推门跨过 `door(to)` 或 `dnd_initiative reinforce from_room=<邻室>` 触发时，引擎自动将邻室加入 `revealed`、瞬间揭开迷雾，双方在**同一张联图同一坐标系**下无缝跨房追击、隔门施法与借机。
- [ ] **3. 校验器与拆书指南同步（`src/dnd/adventure.ts`、`scripts/validate-adventures.mjs`、`skills/dnd-module-authoring/`）**
  - 校验 `sector.roomBounds` 的房间均属于本场景且坐标在 `sector.map` 范围内，无重叠越界；更新 `guide.md` 片区联图示例。

---

## 四、日后实现时的单测验收点

- [ ] 现有单房 `battlemap` 存档与模组 100% 行为不变，无视口回归。
- [ ] `48×48` 战场上仅有 6 名单位集中在右下角时，`renderBattleImage` 自动裁出清晰紧凑的局部视口（方格与六边形均正常出图、无坐标错位）。
- [ ] `sector` 联图中未访问邻室自动涂黑且阻断寻路/视线；执行 `reinforce from_room=<邻室>` 后该邻室即时揭雾，增援单位出现在真实连续坐标并可跨门交战。
- [ ] `grid: "hex"` 搭配 `art: { ..., gridless: true }` 通过 `parseBattleMap` 且正常合成底图与六边形叠层。
