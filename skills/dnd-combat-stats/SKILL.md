---
name: dnd-combat-stats
description: >-
  D&D 5e 骰运大数据统计、实战伤害/DPS/承伤账本审计与 Build 理论期望 DPR 计算器。支持从历史会话
  (.jsonl.zstd) 自动提取去重全团 d20 检定、天然1/天然20/区骰率 (≤5) 及二项分布/正态假设检验 p 值，
  统计各 PC 累计输出、单发最高爆发、命中率、重击率、击杀与承伤排行，以及计算任意武器/法术 Build 在普通/优势/劣势/精灵精准、
  GWM (-5/+10)、巨武器战斗、祝福术与至圣斩下的期望 DPR 与临界 AC 曲线，并输出暗色主题数据看板图。
  触发词：骰运、骰子统计、多倒霉、非酋、欧皇、区一样的骰子、天然1比例、DPS统计、伤害统计、输出排行、承伤、期望伤害、DPR、GWM临界AC。
---

# D&D 5e 骰运统计学、实战 DPS 账本与理论 DPR 计算器 (`dnd-combat-stats`)

本 Skill 封装了一套开箱即用的 D&D 5e 数据审计与数学推演脚本（位于 `scripts/dnd_stats.py` 与 `scripts/extract_rolls.mjs`），统一使用工作区根目录的 `uv` Python 环境（`numpy` / `scipy` / `matplotlib`）与 Node 内置 `node:zlib.zstdDecompressSync`。

## 1. 核心子命令与用法

所有临时缓存与生成的 PNG 看板图一律存放在工作区 `tmp/dice-stats/` 下，生成后先用 `read_image` 自检排版无遮挡，再用 `qqbot_send_file` 发送到群聊。
（若通过 npm 包安装在 `dsh-qqbot/skills/dnd-combat-stats`，亦可将下方命令路径替换为 `dsh-qqbot/skills/dnd-combat-stats/scripts/dnd_stats.py`。）

### 子命令 A：`dice`（历史 d20 骰运与非酋/欧皇假设检验）

自动解压 `~/.dsh/sessions/<workspace-slug>` 下所有多帧 `.v4.jsonl.zstd` 会话日志，提取真实执行过的 `dnd_check`、`dnd_initiative`、`dnd_apply`（重掷）、`dnd_move` 与 `dnd_roll`，按 `(callId, text)` 严格去重，并剔除 `【第 x/y 击】` 等多打前缀干扰。

```powershell
uv run python .agents/skills/dnd-combat-stats/scripts/dnd_stats.py dice --actor 卡厄斯 --era all --plot tmp/dice-stats/dice_all.png
```

- **常用参数**：
  - `--actor <角色名>`：左图聚焦绘制指定角色（如 `卡厄斯`、`奇塔露`、`恩佐`、`丛云`、`维斯珀`、`Kriv`、`灰鳍/刻德温`）的 1..20 原始骰面分布直方图；右图对比全队「区骰率（`d20 ≤ 5`，理论 25.0%）」与「天然 1 率（`d20 = 1`，理论 5.0%）」。
  - `--pcs "<角色1,角色2,...>"`：可选，显式覆盖或指定要纳入统计的 PC 名单（默认自动从 `dnd/campaigns/*.json` 读取并合并历史角色别名）。
  - `--era all|toa|tomb`：`all` = 建团以来全部战役；`toa` = 《湮灭之墓》战役；`tomb` = 第五章《九神之墓》（`#R740` 起）。
  - `--since-r <编号>`：只统计指定 `#R` 编号之后的检定（例如复盘单场团）。
  - `--refresh`：强制重新扫描最新的 `.jsonl.zstd` 会话日志更新缓存（刚跑完新团查账时必传）。
  - `--plot <路径>`：输出双栏暗色主题 PNG 统计看板。

