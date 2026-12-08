# DSH Dungeon Master

**[简体中文](./README.md) | English** ｜ **[🤖 Agent Install & Migration Guide](./docs/AGENT_GUIDE.md)**

**An AI dungeon master that runs D&D 5e in QQ groups.** Forked from [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot): send `/dnd start` in a group and the bot becomes that group's DM—dice, checks, initiative, grid positions, reactions, and HP are resolved deterministically by tools while the model focuses on narration.

QR binding, base configuration, and overall architecture follow upstream: see the **[upstream README](https://github.com/tencent-connect/dsh-qqbot#readme)**. Do not enable `@tencent-connect/dsh-qqbot` alongside this package in the same profile (both share the `im-qqbot` plugin ID).

---

## Quick Start

### 1. Install & Run

#### Option A: Copy Prompt for Your AI Agent (Recommended)

Paste this prompt to your AI coding assistant (DSH / Claude Code / Antigravity / Codex):

```text
Please install or upgrade the DSH plugin dsh-dungeon-master (plugin ID: im-qqbot) on my machine:
1. Read docs/AGENT_GUIDE.md first (if not present locally yet, read node_modules/dsh-dungeon-master/docs/AGENT_GUIDE.md after installation or https://github.com/SuperChipper/dsh-dungeon-master/blob/main/docs/AGENT_GUIDE.md), and strictly follow its guardrails.
2. Confirm my target DSH profile (default to web if unspecified), check Node (>= 20.3.0) and dsh versions, and if the conflicting package @tencent-connect/dsh-qqbot is installed in that profile, back up ~/.dsh/profiles/<profile>/cordis.patch.yml first and cleanly remove the old package while preserving credentials.
3. Install or upgrade (npm: dsh plugin --profile <profile> add dsh-dungeon-master; or build and link local source). If I am upgrading from <0.13.0 (0.12.x, 0.11.x, 0.10.x, 0.9.x, or <0.9.0) to 0.13.x, verify the migration checklist inside AGENT_GUIDE, back up cordis.patch.yml before editing, and merge only the im-qqbot entry using a YAML parser.
4. Never print or echo appSecret, apiKey, or personal voice_id values, and never invent unconfirmed third-party gateway URLs, model IDs, or API key env var names.
5. Remind me to restart the dsh process once finished so the updated server bundle loads, then guide me through QR binding under DSH Web -> Plugins -> QQ Bot and running /bot-me, /bot-doctor (plus /bot-doctor fix-schedules if migrating older scheduled tasks), and /dnd start to verify.
```

See **[`docs/AGENT_GUIDE.md`](./docs/AGENT_GUIDE.md)** for full details (also bundled in the npm package).

`0.13.0+` adds a unified DSH Composer-style host model catalog picker in Settings (`/qqbot/im-qqbot/models` + `ModelPicker` across default chat, desire judge, combat agent, vision, and failover slots) and credential-free host `ctx.llm` streaming failover probing; adds multi-campaign archive switching (`/dnd switch`) backed by a 2PC disk transaction engine (isolating per-campaign history & checkpoints), 5e mounted combat (`dnd_position` `mount`/`dismount` with battlemap support), and serialized DnD session lifecycle orchestration; improves cross-channel model sync, `/stop` (preserving queued inbox messages), and built-in personas/image-studio guidelines; backwards-compatible with `0.12.x`/`0.11.x`/`0.10.x`/`0.9.x` saves and [`/learn`](./skills/learn/SKILL.md) with no data migration required.

#### Option B: Manual CLI Install

```bash
# Install from npm (recommended)
dsh plugin --profile web add dsh-dungeon-master

# Or build and mount from local source
pnpm install && pnpm build
npx @deepseek-ai/dsh plugin --profile qqbot add /path/to/dsh-dungeon-master
npx @deepseek-ai/dsh --profile qqbot
```

> **Strongly recommended: Enable PTC (Programmatic Tool Calling / Code mode) by default**
>
> Active D&D sessions perform heavy multi-step `dnd_*` tool calls (sheet lookups, pathfinding, multi-attacks, group saves, resources, and persistent zones). Enabling DSH's PTC executor (`@deepseek-ai/dsh-tool-executor-ptc` or a PTC-enabled preset) allows the model to batch tool calls in a single script execution—substantially reducing round-trips, turn latency, and prompt/token overhead.

- **Requirements**: `Node >= 20.3.0`, `DSH >= 0.1.0-rc.6 <1.0.0` (verified on `0.1.0-rc.8`, `0.2.0-rc.2`, `0.2.1-rc.5`, `0.2.2-rc.5`).
- **Optional dependencies**: `sharp` for PNG battle/fog-of-war maps; system `ffmpeg` / `ffprobe` for video analysis tools.
- **Upgrading & reloading changes**: After upgrading the package or running `pnpm build`, **restart the `dsh` process** so Node loads the new server bundle (refreshing the browser updates the client panel `lib/client.js` only, and reloading a profile does not invalidate Node's ESM module cache).

### 2. Start a Game in Three Steps

1. Run `dsh plugin --profile web add dsh-dungeon-master`, then open DSH Web **Plugins → QQ Bot** to bind via QR scan (or AppID / AppSecret).
2. Invite the bot to your QQ group. If you need owner approvals or full private-chat access, send `/bot-me` to the bot to copy your `openid` into **Owner openid** in Settings.
3. Send `/dnd start` in the group (posts check-in buttons; opens automatically once everyone checks in, or click **Start** to begin early), then `@bot` with your action—e.g. *"Kaes swings his greatsword at Goblin 3"* or *"Enzo sneaks to the door and listens"*.

No preset switch or separate session is needed: active campaigns inject compact DM rules + live state per turn, and `/dnd end` atomically pauses the campaign back into normal chat.

---

## 🎲 Campaigns

### Key Highlights

- **Tool-enforced rulings & hidden secrets**: HP, checks, saves, positions, and resources only mutate through `dnd_*` tools; DM notes, secret doors, and monster AC/HP/DC never leak in routine outputs or group chat (players see wound words only).
- **Ownership checks & PC delegation**: PCs bind to player openids with recent-sender checks. If a player is AFK, `dnd_character`'s `delegate` temporarily hands control to a teammate or to the DM (`delegate="dm"`) while keeping original ownership intact and preventing stalled reaction windows.
- **Full 5e combat engine**:
  - **Reaction windows**: Opportunity Attacks, `Shield`, `Counterspell` (auto-hold within 60 ft with deterministic `DC = 10 + spell level` checks), `Vicious Mockery`, and one-use button/verbal `authorization` tokens.
  - **Passives, auras & conditions**: Covers PHB conditions & exhaustion, transferable concentration (`Hex` / `Hunter's Mark` retained across kills and short rests), conditional passives (Colossus Slayer, Sneak Attack, Brutal Critical, etc.), Paladin/Cleric auras, Life Domain bonuses, and DM-only tactical caster hints.
  - **Spatial combat & batching**: 5-ft Dijkstra pathfinding (square grid by default, plus opt-in per-room `grid="hex"` DMG hexagonal grid), full creature size support (Tiny–Gargantuan multi-tile footprints, edge-to-edge distance/reach, dynamic Polymorph/Enlarge/Reduce resizing, size-diff hostile pass-through & `squeeze` movement), 5e mounted combat (`mount`/`dismount` shared cells, synchronized travel, controlled mounts & fall cascades), flight altitude and falls, persistent hazards, same-turn multi-attack `attacks`, and post-reaction `on_hit` spending. Opening formations support 5, 10, or 15 feet of preferred spacing and individual position corrections.
  - **Hot-registered custom rules (`dnd_rule`)**: Add campaign or global rules for attacks, riders, defenses (including living-node `while_alive` shields), save modifiers, ongoing effects, auras, healing, and Mythic/bloodied `phase_shift` Boss transitions. [Rule extension guide](./skills/dnd-rule-extension/SKILL.md)
- **Durable state & checkpoints**: Saves live as JSON with 40-step fine-grained rollback history plus dedicated milestone checkpoints (auto-saved on resume, combat start, and cross-site travel, or named manually via `dnd_undo` / `/dnd checkpoint` and restored in one step via `dnd_undo` / `/dnd undo`, even while paused); `/dnd switch` backed by a 2PC disk transaction engine swaps cleanly between archived campaigns while keeping each campaign's history and checkpoints isolated; `/dnd end` runs a serialized atomic pause + DM prep handoff state machine; persistent `PromptLatch` and `DndSnapshotGate` preserve KV cache across restarts and within multi-step turns.

### Common Commands

| Command | Description |
|---------|-------------|
| `/dnd start [module] [5e\|5r]` | Start or resume a campaign (optional `5e`/`5r` for new campaigns; existing saves keep their ruleset) and post check-in buttons |
| `/dnd new [module] [blank] [5e\|5r]` | Archive current campaign and start fresh (keeps sheets unless `blank`; optional `5e`/`5r`) |
| `/dnd switch [index\|archive-id\|module]` | List or swap between archived campaigns for this chat (history & checkpoints stay isolated; requires `/dnd end` first) |
| `/dnd ruleset [5e\|5r]` | View or switch the active/paused campaign ruleset (`5e` 2014 / `5r` 2024; blocked during active combat) |
| `/dnd status` | Player-facing HP, resources, initiative order, and combat distances |
| `/dnd map [battle\|explore]` | Send combat grid map or explored fog-of-war map (`sharp`, else ASCII) |
| `/dnd checkpoint [name\|list]` | Save or list named rollback checkpoints (works while active or paused) |
| `/dnd undo [list\|N\|cp-id\|name]` | List sanitized undo records or jump back to a checkpoint / N steps |
| `/dnd checkin` / `/dnd end [recap]` | Re-send check-in buttons / atomically pause campaign & hand off |
| `/dnd combat` | Show dedicated combat agent route and cached/uncached token usage |
| `/dnd dungeons` / `/dnd search <term>` / `/dnd spells [class]` | List modules / query [Huiji D&D wiki](https://dnd.huijiwiki.com/wiki/) / list class spells |
| `/bot-me` | Show your `openid` (plus the group `openid` when sent in a group) for owner/allowlist setup |
| `/bot-doctor [fix-schedules [dry]]` | Run runtime diagnostics, dependency checks, and global schedule audit (`fix-schedules` safely retargets stale-persona tasks) |

### Dedicated Combat Agent (Optional, Off by Default)

Disabled by default (runs on your main DSH model). Enable **Settings → Advanced D&D & Combat Agent → Dedicated combat agent** to delegate active combat turns to a separate model; the main DM handles initiative and opening narration, while the child resolves turns and narrates the closing round before handing updated state and ledger facts back.

```yaml
dnd:
  combatAgent:
    enabled: true
    provider: <your-provider-id>   # Must match a provider configured in DSH
    model: <your-model-id>         # Target model ID
    reasoningEffort: high
    contextChars: 8000
```

- **Scoped & safe**: The child agent receives combat `dnd_*` tools only—no shell, filesystem, or subagent access required.
- **Private main-DM consult (`dnd_consult_dm`)**: When combat depends on pre-combat verbal agreements, split-party off-battle rulings, or module adaptations absent from the save/ledger, the child may privately consult the main DM (max 1 call per turn) in a read-only `'consult'` view through a silent capture gate—never mutating state or leaking to group chat.
- **Automatic fallback**: Falls back cleanly through `modelFailover` backups or the main DM route on provider errors without replaying committed actions.
- **Cost visibility**: `/dnd combat` reports combat, private consult (`consult:`), and post-combat handoff token breakdowns; private handoffs stay in `combat-runs/`.

### DM Tools Overview

| Group | Tools | Purpose |
|-------|-------|---------|
| Dice | `dnd_roll`, `dnd_check`, `dnd_apply` | Dice expressions, checks/attacks/group saves (`attacks`, `on_hit`, `bonus_dice`), batch damage/healing & reactions |
| Characters | `dnd_character`, `dnd_resource`, `dnd_rest` | Sheet CRUD (compact update diffs, `append_notes`/`remove_notes`, creature `size`/`reach`), player binding, `delegate`, NPC `companion_status` (`following`/`stationed`/`retired`), SRD monsters (auto-importing size & reach), slots/uses, zero-cost `transfer`, short/long rests (with automatic world-clock settlement) |
| Rules | `dnd_rule` | Hot-register/manage `campaign` or `global` custom combat hooks (including `defense_mod.while_alive` node shields & `phase_shift` Boss phases) with no-`eval` formulas |
| Combat | `dnd_initiative`, `dnd_position`, `dnd_consult_dm` | Initiative control, `leave` combat & `rehearsal` sandbox, cross-room/trigger `reinforce`, round `alert` reminders, mid-combat parley `pause`/`resume`, `ready` actions, grid layout, `teleport`, `swap`, mounted combat (`mount`/`dismount`), multi-tile Dijkstra & `squeeze` movement, 3D `z`, `area`, persistent `zone`; combat-subagent-only silent read-only main DM consult (`dnd_consult_dm`, max 1/turn) |
| Story & Maps | `dnd_move`, `dnd_map`, `dnd_story`, `dnd_lookup`, `dnd_hook`, `dnd_chronicle`, `dnd_clock`, `dnd_faction` | Room navigation (cleared-dungeon fast travel, non-linear chapter sync, `outline` soft alerts & secret doors), map pushing (including `baseId:img/...` cross-book player maps), mutex triggers & caster `spellbook`/`escort` spawns, adaptation-first bounded `source` reader (3k-char cap, canon-override pinning & cross-book entity aliases), backstory hooks, long-term ledger (paused `ruling`/`backstory` adds), DM-only strategic clocks (`countdown`/`progress` with milestones & rest ticks) & faction standings (`dnd_faction`, paused-available, read-only in consult) |
| Saves & SRD | `dnd_undo`, `dnd_progress`, `dnd_prepare`, `dnd_end`, `dnd_srd` | Named checkpoints & 40-step rollback (active/paused), incremental progress, private DM prep (with `brief`, clock/faction snapshots, `outline` alerts & `unpack_targets`/`adaptation_notes` mirrored to `prep-queue.json`), atomic end/pause, 5e/5R SRD queries (5R prefers SRD 5.2 with automatic 2014 fallback) |

### Modules, Config & Docs

- **Built-in *"The Sunken Bell Abbey"***: Original 7-room level 1–3 adventure; place custom JSON modules in `<dnd.root>/adventures/` for hot reload (do not commit commercial modules). Supports read-only multi-base mounting with an independent adaptation layer (`adaptation.json`, `adaptation/*.md`, `entities` deduplication, `baseId:img/...` cross-book maps) and an outline-first / on-demand unpacking workflow (`status: "outline"` + `prep-queue.json`), guarded by `npm run validate:adventures -- --strict`.
- **Zero overhead outside games**: Non-campaign chats never load `dnd_*` tools (~10k tokens saved); paused chats keep ledger, clock/faction, and prep tools only.
- **Guides**: **[Module Authoring Skill](./skills/dnd-module-authoring/SKILL.md)** (ZH) ｜ **[Module Authoring Guide](./skills/dnd-module-authoring/guide.md)** (ZH) ｜ **[`dnd-rule-extension` Skill](./skills/dnd-rule-extension/SKILL.md)** ｜ **[`dnd-combat-stats` Skill](./skills/dnd-combat-stats/SKILL.md)** (ZH) ｜ **[Long-Lived State Notes](./docs/dnd-long-lived-state.md)** (ZH)

| Config Key | Default | Description |
|------------|---------|-------------|
| `dnd.enabled` | `true` | Enable `/dnd` commands and `dnd_*` tools |
| `dnd.defaultRuleset` | `'5e'` | Default ruleset for new campaigns (`'5e'` 2014 / `'5r'` 2024; existing saves keep their ruleset) |
| `dnd.root` | `cwd/dnd` | Directory for saves (`campaigns/`) and modules |
| `dnd.turnButtons` | `true` | Attach turn action buttons on PC turns (falls back to text if denied) |
| `dnd.interjections` | `true` | Allow non-resolving banter replies during campaigns; off = `@`-only |

---

## ✨ Other Features & Security

Configurable in the DSH Web **Plugins** settings panel:

| Area | Summary |
|------|---------|
| 💬 Group chat | Reply probability & desire scoring, persisted group history & recent images, auto-compaction, `/new` summary inheritance (`/new blank` resets cleanly) |
| 🎭 Personas | Per-chat `/persona` switching with isolated per-persona history, incremental handoffs, preserved source model, and `scripts/check-persona-handoff-host.mjs` codec check |
| 🧠 Shared notes | Markdown memory library under `notes/` with BM25 recall, group-scoped `chat` notes, and owner `/bot-notes` inspection |
| 😺 Stickers & Art | Emotion-based saving (`qqbot_save_sticker`), hash matching, [`qqbot-sticker-maker`](./skills/qqbot-sticker-maker/SKILL.md), and [`qqbot-image-studio`](./skills/qqbot-image-studio/SKILL.md) |
| 🖼 Multimodal | Caption + media sending, `qqbot_send_file(as_voice)` voice/attachment toggle, native multimodal image input, pluggable TTS (`edge-tts` / OpenAI `/audio/speech` / `tts/v1` webhook / `ctx.qqbot` companion plugins), configurable ASR, and unified video understanding & keyframe inspection (`qqbot_describe_video`, supporting local videos and Bilibili URLs/BVIDs/b23 links with optional subtitles/top comments and `skip_video` text-only mode) |
| 🔧 Utilities & Extensions | Optional fanart fetcher (`qqbot_fanart`) and reverse image search (`qqbot_reverse_image`, both `enabled: false` by default), `/bot-cleanup`, plus the public Cordis `ctx.qqbot` service surface for companion plugins (see [AGENT_GUIDE.md](./docs/AGENT_GUIDE.md)) |
| ⏰ Reliability | Unified host model catalog picker in Settings, cross-channel model selection sync, `/stop` to cancel the active turn cleanly, scheduled-task migration on `/new` & persona switch, proactive retry queue, and `modelFailover` credential-free host `ctx.llm` streaming failover |

### Permissions & Privacy

- **Fail-closed defaults**: Empty `allowlist` blocks everyone; `/model`, `/preset`, `/persona`, and approvals require `ownerOpenid` / `adminOpenids`.
- **Scoped chat tools (`toolAccess`, on by default)**: Restricted QQ groups have no shell or subagents; file access stays inside media, stickers, temp, and `toolAccess.readRoots`, always blocking `fileAccess.sensitivePaths`.
- **Granular group grants**: `qqbot_access(capability="image_gen", action="grant")` issues 10-minute owner approval cards per group (`imageGen.allowedGroups`); Bilibili anti-rate-limit QR login (`qqbot_bili_auth`) stays private-owner/admin only.
- **Privacy hygiene**: Keep secrets in profile configs/env vars, avoid storing private data in shared `notes/`, and never commit `media/`, `stickers/`, `notes/`, `dnd/`, or `tmp/`.

---

## Credits & License

- Upstream: [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot) (MIT) ｜ Host: [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)
- Monster & spell data: SRD 5.1 (Wizards of the Coast, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) ｜ Rules reference: [Huiji D&D wiki](https://dnd.huijiwiki.com/wiki/) ｜ Bilibili inspiration: [dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll) (MIT)

[MIT](./LICENSE)
