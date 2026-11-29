#!/usr/bin/env python3
"""
D&D 5e 骰运统计学审计、实战伤害/DPS账本与理论 DPR/GWM 期望计算工具
用法:
  uv run python .agents/skills/dnd-combat-stats/scripts/dnd_stats.py dice [--actor 卡厄斯] [--era all|toa|tomb] [--since-r 740] [--include-dream] [--refresh] [--plot tmp/dice-stats/dice.png]
  uv run python .agents/skills/dnd-combat-stats/scripts/dnd_stats.py damage [--era all|toa|tomb] [--since-r 740] [--include-dream] [--refresh] [--plot tmp/dice-stats/damage.png]
  uv run python .agents/skills/dnd-combat-stats/scripts/dnd_stats.py dpr --hit 11 --dmg "2d6+4+1d6" --attacks 2 [--adv normal|adv|dis|elven] [--gwm] [--gwf] [--bless] [--crit-min 20] [--ac 16] [--plot tmp/dice-stats/dpr.png]
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
import numpy as np
from scipy import stats

sys.stdout.reconfigure(encoding="utf-8")

SCRIPT_DIR = Path(__file__).resolve().parent
WORKSPACE_ROOT = Path.cwd()
DEFAULT_CACHE = WORKSPACE_ROOT / "tmp" / "dice-stats" / "dnd_tool_calls.json"

PC_ALIASES = {
    "卡厄斯": "卡厄斯",
    "恩佐": "恩佐",
    "奇塔露": "奇塔露",
    "丛云": "丛云",
    "维斯珀": "维斯珀",
    "Kriv": "Kriv",
    "灰鳍": "灰鳍/刻德温",
    "Tion": "灰鳍/刻德温",
    "刻德温": "灰鳍/刻德温",
    "刻德温 Kodwin": "灰鳍/刻德温",
    "Kodwin": "灰鳍/刻德温",
}
PC_ORDER = ["卡厄斯", "恩佐", "奇塔露", "丛云", "维斯珀", "Kriv", "灰鳍/刻德温"]

TOA_START_MS = 1794140498059
TOMB_START_R = 740
TOMB_START_MS = 1795600000000

DREAM_SESSIONS = {
    "41da0ae1-977d-439b-befa-23617fbb3197",  # 丛云 vs 牢爹 梦境加练
    "ece6a284-9216-438b-b586-cebb0be372cb",  # 演练模式：陶土角斗士copy / 雷霆树绿龙
    "f4b0721f-ac56-4def-a68a-ae7498bbc4e3",  # 演练模式：雷霆树绿龙 (丛云+刻德温)
    "317d6c40-da24-469d-b557-ea417ffd1724",  # 演练模式：雷霆树绿龙 (11级卡厄斯)
    "b507b149-efb6-4357-9368-0085cdda9f0f",  # 演练模式：雷霆树绿龙 (11级卡厄斯)
    "aab4ba8e-6e45-c304-bc47-a27a095e9e68",  # 本地假人测试
    "2bf2558b-7116-48cc-b8da-655637a62884",  # 本地假人测试
    "460c19cd-8c34-45c7-87bc-3e368762f404",  # 本地假人测试
    "d3388955-aa61-4ebe-96ca-aaad8de2d62c",  # 本地假人测试
    "c3612feb-09f3-44ff-83e5-6cd8fb6d3e82",  # 本地假人测试
    "a942313d-92bd-4b62-8271-f8f2d71080d0",  # 本地假人测试
    "b8a7771d-d6d9-4e18-a823-fcd84dc9c35c",  # 本地假人测试
}
DREAM_TARGET_RE = re.compile(r"测试木桩|训练木桩|训练假人|试炼石魔像|陶土角斗士copy|青年绿龙（雷霆树）|牢爹")

D20_TOKEN_RE = re.compile(r"(?:1)?d20(优势|劣势|精灵精准)?\[([0-9,]+)(?:→([0-9]+))?\]")
R_ID_RE = re.compile(r"#R(\d+)\b")


def configure_pcs(custom_pcs: str | None = None) -> None:
    if custom_pcs:
        names = [x.strip() for x in custom_pcs.split(",") if x.strip()]
        if names:
            PC_ALIASES.clear()
            PC_ORDER.clear()
            for n in names:
                PC_ALIASES[n] = n
                PC_ORDER.append(n)
            return
    for rel in ("dnd/campaigns", "dsh-qqbot/dnd/campaigns"):
        camp_dir = WORKSPACE_ROOT / rel
        if not camp_dir.is_dir():
            continue
        for jf in camp_dir.glob("*.json"):
            try:
                data = json.loads(jf.read_text(encoding="utf-8"))
                chars = data.get("characters") or {}
                items = chars.values() if isinstance(chars, dict) else (chars if isinstance(chars, list) else [])
                for ch in items:
                    if isinstance(ch, dict) and ch.get("kind") == "pc":
                        cname = str(ch.get("name") or "").strip()
                        if cname and cname not in PC_ALIASES:
                            PC_ALIASES[cname] = cname
                            if cname not in PC_ORDER:
                                PC_ORDER.append(cname)
            except Exception:
                pass


def ensure_records(cache_path: Path, refresh: bool = False) -> list[dict]:
    if refresh or not cache_path.exists():
        extract_mjs = SCRIPT_DIR / "extract_rolls.mjs"
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["node", str(extract_mjs), "", str(cache_path)], check=True)
    with open(cache_path, "r", encoding="utf-8") as f:
        records = json.load(f)
    deduped = []
    seen = set()
    for r in records:
        raw_cid = r["callId"].split("::", 1)[1] if "::" in r["callId"] else r["callId"]
        key = (raw_cid, r["text"])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(r)
    return deduped


def normalize_actor(raw_name: str) -> str:
    name = raw_name.strip()
    name = re.sub(r"^(?:【[^】]*】\s*)+", "", name).strip()
    name = re.sub(r"^[-•*]+\s*", "", name).strip()
    base = re.sub(r"（.*$", "", name).strip()
    if base in PC_ALIASES:
        return PC_ALIASES[base]
    for k, v in PC_ALIASES.items():
        if base.startswith(k):
            return v
    return "怪物/NPC"


def is_dream_record(r: dict) -> bool:
    if r.get("session") in DREAM_SESSIONS:
        return True
    args = r.get("args") or {}
    if args.get("rehearsal"):
        return True
    text = r.get("text") or ""
    if "【演练还原】" in text:
        return True
    return False


def filter_by_era(items: list[dict], era: str, since_r: int | None, include_dream: bool = False) -> list[dict]:
    out = items
    if not include_dream:
        out = [x for x in out if not is_dream_record(x) and not DREAM_TARGET_RE.search(x.get("line", ""))]
    if era == "toa":
        out = [x for x in out if x["time"] >= TOA_START_MS]
    elif era == "tomb":
        out = [x for x in out if x["time"] >= TOA_START_MS and ((x.get("r_id") is not None and x["r_id"] >= TOMB_START_R) or x["time"] >= TOMB_START_MS)]
    if since_r is not None:
        out = [x for x in out if x.get("r_id") is not None and x["r_id"] >= since_r]
    return out


def parse_d20_rolls(records: list[dict]) -> list[dict]:
    rolls = []
    for r in records:
        text = r["text"]
        tool = r["tool"]
        t_ms = r["time"]
        sess = r.get("session")
        args = r.get("args") or {}
        top_r_match = R_ID_RE.search(text)
        top_r_id = int(top_r_match.group(1)) if top_r_match else None

        if tool == "dnd_roll":
            for line in text.split("\n"):
                line = line.strip()
                m_all = list(D20_TOKEN_RE.finditer(line))
                if not m_all:
                    continue
                actor = "怪物/NPC"
                for k, v in PC_ALIASES.items():
                    if k in line.split("：")[0]:
                        actor = v
                        break
                if "对卡厄斯" in line or "测试" in line:
                    continue
                m0 = m_all[0]
                raw_dice = [int(x) for x in m0.group(2).split(",")]
                kept = int(m0.group(3)) if m0.group(3) else raw_dice[0]
                rolls.append({
                    "session": sess,
                    "args": args,
                    "time": t_ms,
                    "r_id": top_r_id,
                    "actor": actor,
                    "kind": "重投" if "重投" in line else "检定",
                    "mode": m0.group(1) or "普通",
                    "raw_dice": raw_dice,
                    "kept": kept,
                    "line": line,
                })
            continue

        for line in text.split("\n"):
            line = line.strip()
            if not line or "d20" not in line:
                continue
            if line.startswith("•") or line.startswith("[#R") or "近期日志" in line or "落账：" in line:
                continue
            m_all = list(D20_TOKEN_RE.finditer(line))
            if not m_all:
                continue
            line_r_match = R_ID_RE.search(line)
            r_id = int(line_r_match.group(1)) if line_r_match else top_r_id

            if "重掷" in line and "作废" in line and len(m_all) >= 2:
                actor = None
                before_reroll = line.split("重掷")[0].strip()
                if "：" in before_reroll:
                    before_reroll = before_reroll.split("：")[-1].strip()
                if before_reroll:
                    actor = normalize_actor(before_reroll)
                if not actor or actor == "怪物/NPC":
                    for prev in reversed(rolls):
                        if prev["r_id"] == r_id and r_id is not None:
                            actor = prev["actor"]
                            break
                m_new = m_all[-1]
                raw_dice = [int(x) for x in m_new.group(2).split(",")]
                kept = int(m_new.group(3)) if m_new.group(3) else raw_dice[0]
                rolls.append({
                    "session": sess,
                    "args": args,
                    "time": t_ms,
                    "r_id": r_id,
                    "actor": actor or "怪物/NPC",
                    "kind": "重投",
                    "mode": m_new.group(1) or "普通",
                    "raw_dice": raw_dice,
                    "kept": kept,
                    "line": line,
                })
                continue

            init_m = re.match(r"^(?:\d+\.\s*|加入战斗：)([^d]+?)\s+d20", line)
            if init_m:
                actor = normalize_actor(init_m.group(1))
                m0 = m_all[0]
                raw_dice = [int(x) for x in m0.group(2).split(",")]
                kept = int(m0.group(3)) if m0.group(3) else raw_dice[0]
                rolls.append({
                    "session": sess,
                    "args": args,
                    "time": t_ms,
                    "r_id": r_id,
                    "actor": actor,
                    "kind": "先攻",
                    "mode": m0.group(1) or "普通",
                    "raw_dice": raw_dice,
                    "kept": kept,
                    "line": line,
                })
                continue

            sub_m = re.match(r"^-\s+([^d]+?)\s+d20", line)
            if sub_m:
                actor = normalize_actor(sub_m.group(1))
                m0 = m_all[0]
                raw_dice = [int(x) for x in m0.group(2).split(",")]
                kept = int(m0.group(3)) if m0.group(3) else raw_dice[0]
                rolls.append({
                    "session": sess,
                    "args": args,
                    "time": t_ms,
                    "r_id": r_id,
                    "actor": actor,
                    "kind": "豁免",
                    "mode": m0.group(1) or "普通",
                    "raw_dice": raw_dice,
                    "kept": kept,
                    "line": line,
                })
                continue

            if "：" in line:
                left = line.split("：", 1)[0].strip()
                if "攻击" in left:
                    actor_raw = left.split("攻击", 1)[0].strip()
                    kind = "攻击"
                elif "豁免" in left:
                    actor_raw = re.sub(r"\s+\S*豁免.*$", "", left).strip()
                    kind = "豁免"
                elif "检定" in left or "先攻" in left:
                    actor_raw = re.sub(r"\s+\S*(?:检定|先攻).*$", "", left).strip()
                    kind = "检定"
                else:
                    actor_raw = left.split()[0] if left.split() else left
                    kind = "其他"
                actor = normalize_actor(actor_raw)
                m0 = m_all[0]
                raw_dice = [int(x) for x in m0.group(2).split(",")]
                kept = int(m0.group(3)) if m0.group(3) else raw_dice[0]
                rolls.append({
                    "session": sess,
                    "args": args,
                    "time": t_ms,
                    "r_id": r_id,
                    "actor": actor,
                    "kind": kind,
                    "mode": m0.group(1) or "普通",
                    "raw_dice": raw_dice,
                    "kept": kept,
                    "line": line,
                })
    return rolls


def summarize_actor_dice(name: str, items: list[dict]) -> dict:
    kept = np.array([x["kept"] for x in items])
    raw = np.array([d for x in items for d in x["raw_dice"]])
    n_k, n_r = len(kept), len(raw)
    sigma = np.sqrt(399.0 / 12.0)
    raw_mean = float(raw.mean())
    z_mean = (raw_mean - 10.5) / (sigma / np.sqrt(n_r))
    raw_nat1 = int(np.sum(raw == 1))
    raw_nat20 = int(np.sum(raw == 20))
    raw_le5 = int(np.sum(raw <= 5))
    raw_le8 = int(np.sum(raw <= 8))

    return {
        "name": name,
        "checks": n_k,
        "raw_dice": n_r,
        "raw_mean": round(raw_mean, 2),
        "kept_mean": round(float(kept.mean()), 2),
        "raw_nat1": f"{raw_nat1}/{n_r} ({raw_nat1/n_r*100:.1f}%)",
        "kept_nat1": f"{int(np.sum(kept == 1))}/{n_k} ({np.sum(kept == 1)/n_k*100:.1f}%)",
        "raw_nat20": f"{raw_nat20}/{n_r} ({raw_nat20/n_r*100:.1f}%)",
        "kept_nat20": f"{int(np.sum(kept == 20))}/{n_k} ({np.sum(kept == 20)/n_k*100:.1f}%)",
        "raw_le5": f"{raw_le5}/{n_r} ({raw_le5/n_r*100:.1f}%)",
        "kept_le5": f"{int(np.sum(kept <= 5))}/{n_k} ({np.sum(kept <= 5)/n_k*100:.1f}%)",
        "raw_le8": f"{raw_le8}/{n_r} ({raw_le8/n_r*100:.1f}%)",
        "z_mean": round(float(z_mean), 2),
        "p_mean_low": round(float(stats.norm.cdf(z_mean)), 4),
        "p_nat1_high": round(float(stats.binomtest(raw_nat1, n_r, 0.05, alternative="greater").pvalue), 4),
        "p_le5_high": round(float(stats.binomtest(raw_le5, n_r, 0.25, alternative="greater").pvalue), 4),
    }


def parse_combat_damage(records: list[dict], era: str, since_r: int | None, include_dream: bool = False) -> list[dict]:
    filtered = filter_by_era(records, era, since_r, include_dream=include_dream)
    stats_map = {
        pc: {
            "attacks": 0,
            "hits": 0,
            "crits": 0,
            "nat1s": 0,
            "attack_dmg": 0,
            "rider_smite_dmg": 0,
            "spell_save_dmg": 0,
            "max_hit": 0,
            "max_hit_desc": "",
            "kills": 0,
            "dmg_taken": 0,
        }
        for pc in PC_ORDER
    }

    for r in filtered:
        if r["tool"] not in ("dnd_check", "dnd_apply"):
            continue
        text = r["text"]
        args = r.get("args") or {}
        caster_pc = normalize_actor(str(args.get("character", ""))) if args.get("character") else None
        lines = [l.strip() for l in text.split("\n") if l.strip()]

        cur_attacker = None
        cur_target = None
        cur_hit_dmg = 0
        cur_hit_desc = ""
        killed_in_call = set()

        def flush_hit():
            nonlocal cur_hit_dmg, cur_hit_desc
            if cur_attacker in stats_map and cur_hit_dmg > stats_map[cur_attacker]["max_hit"]:
                stats_map[cur_attacker]["max_hit"] = cur_hit_dmg
                stats_map[cur_attacker]["max_hit_desc"] = cur_hit_desc
            cur_hit_dmg = 0
            cur_hit_desc = ""

        for line in lines:
            if line.startswith("•") or line.startswith("[#R") or "近期日志" in line:
                continue

            if "：" in line and "d20" in line and "攻击" in line.split("：", 1)[0]:
                flush_hit()
                left = line.split("：", 1)[0]
                atk_name = normalize_actor(left.split("攻击", 1)[0])
                tgt_raw = left.split("攻击", 1)[1].strip()
                if not include_dream and DREAM_TARGET_RE.search(tgt_raw):
                    cur_attacker = None
                    cur_target = None
                    continue
                cur_attacker = atk_name
                cur_target = tgt_raw
                if atk_name in stats_map:
                    stats_map[atk_name]["attacks"] += 1
                    if "天然 1" in line:
                        stats_map[atk_name]["nat1s"] += 1
                    if "→ 重击" in line or "自动重击" in line:
                        stats_map[atk_name]["hits"] += 1
                        stats_map[atk_name]["crits"] += 1
                    elif "→ 命中" in line:
                        stats_map[atk_name]["hits"] += 1
                    if "伤害" in line and "还没扣" not in line:
                        dmg_sum = sum(int(m.group(1)) for m in re.finditer(r"=\s*(\d+)", line.split("伤害", 1)[1]))
                        if dmg_sum > 0:
                            stats_map[atk_name]["attack_dmg"] += dmg_sum
                            cur_hit_dmg += dmg_sum
                            cur_hit_desc = f"{atk_name}->{tgt_raw}: {dmg_sum}"
                continue

            if line.startswith("伤害") and "还没扣" not in line and cur_attacker in stats_map:
                dmg_sum = sum(int(m.group(1)) for m in re.finditer(r"=\s*(\d+)", line))
                if dmg_sum > 0:
                    stats_map[cur_attacker]["attack_dmg"] += dmg_sum
                    cur_hit_dmg += dmg_sum
                    cur_hit_desc = f"{cur_attacker}->{cur_target}: {line}"
                continue

            if (line.startswith("附伤") or line.startswith("至圣斩")) and "还没扣" not in line:
                actor = cur_attacker if cur_attacker in stats_map else (caster_pc if caster_pc in stats_map else None)
                if actor:
                    if not include_dream and cur_target and DREAM_TARGET_RE.search(cur_target):
                        continue
                    m = re.search(r"=\s*(\d+)", line)
                    if m:
                        d_val = int(m.group(1))
                        stats_map[actor]["rider_smite_dmg"] += d_val
                        cur_hit_dmg += d_val
                        cur_hit_desc += f" + {line.split('；')[0]}"
                continue

            settle_m = re.match(r"^([^→\n]+)→([^落\n]+)\s*落账：受\s+(\d+)", line)
            if settle_m:
                flush_hit()
                atk = normalize_actor(settle_m.group(1))
                tgt_raw = settle_m.group(2).strip()
                d_val = int(settle_m.group(3))
                if not include_dream and (DREAM_TARGET_RE.search(tgt_raw) or DREAM_TARGET_RE.search(settle_m.group(1))):
                    continue
                if atk in stats_map and normalize_actor(tgt_raw) != atk:
                    stats_map[atk]["attack_dmg"] += d_val
                    if d_val > stats_map[atk]["max_hit"]:
                        stats_map[atk]["max_hit"] = d_val
                        stats_map[atk]["max_hit_desc"] = line
                vic = normalize_actor(tgt_raw)
                if vic in stats_map:
                    stats_map[vic]["dmg_taken"] += d_val
                continue

            save_dmg_m = re.match(r"^-\s+([^d]+?)\s+d20.*→.*受\s+(\d+)", line)
            if save_dmg_m:
                flush_hit()
                vic_raw = save_dmg_m.group(1).strip()
                victim = normalize_actor(vic_raw)
                dmg_val = int(save_dmg_m.group(2))
                if not include_dream and DREAM_TARGET_RE.search(vic_raw):
                    continue
                if caster_pc in stats_map and victim != caster_pc:
                    stats_map[caster_pc]["spell_save_dmg"] += dmg_val
                    if dmg_val > stats_map[caster_pc]["max_hit"]:
                        stats_map[caster_pc]["max_hit"] = dmg_val
                        stats_map[caster_pc]["max_hit_desc"] = f"法术豁免伤 {dmg_val} ({line[:55]})"
                if victim in stats_map:
                    stats_map[victim]["dmg_taken"] += dmg_val
                if ("死亡" in line or "死了" in line) and "死亡豁免" not in line:
                    if caster_pc in stats_map and vic_raw not in killed_in_call:
                        stats_map[caster_pc]["kills"] += 1
                        killed_in_call.add(vic_raw)
                continue

            hp_m = re.match(r"^(\S+(?:\s+\S+)?)\s+HP\s+(\d+)→(\d+)/(\d+)", line)
            if hp_m:
                who_raw = hp_m.group(1).strip()
                who = normalize_actor(who_raw)
                if not include_dream and DREAM_TARGET_RE.search(who_raw):
                    continue
                hp_before, hp_after = int(hp_m.group(2)), int(hp_m.group(3))
                delta = max(0, hp_before - hp_after)
                if who in stats_map and delta > 0:
                    stats_map[who]["dmg_taken"] += delta
                if ("死亡" in line or "死了" in line) and "死亡豁免" not in line:
                    actor = cur_attacker if cur_attacker in stats_map else (caster_pc if caster_pc in stats_map else None)
                    if actor and who == "怪物/NPC" and who_raw not in killed_in_call:
                        stats_map[actor]["kills"] += 1
                        killed_in_call.add(who_raw)
                continue

            # ToA wound-word monster death line without HP numbers: "<怪物名> 死了，死亡"
            if not line.startswith("【") and ("死了，死亡" in line or line.endswith("死了") or line.endswith("，死亡")) and "死亡豁免" not in line:
                dead_raw = line.split(" 死了")[0].split("，死亡")[0].strip()
                if not include_dream and DREAM_TARGET_RE.search(dead_raw):
                    continue
                actor = cur_attacker if cur_attacker in stats_map else (caster_pc if caster_pc in stats_map else None)
                if actor and normalize_actor(dead_raw) == "怪物/NPC" and dead_raw not in killed_in_call:
                    stats_map[actor]["kills"] += 1
                    killed_in_call.add(dead_raw)

        flush_hit()

    out = []
    for pc in PC_ORDER:
        s = stats_map[pc]
        atk_total = s["attack_dmg"] + s["rider_smite_dmg"]
        total_dmg = atk_total + s["spell_save_dmg"]
        if s["attacks"] == 0 and total_dmg == 0 and s["dmg_taken"] == 0:
            continue
        hit_rate = (s["hits"] / s["attacks"] * 100.0) if s["attacks"] > 0 else 0.0
        crit_rate = (s["crits"] / s["attacks"] * 100.0) if s["attacks"] > 0 else 0.0
        out.append({
            "name": pc,
            "total_dmg": total_dmg,
            "attack_dmg": atk_total,
            "base_attack_dmg": s["attack_dmg"],
            "rider_smite_dmg": s["rider_smite_dmg"],
            "spell_save_dmg": s["spell_save_dmg"],
            "attacks": s["attacks"],
            "hits": s["hits"],
            "hit_rate": f"{hit_rate:.1f}%",
            "crits": s["crits"],
            "crit_rate": f"{crit_rate:.1f}%",
            "nat1s": s["nat1s"],
            "max_hit": s["max_hit"],
            "max_hit_desc": s["max_hit_desc"],
            "kills": s["kills"],
            "dmg_taken": s["dmg_taken"],
        })
    out.sort(key=lambda x: x["total_dmg"], reverse=True)
    return out


def parse_dice_expr(expr: str, gwf: bool = False) -> tuple[float, float]:
    dice_mean = 0.0
    flat_mod = 0.0
    tokens = re.findall(r"[+-]?\s*(?:\d+d\d+|\d+)", expr.replace(" ", ""))
    for tok in tokens:
        sign = -1.0 if tok.startswith("-") else 1.0
        clean = tok.lstrip("+-")
        if "d" in clean:
            cnt_s, faces_s = clean.split("d", 1)
            cnt, faces = int(cnt_s), int(faces_s)
            die_ev = (faces + 1) / 2.0
            if gwf and faces >= 3:
                die_ev = ((faces + 1) / 2.0) + (faces - 1.0) / faces
            dice_mean += sign * cnt * die_ev
        else:
            flat_mod += sign * int(clean)
    return dice_mean, flat_mod


def compute_dpr_for_ac(
    ac: int,
    hit_bonus: int,
    dmg_expr: str,
    attacks: int = 2,
    adv: str = "normal",
    crit_min: int = 20,
    gwf: bool = False,
    bless: bool = False,
    smite_expr: str = "",
) -> dict:
    dice_ev, flat_ev = parse_dice_expr(dmg_expr, gwf=gwf)
    smite_ev, _ = parse_dice_expr(smite_expr, gwf=False) if smite_expr else (0.0, 0.0)

    p_face = np.zeros(21)
    for r in range(1, 21):
        if adv == "normal":
            p_face[r] = 1.0 / 20.0
        elif adv == "adv":
            p_face[r] = (r**2 - (r - 1) ** 2) / 400.0
        elif adv == "dis":
            p_face[r] = ((21 - r) ** 2 - (20 - r) ** 2) / 400.0
        elif adv == "elven":
            p_face[r] = (r**3 - (r - 1) ** 3) / 8000.0

    bless_dist = [(b, 0.25) for b in (1, 2, 3, 4)] if bless else [(0, 1.0)]

    p_hit_noncrit = 0.0
    p_crit = 0.0
    for r in range(1, 21):
        if r == 1:
            continue
        if r >= crit_min or r == 20:
            p_crit += p_face[r]
        else:
            for b_val, b_prob in bless_dist:
                if r + hit_bonus + b_val >= ac:
                    p_hit_noncrit += p_face[r] * b_prob

    p_total_hit = p_hit_noncrit + p_crit
    normal_hit_dmg = dice_ev + flat_ev + smite_ev
    crit_hit_dmg = 2.0 * (dice_ev + smite_ev) + flat_ev
    dpr_one = p_hit_noncrit * normal_hit_dmg + p_crit * crit_hit_dmg
    dpr_total = attacks * dpr_one

    return {
        "ac": ac,
        "hit_chance": round(p_total_hit * 100.0, 2),
        "crit_chance": round(p_crit * 100.0, 2),
        "normal_hit_dmg": round(normal_hit_dmg, 2),
        "crit_hit_dmg": round(crit_hit_dmg, 2),
        "dpr_per_attack": round(dpr_one, 2),
        "dpr_total": round(dpr_total, 2),
    }


def main():
    parser = argparse.ArgumentParser(description="D&D 5e Dice & DPR Analytics CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_dice = sub.add_parser("dice", help="Analyze historical d20 dice rolls")
    p_dice.add_argument("--actor", default="卡厄斯", help="Focus actor for histogram")
    p_dice.add_argument("--pcs", default=None, help="Comma-separated PC names override")
    p_dice.add_argument("--era", choices=["all", "toa", "tomb"], default="all")
    p_dice.add_argument("--since-r", type=int, default=None)
    p_dice.add_argument("--include-dream", action="store_true", help="Include dream/rehearsal/test dummy fights")
    p_dice.add_argument("--refresh", action="store_true")
    p_dice.add_argument("--plot", default=None, help="Output PNG path")

    p_dmg = sub.add_parser("damage", help="Analyze historical combat damage & hit rates")
    p_dmg.add_argument("--pcs", default=None, help="Comma-separated PC names override")
    p_dmg.add_argument("--era", choices=["all", "toa", "tomb"], default="all")
    p_dmg.add_argument("--since-r", type=int, default=None)
    p_dmg.add_argument("--include-dream", action="store_true", help="Include dream/rehearsal/test dummy fights")
    p_dmg.add_argument("--refresh", action="store_true")
    p_dmg.add_argument("--plot", default=None, help="Output PNG path")

    p_dpr = sub.add_parser("dpr", help="Calculate theoretical DPR and GWM break-even AC")
    p_dpr.add_argument("--hit", type=int, required=True, help="Attack bonus (e.g. 11)")
    p_dpr.add_argument("--dmg", required=True, help="Damage expression (e.g. '2d6+4+1d6')")
    p_dpr.add_argument("--attacks", type=int, default=2)
    p_dpr.add_argument("--ac", type=int, default=16)
    p_dpr.add_argument("--adv", choices=["normal", "adv", "dis", "elven"], default="normal")
    p_dpr.add_argument("--crit-min", type=int, default=20)
    p_dpr.add_argument("--gwf", action="store_true", help="Great Weapon Fighting (reroll 1-2)")
    p_dpr.add_argument("--gwm", action="store_true", help="Compare with GWM (-5/+10)")
    p_dpr.add_argument("--bless", action="store_true", help="Include Bless (+1d4 to hit)")
    p_dpr.add_argument("--smite", default="", help="Extra dice on hit (e.g. '3d8')")
    p_dpr.add_argument("--plot", default=None, help="Output PNG path")

    args = parser.parse_args()

    if args.cmd in ("dice", "damage"):
        configure_pcs(getattr(args, "pcs", None))

    if args.cmd == "dice":
        records = ensure_records(DEFAULT_CACHE, refresh=args.refresh)
        all_rolls = parse_d20_rolls(records)
        rolls = filter_by_era(all_rolls, args.era, args.since_r, include_dream=args.include_dream)
        summary = []
        for actor in PC_ORDER + ["怪物/NPC"]:
            sub_items = [x for x in rolls if x["actor"] == actor]
            if sub_items:
                summary.append(summarize_actor_dice(actor, sub_items))
        print(json.dumps({"era": args.era, "include_dream": args.include_dream, "total_events": len(rolls), "summary": summary}, ensure_ascii=False, indent=2))
        if args.plot:
            import matplotlib
            import matplotlib.pyplot as plt
            matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
            matplotlib.rcParams["axes.unicode_minus"] = False

            focus = [x for x in rolls if x["actor"] == args.actor]
            raw_focus = [d for x in focus for d in x["raw_dice"]]
            fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(15, 6.2), dpi=160)
            fig.patch.set_facecolor("#161822")
            ax1.set_facecolor("#1e2130")
            counts = [raw_focus.count(i) for i in range(1, 21)]
            exp = len(raw_focus) / 20.0 if raw_focus else 0
            cols = ["#ff4d6d" if i == 1 else ("#ff9e00" if i <= 5 else ("#4cc9f0" if i == 20 else "#7b8cde")) for i in range(1, 21)]
            bars = ax1.bar(range(1, 21), counts, color=cols, width=0.75)
            ax1.axhline(exp, color="#f72585", linestyle="--", linewidth=1.5, label=f"理论期望 ({exp:.1f}次 / 5.0%)")
            for b, c in zip(bars, counts):
                ax1.text(b.get_x() + b.get_width()/2, c + 0.3, str(c), ha="center", va="bottom", color="#e0e4f0", fontsize=9, fontweight="bold")
            ax1.set_xticks(range(1, 21))
            ax1.set_xticklabels([str(i) for i in range(1, 21)], color="#e0e4f0")
            ax1.tick_params(axis="y", colors="#a0a8c0")
            mean_val = float(np.mean(raw_focus)) if raw_focus else 0.0
            ax1.set_title(f"{args.actor} d20 点数分布 (共 {len(raw_focus)} 颗｜均值 {mean_val:.2f})", color="#ffffff", fontsize=13, fontweight="bold")
            ax1.legend(facecolor="#25293c", edgecolor="#3b4262", labelcolor="#ffffff")

            ax2.set_facecolor("#1e2130")
            pc_summaries = [s for s in summary if s["name"] != "怪物/NPC"]
            names = [s["name"] for s in pc_summaries]
            le5s = [float(s["raw_le5"].split("(")[1].rstrip("%)")) for s in pc_summaries]
            nat1s = [float(s["raw_nat1"].split("(")[1].rstrip("%)")) for s in pc_summaries]
            y = np.arange(len(names))
            h = 0.36
            b1 = ax2.barh(y + h/2, le5s, height=h, color="#ff9e00", label="区骰率 (≤5，理论25%)")
            b2 = ax2.barh(y - h/2, nat1s, height=h, color="#ff4d6d", label="天然1率 (=1，理论5%)")
            for bar, v, s in zip(b1, le5s, pc_summaries):
                ax2.text(v + 0.4, bar.get_y() + bar.get_height()/2, f"{v:.1f}% (均值{s['raw_mean']:.2f})", va="center", color="#ffd166", fontsize=9, fontweight="bold")
            for bar, v in zip(b2, nat1s):
                ax2.text(v + 0.4, bar.get_y() + bar.get_height()/2, f"{v:.1f}%", va="center", color="#ff758f", fontsize=9, fontweight="bold")
            ax2.set_yticks(y)
            ax2.set_yticklabels(names, color="#e0e4f0", fontweight="bold")
            ax2.set_xlim(0, max(le5s + [35]) + 12)
            ax2.tick_params(axis="x", colors="#a0a8c0")
            ax2.set_title("全队「区骰率 (≤5)」与「天然 1 率」排行", color="#ffffff", fontsize=13, fontweight="bold")
            ax2.legend(facecolor="#25293c", edgecolor="#3b4262", labelcolor="#ffffff", loc="upper right")
            plt.tight_layout()
            Path(args.plot).parent.mkdir(parents=True, exist_ok=True)
            plt.savefig(args.plot, dpi=160)

    elif args.cmd == "damage":
        records = ensure_records(DEFAULT_CACHE, refresh=args.refresh)
        dmg_summary = parse_combat_damage(records, args.era, args.since_r, include_dream=args.include_dream)
        print(json.dumps({"era": args.era, "include_dream": args.include_dream, "leaderboard": dmg_summary}, ensure_ascii=False, indent=2))
        if args.plot:
            import matplotlib
            import matplotlib.pyplot as plt
            matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
            matplotlib.rcParams["axes.unicode_minus"] = False

            fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(15, 6.0), dpi=160)
            fig.patch.set_facecolor("#161822")
            ax1.set_facecolor("#1e2130")
            names = [x["name"] for x in reversed(dmg_summary)]
            base_d = [x["base_attack_dmg"] for x in reversed(dmg_summary)]
            rider_d = [x["rider_smite_dmg"] for x in reversed(dmg_summary)]
            spl_d = [x["spell_save_dmg"] for x in reversed(dmg_summary)]
            left_spl = [b + r for b, r in zip(base_d, rider_d)]
            y = np.arange(len(names))
            ax1.barh(y, base_d, color="#4cc9f0", label="武器/攻击基础伤害")
            ax1.barh(y, rider_d, left=base_d, color="#7209b7", label="至圣斩/偷袭/印记/专武附伤")
            ax1.barh(y, spl_d, left=left_spl, color="#f72585", label="法术豁免伤害")
            for i, x in enumerate(reversed(dmg_summary)):
                ax1.text(x["total_dmg"] + 15, i, f"{x['total_dmg']} (最高单发 {x['max_hit']}｜{x['kills']}杀)", va="center", color="#ffffff", fontsize=9, fontweight="bold")
            ax1.set_yticks(y)
            ax1.set_yticklabels(names, color="#e0e4f0", fontweight="bold")
            ax1.set_xlim(0, max([x["total_dmg"] for x in dmg_summary] + [100]) * 1.34 + 50)
            ax1.tick_params(axis="x", colors="#a0a8c0")
            title_tag = "（已剔除梦境/演练/木桩）" if not args.include_dream else "（含梦境/演练）"
            ax1.set_title(f"全队主线实战总伤害与单发最高爆发{title_tag}", color="#ffffff", fontsize=12.5, fontweight="bold")
            ax1.legend(facecolor="#25293c", edgecolor="#3b4262", labelcolor="#ffffff", loc="lower right")

            ax2.set_facecolor("#1e2130")
            hit_rates = [float(x["hit_rate"].rstrip("%")) for x in reversed(dmg_summary)]
            crit_rates = [float(x["crit_rate"].rstrip("%")) for x in reversed(dmg_summary)]
            h = 0.36
            b1 = ax2.barh(y + h/2, hit_rates, height=h, color="#06d6a0", label="攻击命中率 (%)")
            b2 = ax2.barh(y - h/2, crit_rates, height=h, color="#ffd166", label="攻击重击率 (%)")
            for bar, v, x in zip(b1, hit_rates, reversed(dmg_summary)):
                ax2.text(v + 0.8, bar.get_y() + bar.get_height()/2, f"{v:.1f}% ({x['hits']}/{x['attacks']})", va="center", color="#06d6a0", fontsize=9, fontweight="bold")
            for bar, v in zip(b2, crit_rates):
                ax2.text(v + 0.8, bar.get_y() + bar.get_height()/2, f"{v:.1f}%", va="center", color="#ffd166", fontsize=9, fontweight="bold")
            ax2.set_yticks(y)
            ax2.set_yticklabels(names, color="#e0e4f0", fontweight="bold")
            ax2.set_xlim(0, 108)
            ax2.tick_params(axis="x", colors="#a0a8c0")
            ax2.set_title("全队主线攻击命中率与重击率对比", color="#ffffff", fontsize=12.5, fontweight="bold")
            ax2.legend(facecolor="#25293c", edgecolor="#3b4262", labelcolor="#ffffff", loc="lower right")
            plt.tight_layout()
            Path(args.plot).parent.mkdir(parents=True, exist_ok=True)
            plt.savefig(args.plot, dpi=160)

    elif args.cmd == "dpr":
        acs = list(range(10, 26))
        base_curve = [
            compute_dpr_for_ac(ac, args.hit, args.dmg, args.attacks, args.adv, args.crit_min, args.gwf, args.bless, args.smite)
            for ac in acs
        ]
        target_row = next((r for r in base_curve if r["ac"] == args.ac), base_curve[0])
        result = {"target_ac": args.ac, "base_at_ac": target_row, "curve": base_curve}

        if args.gwm:
            gwm_curve = [
                compute_dpr_for_ac(ac, args.hit - 5, f"{args.dmg}+10", args.attacks, args.adv, args.crit_min, args.gwf, args.bless, args.smite)
                for ac in acs
            ]
            target_gwm = next((r for r in gwm_curve if r["ac"] == args.ac), gwm_curve[0])
            breakeven_acs = [b["ac"] for b, g in zip(base_curve, gwm_curve) if g["dpr_total"] >= b["dpr_total"]]
            result["gwm_at_ac"] = target_gwm
            result["gwm_max_favorable_ac"] = max(breakeven_acs) if breakeven_acs else None
            result["gwm_curve"] = gwm_curve

        print(json.dumps(result, ensure_ascii=False, indent=2))
        if args.plot:
            import matplotlib
            import matplotlib.pyplot as plt
            matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
            matplotlib.rcParams["axes.unicode_minus"] = False

            fig, ax = plt.subplots(figsize=(10, 5.5), dpi=160)
            fig.patch.set_facecolor("#161822")
            ax.set_facecolor("#1e2130")
            ax.plot(acs, [r["dpr_total"] for r in base_curve], marker="o", linewidth=2.2, color="#4cc9f0", label=f"常规攻击 (+{args.hit} / {args.dmg})")
            if args.gwm:
                ax.plot(acs, [r["dpr_total"] for r in result["gwm_curve"]], marker="s", linewidth=2.2, color="#f72585", label=f"GWM -5/+10 (+{args.hit-5} / {args.dmg}+10)")
                if result["gwm_max_favorable_ac"]:
                    ax.axvline(result["gwm_max_favorable_ac"], color="#ffd166", linestyle="--", label=f"GWM 收益临界 AC ≤ {result['gwm_max_favorable_ac']}")
            ax.set_xticks(acs)
            ax.tick_params(colors="#e0e4f0")
            ax.set_xlabel("目标护甲等级 (AC)", color="#c5cbe3")
            ax.set_ylabel(f"每轮期望总伤害 DPR ({args.attacks}打)", color="#c5cbe3")
            ax.set_title(f"D&D 5e 期望 DPR 曲线 (模式={args.adv}, 重击={args.crit_min}..20)", color="#ffffff", fontsize=13, fontweight="bold")
            ax.legend(facecolor="#25293c", edgecolor="#3b4262", labelcolor="#ffffff")
            ax.grid(True, linestyle=":", alpha=0.25, color="#ffffff")
            plt.tight_layout()
            Path(args.plot).parent.mkdir(parents=True, exist_ok=True)
            plt.savefig(args.plot, dpi=160)


if __name__ == "__main__":
    main()