- **输出指标解读**：
  - `raw_dice` vs `checks`：原始摇出的每一颗 d20（含优势/劣势双骰、精灵精准三骰与重投骰，严格服从 $U(1..20)$，理论均值 `10.50`，标准差 `5.766`）与最终生效的检定结果。
  - `z_mean` / `p_mean_low`：原始 d20 均值偏离 `10.50` 的 $z$ 分数与单侧正态 $p$ 值（$p < 0.05$ 代表统计学显著偏非）。
  - `p_nat1_high` / `p_le5_high`：精确单侧二项检验 `scipy.stats.binomtest(..., alternative="greater")`，衡量天然 1 率高于 5% 或区骰率高于 25% 的偶然概率。

---

### 子命令 B：`damage`（实战伤害 / DPS / 最高单发爆发 / 命中率 / 承伤排行榜）

从历史 `dnd_check` 与 `dnd_apply` 结算记录中汇总全队每位 PC 的实战输出与承伤数据：

```powershell
uv run python .agents/skills/dnd-combat-stats/scripts/dnd_stats.py damage --era all --plot tmp/dice-stats/damage_all.png
```

- **统计维度**：
  - `total_dmg`：累计造成总伤害（拆分为 `attack_dmg` 武器/法术攻击检定伤害 + `spell_save_dmg` 迫使敌人豁免的法术/能力伤害）。
  - `max_hit`：单次攻击或法术单目标最高爆发记录。
  - `hit_rate` / `crit_rate` / `nat1s`：总攻击次数、命中率、重击率与攻击天然 1 次数。
  - `kills` / `dmg_taken`：击杀数与累计承受伤害。

---

### 子命令 C：`dpr`（Build 理论期望 DPR 与 GWM `-5/+10` 临界 AC 计算器）

精确解析任意伤害骰表达式，结合普通/优势/劣势/精灵精准三骰（Elven Accuracy）的概率质量函数，计算对 AC 10..25 的期望 DPR，并自动给出【巨武器大师 / 神射手 `-5/+10`】的精确收益临界 AC：

```powershell
# 例：开启【神圣武器】持二阶《风暴遗誓》(+11 命中，2d6+4 挥砍 + 1d6 闪电，2打，对比 GWM -5/+10)
uv run python .agents/skills/dnd-combat-stats/scripts/dnd_stats.py dpr --hit 11 --dmg "2d6+4+1d6" --attacks 2 --adv normal --gwm --plot tmp/dice-stats/kaes_dpr.png
```

- **支持参数**：
  - `--hit <整数>`：基础命中加值（不含 GWM 的 `-5`）。
  - `--dmg "<表达式>"`：命中基础伤害表达式（如 `"2d6+4+1d6"`、`"1d8+4"`；重击时所有骰子项自动翻倍，常数项不翻倍）。
  - `--attacks <整数>`：每轮攻击次数（默认 `2`）。
  - `--adv normal|adv|dis|elven`：平掷 / 优势（2d20取高） / 劣势（2d20取低） / 精灵精准（3d20取高）。
  - `--crit-min <18|19|20>`：重击阈值（默认 `20`；如《静默箴言》对半血目标或咒剑诅咒可传 `19`）。
  - `--gwf`：启用【巨武器战斗】风格（骰出 1 或 2 重投一次，自动按精确期望修正单骰均值）。
  - `--bless`：叠加上《祝福术》（命中额外 `+1d4` 四点离散卷积精确计算）。
  - `--smite "<骰子>"`：叠加每击命中附伤或至圣斩骰（如 `--smite "3d8"`，重击同步翻倍）。
  - `--gwm`：同时计算开启 `-5 命中 / +10 伤害` 后的 DPR 曲线，并输出 `gwm_max_favorable_ac`（目标 AC 不超过该值时开 GWM 期望更高）。
  - `--plot <路径>`：绘制 AC 10..25 的期望 DPR 对比折线图与临界 AC 分界线。
