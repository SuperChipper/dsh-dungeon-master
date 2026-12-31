# Changelog

> [简体中文](./CHANGELOG.md)

This file records significant `dsh-dungeon-master` updates from a product perspective, focusing on user-visible changes.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased] Based on 0.15.0

- Model and reasoning preferences now follow each persona within each chat. Consultations use the recipient's model, tolerate schedule migration notices and host context, and reject replies mixed with other input.
- Explicit Web changes to an inactive persona's model or reasoning effort now persist. Opening history preserves pending choices for the next turn and manual compaction. Effort cards remain usable across effort changes, and `/new` leaves the retiring session's model history intact. Consultations now accept passive DSH 0.4 reminders and plan notices.

- The bundled `qqbot-dnd` plugin reuses existing settings, saves and commands. Disabling D&D skips the engine. Unloading removes only this plugin's tool restrictions. The standalone engine is available at `dsh-dungeon-master/dnd/engine`.
- Fixed protected file checks for transcription and reverse image search, relative sensitive paths and private profile writes. Image downloads check redirects and enforce streaming limits. Sticker matching and saving use the same file content checks. Note embeddings can use host credentials when both the configured key and environment variable are empty.
- Fixed binding retries, form resets during binding updates, consultation during steering and cancellation of concurrent file sends. Corrected access request and voice labels.
- `qqbot_transcribe` accepts `start_seconds` to resume after a failed chunk. A natural end of audio no longer triggers a failure. Interrupted transcriptions include a redacted diagnostic and resume position.

- Moved image search, reverse search and generation into the bundled `qqbot-image` plugin. The same tool names, permissions and three opt-in switches apply. Removed unused registrations superseded by the combined sticker and fan art tools.

- Added opt-in owner DM consultations (`personaConsult`, off by default). `qqbot_persona_query` lists persona IDs, aliases and bindings in this chat without waking recipients or using the one delivery per turn available to `qqbot_persona_ask`. Consultations keep the current persona active and do not queue busy requests.
- On first QR binding, confirm the scanning account to set it as owner and add it to the private chat allowlist. Rebinding preserves the existing owner and allowlist. If the scanner ID is unavailable, the page explains how to use `/bot-me`.

Review the [persona and media migration checklist](./docs/AGENT_GUIDE.md#persona-migration) before upgrading.

- Group name detection, archive attribution and note matching use the active persona or the default for that chat type. Saving settings removes `replyDesire.names`. Persona IDs still match notes. To use an ID as a wake word, list it explicitly in `name` or `names`.
- Newly saved stickers use the persona's `stickerPrefix` or ID. Existing files and duplicate images keep their original names. For services that support persona voice mappings, selection checks an explicit voice first, then the persona's `voiceId`, `speak.roleVoices` and the default voice.
- Added [`toolAccess.ownerPrivateFiles`](./docs/AGENT_GUIDE.md#owner-private-files), off by default. When enabled, owners can use their own DM to send files from additional paths back to themselves or match and save images in the shared sticker library. Terminal permissions are unchanged.
- `qqbot_image_gen` only generates and saves files. Partial batches retain successful outputs and report missing items. Use `qqbot_send_file` for delivery.
- `qqbot_send_file` coalesces concurrent and recent duplicate requests for the same destination, file revision and delivery mode. Cancelling a queued message prevents it from being sent. Check `sent`, `duplicate` or `unknown` before retrying. Native and PTC calls suppress echoes only for delivered captions.
- `qqbot_transcribe` drops the duplicate `message` field. Read the transcript from `text`. Completed chunks survive a later failure. `qqbot_reverse_image` distinguishes no matches from partial and total failures and lists sources to retry.
- Repeated terminal access requests no longer post duplicate approval buttons while a group request is pending. If the allowlist cannot be saved, permissions stay unchanged and the group can reapply after the issue is fixed.

## [0.15.0] - 2026-12-28

- Added support for DSH `0.4.0-rc.1` model selection and question handling. Retained `0.2.2-rc.5` and legacy selector support. Reinstalling or unloading the question listener now releases its previous registration.
- Scoped ordinary QQ archive searches to the current group or DM. Only an owner DM or verified local owner request may search across groups. Private messages remain visible only in their original DM.
- QQ voice messages now go directly to the active conversation as audio attachments when the host and model support them (`asr.native`, on by default). Online transcription can be disabled independently. The default model picker labels models with audio input.
- Choose whether mid-turn messages wait, steer, or follow the existing time window (`turnMessageMode`). Use `/queue text` or `/steer text` for one message. Pending messages no longer appear early in group history.
- Fixed lost links to QQ messages containing `!` in draft and project evidence. Errors now distinguish turn, source, ID and permission failures.
- Added independent model and reasoning controls for daily owner DM extraction and Sunday review (`notes.dailySummary`, off by default). Proposals still require manual review through `/learn`.
- Added optional `regex` filtering to `qqbot_history_search` with match-centred excerpts.

## [0.14.1] - 2026-12-24

- Group history now includes `qqfile:` references. If a file did not download automatically, `qqbot_fetch_file` can retrieve it from the current group without exposing signed URLs to the model.
- `/new` carries over existing DSH summaries and up to 20 recent messages (20,000 characters total). When older messages need a separate summary, the plugin prepares it in the background without blocking the first request. Repeated restarts can reuse completed chunks.
- Fixed old group messages resurfacing after `/new blank`, stale sessions overwriting new bindings, and messages getting lost after an interrupted persona switch. A blank restart leaves chat archives intact.
- If you try to switch personas while `/new` is preparing a summary, the bot now explains the delay. You can keep chatting and retry the switch manually once the summary finishes. Model and reasoning effort changes remain blocked during a persona switch.
- Shortened the group and direct chat prompts for Gemini and White Dragon. Both now ask the bot to check the evidence and its context when a user disagrees.
- Extensions can use `onDirectTurn` to release a background task’s hold on a session before the bot handles a direct message, and `isDirectQueued` to check the direct message queue.
- Direct messages now use DSH's own compaction by default. Turn-end and idle compaction in the QQ plugin apply to direct messages only if you enable `autoCompactPrivate`. Existing thresholds and ratios still apply when enabled. Manual `/compact` is unchanged.
- At the turn-end threshold, group chats use DSH to compact older messages. The target for recent text is 50,000 tokens or half the threshold, whichever is smaller. If the region API is unavailable or compaction fails, the plugin skips the attempt instead of compacting the entire session.

## [0.14.0] - 2026-12-21

> Backwards-compatible with `0.13.x` / `0.12.x` / `0.11.x` / `0.10.x` campaign saves, character sheets, configs, and shared notes; no data migration required. After upgrading, reload the plugin backend per the [activation guide](./docs/AGENT_GUIDE.md#让新版插件生效) and refresh the browser to load the live connection status view. `skills/dnd-combat-stats` is no longer bundled in the npm package.

### Added & Enhanced

- **D&D Exploration Panel, Full-Resolution Local Maps, Handout Whitelist, Undoable Mechanisms & Split-Party Masking**:
  - Added `dnd_scene` and `dnd_handout` tools alongside `/dnd scene [party]`, `/dnd map room [room] [grid]`, `/dnd map puzzle [grid]`, `/dnd handouts`, and `/dnd handout <number or title>`: supports room landmarks, public notes/experiment logs, undoable declared mechanisms (including `remoteFrom`), and a strict player-handout whitelist (native realpath + pixel-crop checks, never falls back to raw/DM art, opt-in `auto` delivery, and replay locked to the last delivered variant);
  - Added opt-in numbered room boards (`board` / `counter`) and same-room encounter defeat tracking (`deviceEncounters` / `dnd_story resolve`) with automatic board updates on entry and resolution (published handouts take priority; suppressed during combat);
  - Added read-only split-party projection (`sharedCampaign` / `privateRooms`) so unshared rooms stay hidden from group maps, panels, and exits until reunited or explicitly shared via `dnd_scene share`.
- **D&D Battlemap Review (`draft` / `verified`), Strict Footprint Bounds & Hazard Surfaces**:
  - Added `review: 'draft' | 'verified'` on battlemaps: draft maps disable automatic formations, `rank`, `auto_rest`, and `near` while keeping explicit `x/y` coordinates and DM-authored `terrain`; verified upgrades sync masks and terrain cleanly;
  - Added `battlemap.art.strictShade` playable footprints (enforced across deployment, riding, movement, and dragging) and explicit `surface` hazard tags (`shallow`, `deep`, `pit`, `lava`, `slime`) avoided by auto-placement, plus offline scale/connectivity/deployment review scripts and [battlemap authoring docs](./docs/battlemap-authoring.md).
- **Live Gateway Connection Status & `@tencent-connect/qqbot-nodejs` `^1.1.0`**:
  - Upgraded `@tencent-connect/qqbot-nodejs` to `^1.1.0` and added live connection state monitoring with a real-time status view in the Web bind page.
- **QQ Markdown Dual-Budget Chunking & Non-Replaying Shrink-on-Oversize**:
  - Split outbound QQ Markdown by both character and UTF-8 byte budgets (`MARKDOWN_BYTE_LIMIT = 1800`, lossless block → line → grapheme → code point splitting), advancing the offset only after confirmed delivery and halving remaining chunks (up to 2 times) on explicit body-length rejections without replaying confirmed segments.
- **Direct-Message History Search, Media & Learning/Notes Improvements**:
  - Added per-peer direct-message archiving and search in `qqbot_history_search`, group history file reading, animated GIF image generation, and `@all` broadcast mention guards;
  - Added on-demand local video reading for native-video models and decoupled video coverage tracking from reply length;
  - Added scoped project evidence capture with nightly owner review queues in `/learn`, local notes usage/recall metrics, and `/steer` fallback improvements.
- **Generic Companion Plugin Extension Hooks on `ctx.qqbot`**:
  - Extended `QQBotService` (`ctx.qqbot`) with `registerToolGate`, `registerGroupTurnHook`, `registerSilentToolBypass`, `syncSessionTools`, and a scoped `getSessionRuntime` facade so external private companion plugins can isolate tools and coordinate interruptible silent turns without modifying core source.

### Fixed & Internal Refactoring

- **Unified Attack Settlement & Module Decomposition**: Unified immediate and reaction-window attack settlement, decomposed large modules (`battlefield`, `campaign`, `tools/*`, `video-tool`, `session-manager`), and added `scripts/source-stats.mjs` (0 static runtime dependency cycles).
- **Docs & Packaging Cleanup**: Streamlined Chinese/English READMEs, clarified HMR/plugin reload vs. profile/browser refresh behavior, documented OpenAI Speech model retirement fallbacks, tuned casual chat personas, included `docs/battlemap-authoring.md` in npm `files`, and removed `skills/dnd-combat-stats` from the published package.

## [0.13.1] - 2026-12-12

> Backwards-compatible with `0.13.0` / `0.12.x` / `0.11.x` / `0.10.x` campaign saves, character sheets, configs, and shared notes; no data migration required. Restart the `dsh` process once after upgrading to reload the backend ESM bundle, and refresh the browser to load the updated bind page and Settings panel.

### Added & Enhanced

- **Archived Session Recovery (`/unarchive`), Write-Handle Ownership Guards & Optional Idle Eviction (`sessionIdleTimeout=0`)**:
  - Wired read-only archive detection and `unarchiveSession` from host `ctx.workspaceRegistry` via `host-adapter`, and added `/unarchive` (alias `/restore`): messages sent to an archived session now return an actionable notice with clickable `<qqbot-cmd-input>` actions (`/unarchive` or `/new`) instead of failing silently or generically, covering both inbound gating, `turn/end` `blocked` reasons, and `/compact` (`archived` / `in-use`);
  - Tracked in-flight handle disposal in `SessionManager` (waiting up to 5s before reopening the same session) and added bounded ownership retry (`100/250/500ms`) on `resume`; persistent ownership conflicts surface `SessionBusyError` with an actionable notice (never falling back to `create` or rotating the session UUID), with 15s per-session/kind failure-notice deduplication;
  - Allowed `sessionIdleTimeout = 0` (or `<= 0` in config) to disable automatic idle eviction, aligned across `IdleEvictor`, `ConfigSchema`, `/qqbot/im-qqbot/config` validation (`0` or `>= 60000`), and the Settings UI.
- **QQ + Host Dual-Client Question Racing (`QuestionChannel`)**:
  - Updated the `user-questions/request` waterfall router to isolate each `ask_user_question` call behind its own `AbortController` (preventing card dismissal from aborting sibling tools on the turn signal) and race QQ against Desktop/Web host answerers—first answer wins and cleanly dismisses the losing side.
- **`/steer` Command, Notes Index Recall Tuning & Manual Bind Open-DM Confirmation**:
  - Added explicit `/steer` command to interrupt and append guidance to an active turn, and filtered group slash commands out of stored group chat history;
  - Added index-methodology recall to shared notes, tightened conflict/stop-bigram false-recall guards, and curbed unnecessary verbatim image over-description in casual chat;
  - Added a confirmation modal in manual credential binding when `access.c2cMode` is `open` or cannot be verified (`unknown`).

### Fixed & Hardened

- **Tighter `/learn` Input Attestation & Tool Result Presentation Fixes**:
  - Stamped host-attested `source.qqbotLearnText` ranges on eligible private-chat QQ `user/message` inputs so `LearnInbox` and `wireLearnInbox` ignore quoted text, rendered markers, and non-owner principals;
  - Updated `tool-presenter`, `events`, and `outbound` to handle DSH flat `ContentBlock[]` alongside legacy nested `tool-result` blocks, respect `message.isError`, render `read` line numbers, and truncate long shell output.
- **Built-In Personas & Maintenance Polish**:
  - Refined built-in persona prompts (including `personas/Gemini.*.md`) for natural silence and less templated phrasing; moved default local singing-service script ports to `18766/18767` and added a two-frame animated GIF test fixture.

## [0.13.0] - 2026-12-08

> Backwards-compatible with `0.12.x` / `0.11.x` / `0.10.x` campaign saves, character sheets, configs, and shared notes; no data migration required. Restart the `dsh` process once after upgrading to reload the backend ESM bundle, and refresh the browser to load the new Settings model picker. `modelFailover.primaryApiKeyEnv` and `backupApiKeyEnv` are now `@deprecated` because host `ctx.llm` streaming probes automatically reuse host credentials (legacy fields remain readable and preserved on save).

### Added & Enhanced

- **Host Model Catalog Picker in Settings (`/qqbot/im-qqbot/models` / `ModelPicker`) & Host `ctx.llm` Failover Probing**:
  - Added read-only `/qqbot/im-qqbot/models` endpoint (zero secrets): queries live host `ctx.llm` providers, models, reasoning efforts, badges, and input modalities with per-provider error isolation into `failures`, falling back to read-only `~/.dsh/settings.yaml` when `ctx.llm` is unavailable;
  - Upgraded the Settings panel with a DSH Composer-style unified `ModelPicker` (sticky provider groups, fuzzy search, keyboard navigation, portal auto-flip, two-level model/reasoning-effort drilldown, amber warnings for saved routes absent from the catalog, and manual ID entry) across five slots: default chat model, reply-desire judge model & effort, dedicated combat agent model & effort, external vision model (with image-capability badges & mismatch warning), and failover backup model;
  - Upgraded `modelFailover` probing: keeps free status-page polling for `opencode` / `opencode-go` while using minimal host `ctx.llm.stream()` TTFT probes (aborting on first chunk, automatically selecting the lowest reasoning effort, and reusing host credentials across any configured provider) for all other providers; empty primary routes now fall back to the host default route, and `primaryApiKeyEnv` / `backupApiKeyEnv` are marked `@deprecated` while kept backwards-compatible.
- **Multi-Campaign Archive Switching (`/dnd switch`) & Two-Phase Commit (2PC) Disk Transaction Engine**:
  - Added `/dnd switch [index|archive-id|module]` to list archived campaigns for the current chat and cleanly swap between multiple independent campaigns—preserving each campaign's main save, 40-step rollback `history/`, and named `checkpoints/` separately without cross-campaign leakage;
  - Added a multi-file 2PC disk transaction engine (`campaign-tx.ts`, `.tx/` journal & same-volume staging) covering `archive`, `replace_new`, `resume_baseline`, and `switch`; synchronous errors or crashes at any step are idempotently rolled back or rolled forward on recovery (`recoverCampaignTx`) so live saves and archives are never lost.
- **D&D 5e Mounted Combat (`dnd_position action="mount"|"dismount"` & Battlemap Integration)**:
  - Added `mount` / `dismount` actions to `dnd_position` and a `mount` option to `set` / `placements`: riders and willing mounts legally share cells and move together, controlled mounts can move on the rider's turn, dismounting / falling unconscious / moving away cleanly unbinds mounts, falling flying mounts cascade fall checks to unwinged riders, edge-to-edge distance and AoE deduplication respect shared footprints, and SVG/JPEG & ASCII battlemaps render mounted badges and proper token stacking.

### Fixed & Hardened

- **Serialized D&D Session Lifecycle Orchestration & Race Guards**:
  - Unified `startDndSession`, `switchDndSession`, `endDndSession`, and `commitToolDndEnd` in `SessionManager` behind serialized per-key transitions so `/dnd start`, `/dnd new`, and `/dnd switch` wait cleanly for in-flight `dndEndPreparing` or active main-agent turns instead of corrupting state;
  - Made repeated `/dnd start` on an already-active campaign a safe no-op that preserves active state and check-in progress (while still appending the `/dnd ruleset` hint if a different ruleset flag was passed);
  - Added per-key generation epochs and cancellable flush delay waiters to `DndTurnButtons` so stale delayed button refreshes are invalidated immediately on start/end/new/switch.
- **Cross-Channel Model Selection Sync & Command Polish**:
  - Wired host `session/event` `model/selection` reverse-sync with live agent watermarks and reload adoption of fallback selections so external Web/Host model changes and plugin reloads stay in sync;
  - Made `/stop` a visible command and switched it to `cancel({ kind: 'user' }, { keepInbox: true })` so stopping the active turn preserves queued host inbox messages; updated `/status` to show "unknown" when a live session's persisted preset cannot be read synchronously instead of displaying the next-session preference.
- **Built-In Persona & Image Studio Skill Refinements**:
  - Tightened built-in persona prompts (`personas/*.md` and `docs/persona-candidates/*.md`) for more natural pacing and factual grounding;
  - Expanded `skills/qqbot-image-studio/SKILL.md` with body-axis context rules for local crops, clean-master compositing, anime long-hair guidance, two-level pre-delivery visual verification, and `background="opaque"` `#FFFFFF` guidance for white-background portraits.

## [0.12.0] - 2026-12-05

> Backwards-compatible with `0.11.x` / `0.10.x` campaign saves, character sheets, and shared notes; no config or save migration required. Restart the `dsh` process once after upgrading to reload the backend ESM bundle. If you previously used scheduled tasks across persona switches or `/new` on older versions, run `/bot-doctor` (and `/bot-doctor fix-schedules` if flagged) after restarting to audit and safely retarget stale-persona tasks.

### Added & Enhanced

- **Coexisting D&D 5R (2024) Ruleset Support (`dnd.defaultRuleset` / `/dnd ruleset`)**:
  - Added `dnd.defaultRuleset` (`'5e' | '5r'`, default `'5e'`) with Settings selector and optional `Campaign.ruleset` (legacy saves default to `'5e'` with zero migration); added `/dnd start|new [module] [blank] [5e|5r]` (resuming keeps existing ruleset), `/dnd ruleset [5e|5r]`, and `dnd_rule(action="ruleset")` (strictly blocked during active combat, allowed anytime outside combat with log entry);
  - Implemented 5R (2024) rules when `ruleset === '5r'` without altering `5e` behavior: Surprised initiative disadvantage (no skipped turn), Invisible initiative advantage, linear Exhaustion (`-2*level` all d20 rolls, `-5*level` ft speed, death at 6), Long Rest full Hit Dice recovery, soft warning on >1 spell slot expended per turn (including bonus-action Divine Smite), Constitution-save Counterspell (auto-refunding target's spent slot on failure), Grappled disadvantage against non-grappler targets, Great Weapon Fighting treating 1s and 2s as 3, non-concentration Divine Favor, bonus-action Potion of Healing, Bloodied marker at `<= 50%` HP, and all 8 Weapon Masteries (`cleave`, `graze`, `nick`, `push`, `sap`, `slow`, `topple`, `vex`) resolved strictly after final pending-reaction settlement;
  - Upgraded `dnd_srd` and SRD monster creation to query 2024 SRD 5.2 (Open5e v2 `srd-2024` and `dnd5eapi.co/api/2024`) with Chinese/fuzzy matching in 5R campaigns, gracefully falling back to 2014 SRD 5.1 with a `[回退 2014 SRD 5.1]` header on 404/timeout/missing entries, and injected concise 5R rule addendums into `DM_RULES`, `COMBAT_AGENT_RULES`, and `PAUSED_RULES`.
- **Private Read-Only Main DM Consultation for Combat Subagent (`dnd_consult_dm`)**:
  - Added combat-subagent-only `dnd_consult_dm({ question, context? })` (max 1 call per turn; permanently hidden from the main DM across all tool views) so the combat subagent can privately consult the main DM on pre-combat verbal agreements, split-party off-battle rulings, or module adaptations absent from the save/chronicle;
  - Added a temporary read-only `'consult'` tool view for the main DM (allowing only `dnd_lookup`, `dnd_srd`, and a read-only `dnd_chronicle(search|list)` overlay; safely hides `dnd_chronicle` instead of falling back to `'full'` if the host lacks register overrides, while mutating tools remain strictly blocked by the campaign write guard);
  - Added a `SilentCaptureChannel` gate in `OutboundRouter` and gateway hooks so zero stream frames, messages, tool outputs, engagement touches, note settlements, or `mediaReview` runs leak to group chat during consultation; timeouts, busy states, and errors always clear capture, restore the `'waiting'` view, return a graceful fallback ruling hint, and track usage separately under the `consult:` lane in `/dnd combat`.
- **D&D Module Adaptation Layer, Cross-Book Entity Deduplication, Strategic Clocks/Factions & On-Demand Unpacking**:
  - Added an independent module adaptation layer (`adaptation.json` + optional `adaptation/*.md`) under `dnd/adventures/<campaignId>/` supporting read-only mounting of one or more base modules (both unpacked `adventure.json` bases and source-only folders, never mutating source directories) with in-memory `bases`/`include`/`exclude`/`overrides` merging and multi-directory `mtime` hot reload; added safe `baseId:img/...` cross-book player map resolution (`resolveAdventureImagePath`) with strict path-traversal guards; upgraded `dnd_lookup(kind="source")` to search adaptation docs before mounted bases, pinning a `<= 600`-char `【改编覆写优先】` canon card on case-insensitive `canonicalId`/`name`/`aliases` hits and a `【本战役已裁剪/移除】` notice for excluded entries;
  - Added `entities` cross-book deduplication (`canonicalId`, `primaryBook`, `aliases`, `sources`, `canonNote`, `override`) with primary-base-wins merging (`primaryBook` as full record → secondary bases only filling `aliases`/`knows`/missing optional fields → `override` on top), unified alias resolution in `findNpc`/`findSite`/`dnd_lookup`, explicit removal notices for `exclude`d entities (with optional `reason`), and hard validation blocks in `validateAdventure` / `npm run validate:adventures -- --strict` for undeclared cross-book ID/name collisions;
  - Upgraded `dnd_clock` and added `dnd_faction`: supports module-declared `Adventure.clocks` and `Adventure.factions` (auto-synced on campaign creation and lazy-synced into legacy saves without overwriting progress); `dnd_clock` adds `mode: 'progress'`, `milestones` (`setFlags` evaluated via interval crossing `prev < at && at <= next` with persistent `reachedMilestones` rolled back atomically by `dnd_undo`), and positive/negative `steps`; `dnd_faction` tracks numeric `standing`, 8 discrete statuses (`hostile|wary|neutral|friendly|allied|subdued|recruited|defeated`), and DM notes (`list|show|update|adjust|note`, available while paused, read-only `list|show` during `'consult'` view); extended `Condition` with `{ clock }` and `{ faction }` while keeping both strictly hidden from player status;
  - Added `Site.status: "outline"` placeholders (optional `rooms` with synthesized `<siteId>-entry`, `recommendedLevels`, `sourceRef`, automatic `reconcileAdventureState` migration if formal unpacking renames `entry`, and soft level/source alerts on `dnd_move`), wired `dnd_prepare(action="show|save")` to `<adventure.dir>/prep-queue.json` (`unpack_targets` / `adaptation_notes` with a sanitized 1-line host cue on pause), and upgraded `skills/dnd-module-authoring/{SKILL,guide}.md` (Phase 0 adaptation planning, Phase B1 outline-first authoring, Phase B2 `prep-queue.json` on-demand unpacking).
- **Global Scheduled-Task Health Audit & Safe Repair in `/bot-doctor` (`/bot-doctor fix-schedules [dry]`)**:
  - Fixed `/bot-doctor`'s per-session schedule counter and added a global scheduled-task health summary classifying active tasks into `mounted`, `stale_persona`, `orphan_unbound`, `corrupt_session`, `duplicate`, and `non_session` (`new` / `new_once`);
  - Added owner/admin subcommand `/bot-doctor fix-schedules` (with `dry` preview) that safely retargets unambiguously owned `stale_persona` tasks to each peer's active session (with cross-session duplicate-rule protection to prevent double-firing, safely skipping targets not yet persisted on disk) while never blindly deleting orphan, corrupt, or duplicate tasks—printing exact `taskId` / `sessionId` and manual cleanup guidance instead.

### Fixed & Hardened

- **Fixed DSH v2 / `rrule` Scheduled-Task Migration & Post-Restart Idle Drops**:
  - Unified reading across host `ctx.schedule.catalog()` and on-disk `storages/schedule.json` for both DSH v2 (`target.sessionId`, omitted `status` defaulting to `'active'`, `timing.kind === 'rrule'`) and legacy v1 rows, lowered the `every` interval floor to 60s to match DSH, and updated fallback rebuild hints to the current `rrule`-based `schedule_create` schema;
  - Reordered inbound retargeting to run **after** `SessionManager.getOrCreate()` succeeds (avoiding host `validateTarget` rejections on brand-new UUIDs), immediately retargeted when switching back to an existing on-disk persona session, persisted pending migration batches to `~/.dsh-qqbot/pending-schedule-migrations.json` across restarts, checked non-throwing `schedule.edit()` error codes, and removed duplicate schedule rebuild hint injection from `persona-handoff` delivery;
  - Wired host `schedule/resolve-agent` via `host-adapter` to wake and register active QQ peer sessions on scheduled triggers (persisting derived default IDs on open and scanning group memory fallback for open-mode chats, guarded by per-key in-flight locks and post-`await` `currentSessionId` re-checks so Web/orphan sessions still delegate to `next()`), eliminating silent post-restart/post-eviction drops; synced `persona-state.json` on `/new` to prevent session-ID drift.

## [0.11.0] - 2026-12-04

> Backwards-compatible with `0.10.x` campaign saves, character sheets, and shared notes; no data migration required. Restart the `dsh` process once after upgrading to reload the backend ESM bundle. Vendor-specific TTS fields (`speak.elevenlabs`, `speak.deepseek`, `speak.gsvUrl`/`gsvSpeed`) and `qqbot_sing` have been moved out of the public package in favor of `ctx.qqbot` companion plugins and generic `speak.mode="openai"|"webhook"` (leftover keys load safely and auto-clean on Settings save).

### Added & Enhanced

- **Public Cordis Service (`ctx.qqbot` / `QQBotService`) & Pluggable TTS Chain**:
  - Exposed `QQBotService` (`ctx.qqbot`) to companion Cordis plugins in the same profile (`resolveSession`, `registerTtsProvider`, `listTtsProviders`, `sendVoice` / `sendImage` / `sendVideo` / `sendFile` / `sendText`, and `paths`), allowing private TTS engines and custom audio/singing tools to live cleanly outside the public package;
  - Unified `qqbot_speak` into a three-tier synthesis chain: external Cordis `QQBotTtsProvider`s (default `priority=100`) → built-in `mode="openai"` (`/audio/speech`) or generic `mode="webhook"` (`X-QQBot-Protocol: tts/v1`, returning binary audio or `204/404/501` skip) → built-in `edge-tts` fallback;
  - Added optional `as_voice` boolean to `qqbot_send_file`: `as_voice=true` auto-transcodes non-MP3/SILK/AMR audio via `ffmpeg` into a QQ voice bubble, while `as_voice=false` forces file attachment delivery with caption support.
- **Configurable Combat Subagent Persona (`dnd.combatAgent.persona`), Slimmer Tool Schemas & Streamlined Commands**:
  - Added `dnd.combatAgent.persona` (`default` | `inherit` | `none` | `<persona-id>`), trimmed redundant tone rules in `STYLE_COMMON_RULES` in favor of persona files, upgraded the Settings panel selector (`standalone` conditionally reveals the ID field), fixed `SelectRow` styling, and filled in missing help hints across Settings;
  - Added `/effort` reasoning control and host-command bridging, streamlined `/effort`, `/model`, `/dsh`, and `/permission` output cards, and slimmed DnD & QQBot tool schema descriptions without structural changes.
- **D&D Reaction Natural-Speech Auth, DM Override, Unified Delegation & Open-Ground / Multi-Room Battlemaps**:
  - Relaxed real-player chat reaction parsing to recognize natural prefixes/suffixes, common aliases (e.g. `开盾`, `反制`, `尖刻`, `借机`), and multi-clause declarations followed by a question; when the server already holds an active grant for the character/reaction, omitting the `authorization` UUID in `dnd_apply` / opportunity-attack calls now matches that active grant instead of forcing a button click (while keeping strict blocks on pure questions, bystander speech, already-declined reactors, and wrong/stale tokens);
  - Wired `dm_override=true` across all reaction, opportunity-attack, swap-consent, and delegated-PC paths (`dnd_apply` top-level & `reaction.dm_override`, `dnd_check`, `dnd_position`, `resolveMovement`, `assertDeclaredByOwner`), allowing DM to override reaction authorization / declined / claimed states (including player-delegated PCs) without demanding `declared_by`, and eliminating swap-window deadlocks when switched to DM delegation mid-window;
  - Unified delegation entry & tagging: added `/dnd delegate [character] [dm|teammate|nickname|none]`, shared `resolveDelegationInput` with `dnd_character update delegate` (supporting teammate PC names, player nicknames, member IDs, DM aliases, and batch `names`), lifted the delegation rule into shared exploration+combat DM rules, and surfaced `[DM托管]` / `[托管→X]` tags in `/dnd status` and combat party snapshots;
  - Added open-ground and multi-room battlemap rendering (`dnd_map(room=...)`, `/dnd status` battlemap priority), proactive NPC roleplay guidance in DM rules, and director-notes guidance for `dnd_prepare`.
- **D&D Grid Teleportation (`teleport`) & Leave Initiative (`leave`)**:
  - Added `teleport=true` to `dnd_position(action="move")` (supporting `x/y/z`, `to`, `away_from`, and optional `feet` range cap) so Misty Step / Dimension Door / Fey Step bypass walls, enemy surrounds, opportunity attacks, walk-speed consumption, and zero-speed grapples while still validating landing legality and landing-zone effects;
  - Exposed `dnd_initiative(action="leave")` (accepting `name` or `participants`) to cleanly remove fleeing or off-battle combatants and clear their grid cells without ending combat, safely advancing the turn pointer when removing the active actor.

### Fixed & Hardened

- **Multi-Reaction Coexistence**: Blocked piggybacking `decline` for unanswered teammates in the same `dnd_apply` call, surfaced already-granted teammates for chained settlement, and automatically re-sent filtered reaction buttons showing only remaining unanswered options.
- **Room Trigger `requires` Filtering & Active Room Flags**: Updated `pendingTriggers()` to evaluate `t.requires` (preventing disabled traps such as deactivated Room 50 mirrors from resurfacing on revisit) and added `roomActiveFlags()` to surface active room-scoped flags immediately below DM notes in `dnd_move`, `roomCard`, and combat handoff notes.
- **Split-Party Fight Room & Combat Handoff Memory**: Persisted `InitiativeState.room` and unified `resolveFightRoom()` across `summarizeCombat()`, `roomCombatNotes()`, default `dnd_lookup(kind="room")`, and `dnd_initiative start`; enriched non-rehearsal combat handoff prefixes with the latest progress summary, active-chapter flags, and open/recent chronicle entries; extended `dnd_chronicle search` to search both `chronicle` and `summaries`.
- **Bounded Source Keyword Snippets, Stale Button Race Guard & Combat-Child Explore Guard**: Switched large-section `dnd_lookup(kind="source")` hits to keyword-centered line windows with accurate continuation `offset`s; updated `sendDndFollowup()` to wait for `whenIdle()` before re-checking button `#R` / initiative validity and attaching fresh snapshots (discarding already-settled reaction clicks); blocked non-combatant PCs from exploring non-battle rooms during combat subagent takeover.

### Changed & Removed

- **Extracted Vendor-Specific TTS & Singing Tool**: Removed `speak.elevenlabs`, `speak.deepseek`, `speak.gsvUrl`/`gsvSpeed`, and `qqbot_sing` / `config.sing` / `singingWaitGuard` from the public package (`qqbot_fanart` stays unchanged). Legacy keys still load safely, trigger `/bot-doctor` migration hints, and auto-clean on Settings save; personal setups can mount a companion plugin against `ctx.qqbot`.

## [0.10.0] - 2026-12-01

> Backwards-compatible with `0.9.x` campaign saves and notes; no data migration required. Restart the `dsh` process once after upgrading to reload the backend ESM bundle. Legacy `qqbot_bili`, `qqbot_video_fetch`, `qqbot_video_frames`, and the standalone `config.bili` switch have been consolidated into `qqbot_describe_video` under `config.video` (leftover `bili:` entries load safely and are auto-cleaned on Settings save).

### Added & Enhanced

- **D&D 5e Combat Creature Size, Multi-Tile Footprints & Dynamic Polymorph**:
  - Added optional `size` (`tiny` / `small` / `medium` / `large` / `huge` / `gargantuan`, default `medium`), `footprint`, and innate melee `reach` to characters, monsters, and module encounters, with automatic SRD size/reach import (`srdMonsterInput`) and full backwards compatibility with existing saves;
  - Extended `dnd_apply` with `override_size`, `override_footprint`, and `size_delta` (supporting Polymorph into a 3×3 Huge T-Rex, `Enlarge` +1, and `Reduce` -1), automatically shifting anchors away from walls/occupants on mid-combat growth and reverting cleanly when concentration ends;
  - Upgraded combat geometry end-to-end to 5e edge-to-edge distance and multi-tile footprints: 2D/2.5D vertical overlap, multi-tile pathfinding & formation solving, size-diff `≥2` hostile pass-through (difficult terrain, no stopping), `≥2` sizes larger drag without speed penalty, `dnd_position move(squeeze=true)` squeezing through tight spaces with automatic `Squeezing` condition/modifiers, deduplicated AoE/zone/aura triggers, and multi-tile ASCII & SVG battlemap rendering with footprint frames and size badges;
  - Added opt-in per-room **DMG hexagonal battlemap grid (`BattleMap.grid="hex"` / `dnd_position action="terrain" grid="hex"`)**: defaults to `'square'` with zero impact on existing saves or square module `art` maps; when enabled, switches to 6-way equidistant pointy-top odd-r pathfinding, LOS, AoE/zones/auras, DMG multi-hex footprints (Large 3-hex / Huge 7-hex / Gargantuan 12-hex), staggered ASCII grids, and native hex SVG/JPEG battlemaps;
  - Hardened adventure module loading & authoring validation (`validateAdventure` / `adventureWarnings` / `adventureImageWarnings`) and added `npm run validate:adventures`: blocks self-pointing doors/exits, unrecognized exit skills/abilities, malformed monster stats/sizes (`size`/`footprint`/`reach`), and invalid `via`/`attitude`; warns on unreachable dungeon rooms, door-exit mismatches, missing `outside` corridors, undersized battlemaps for Large+ creatures, Large+ SRD monsters missing explicit `size`, missing or DM-only map art (including `-player` sibling detection), plus `sharp`-backed pixel-bounds verification for `site.maps` and `battlemap.art`.
- **Dynamic D&D Dungeon Ecosystem & Boss Mechanics**:
  - Added `dnd_clock` (available while active or paused, never leaked to player status) for DM-only one-shot or repeating world/faction clocks (`long_rest`, `short_rest`, `any_rest`, `manual`), automatically settled inside `dnd_rest` return output and rolled back atomically with `dnd_undo`;
  - Extended `dnd_initiative` with DM-only adjacent-room guard & pending-trigger handoff context (without AC/HP/DC), round-triggered DM alerts (`alerts` on `start` and `action="alert"`), one-step cross-room or module-trigger reinforcements (`action="reinforce"`, auto-spawning unvisited rooms without double-spawns), mid-combat parley pause/resume (`pause`/`resume` preserving grid positions, zones, and initiative while pausing turn buttons and unlocking social/skill checks), and 5e Ready Actions (`ready`);
  - Extended `dnd_rule` with living-node shield binding (`defense_mod.while_alive`, automatically dropping boss resistances/AC bonuses once bound node cards fall) and Boss Mythic / bloodied transitions (`phase_shift`, supporting `zero_hp` Mythic second phases and `half_hp` triggers without swallowing player damage).
- **Bundled D&D Dice Luck, Combat DPS Ledger & Theoretical DPR Skill (`dnd-combat-stats`)**: Shipped `skills/dnd-combat-stats/` in the npm package (`SKILL.md`, multi-frame `.jsonl.zstd` session extractor `scripts/extract_rolls.mjs`, and analytics/plotting CLI `scripts/dnd_stats.py`), supporting historical d20 luck auditing with binomial/normal p-values (Nat 1 rate, `≤5` rate), party-wide combat damage/burst/hit-rate/crit-rate/damage-taken leaderboards, and theoretical DPR / GWM `-5/+10` break-even AC curve dashboards.

### Changed & Improved

- **Unified Video Understanding Tool (`qqbot_describe_video`)**: Consolidated local segmented video understanding, Bilibili video fetching (supporting BVIDs, full URLs, `b23.tv` short links, local caching, optional `include_subtitle` control, optional pinned/top comments via `include_comments` / `comments_limit`, and a zero-download `skip_video=true` text-only mode for reading metadata, range-sliced subtitles, and top comments — with search removed), and high-resolution keyframe inspection (`timestamps` / `crop`) into a single `qqbot_describe_video` tool. Removed redundant `qqbot_bili`, `qqbot_video_fetch`, `qqbot_video_frames`, and the separate `config.bili` switch (now unified under `config.video`; legacy `bili` entries are auto-cleaned on settings save and flagged by `/bot-doctor`). Retained owner/admin private-chat `qqbot_bili_auth` QR login so Bilibili video, subtitle, and comment fetches reuse logged-in cookies (`SESSDATA` + `buvid3`) to reduce guest rate-limiting.
- **D&D DM Context Slimming & Dedicated Combat Subagent Rules**:
  - Filtered zero-max slots and fixed trailing-digit spacing in `resourceTag()`, narrowed routine and combat summaries to spent-only resources without reaction counts, and replaced expanded `inventory`/`resources` in `combatPartyContext` with compact `resourceKeys`;
  - Automatically inferred chapter ownership for multi-chapter module `flags` from sites, rooms, NPCs, and quests: dynamic snapshots keep only active-chapter, cross-chapter, and global flags while moving the full flag history to epoch-latched `dnd-background` and preparation context;
  - Deduplicated unchanged long room `dmNotes` (`≥120` chars) on routine same-room DM refreshes (immediately resending full notes on room/variant changes, compaction, or `dnd_undo`), and split a dedicated `COMBAT_AGENT_RULES` block from `DM_RULES` to remove exploration/prep/notes instruction noise from the combat subagent.

### Fixed & Polished

- **Bardic Inspiration Deduplication & Priority Consumption**: Blocked self-targeting and duplicate grants on already-inspired targets in `dnd_resource(action="use")`, auto-inferred bonus action cost and attached a 100-round (10 min) non-concentration `[诗人激励]` state, prioritized consuming the active `[诗人激励]` state in `dnd_check(spend="诗人激励")` to protect multiclass Bards' own pools, and added duplicate-guard warnings in `dnd_apply`.
- **Shield & Absorb Elements Reaction Debouncing and Unified Lifecycle**: Unified `initiative.shielded` with `[护盾术]` while excluding Shield from `stateAcBonus()` to prevent double-counted AC; debounced duplicate Shield/Absorb Elements prompts and non-elemental Absorb Elements triggers while active; blocked duplicate Shield spending before resource/reaction deduction; fixed direct and pending `Magic Missile` damage ignoring active Shield immunity; and automatically expired/announced active Shield and Absorb Elements at next turn start (including skipped surprised turns) and combat end.
- **Personas, Module Authoring Guidance & Lockfile Hygiene**: Added natural casual-chat pacing notes to bundled `personas/*.md`, updated `dnd-module-authoring` to forbid inventing unprinted `object` obstacles on illustrated dungeon rooms, and removed stale `playwright-core` entries from `pnpm-lock.yaml`.

## [0.9.2] - 2026-11-27

> Backwards-compatible with `0.9.1`; no data migration required. Restart the `dsh` process once after upgrading to reload the backend ESM bundle. If your config previously saved `idleCompactProviders: "google"`, clear it or update it to `google, */*gemini*` so Gemini models routed through aggregator providers are matched.

### Added & Enhanced

- **Full Grey-Zone Judge & Windowed Multimodal Scoring in `desire` Mode**: `groupTriggerMode = 'desire'` now uses the LLM grey-zone judge by default (keeping only hard filters for other-mentions, commands, empty/noise messages, and sticker chain/cooldown guards while passing name matches, engagement window, and sticker metadata as hints). Inside active engagement windows, multimodal judge models automatically receive up to 2 recent images (including image-only screenshots and non-cooldown stickers, reusing the local download cache). Active D&D campaigns with `dnd.interjections` enabled use a dedicated ultra-restrained bystander-DM judge prompt.
- **Bundled `/learn` Skill, Broader Preference Drafts & Structured Note Revisions**: Shipped `skills/learn/SKILL.md` in the npm package; expanded preference draft capture to habits, defaults, corrections, and next-time requests (coexisting with verified same-turn check drafts) and enabled owner `/learn` reviews from local DSH Web/Desktop sessions; added structured recall-body/evidence rendering, reviewed in-place `qqbot_notes_manage(action="revise")`, and clearer Human Observation Diary guidelines.
- **D&D Named Checkpoints, Bounded Source Lookup & Module Hardening**: Added milestone auto-checkpoints plus `/dnd checkpoint` and `/dnd undo` (active and paused, with sanitized group summaries); added `dnd_lookup(kind="source")` bounded read-only module source search (3,000-char cap) and `dnd_prepare(brief=true)`; added exploration `dnd_check(hold_for)` / `dnd_apply` reaction windows, NPC `companion_status`, `mutex` triggers, caster `spellbook`/`escort` validation, and D&D auto-recall noise filtering.

### Fixed & Improved

- **Idle Compaction (`idleCompact`) & Context Accounting Fixes**: `idleCompactProviders` now supports `provider/model` and `model:<wildcard>` patterns (default updated to `google, */*gemini*`), fixing idle compaction never firing for Gemini models behind aggregator providers such as `opencode`; included `cacheWriteTokens` in `contextTokensOf`, hydrated `contextTokens` from session history on resume/reattach, aligned `routeOf` with in-place `/model` & Web switches, added debug skip diagnostics, and added a `/bot-doctor` conflict check when `idleCompactMinutes >= sessionIdleTimeout`.
- **Cross-Reload & Same-Turn KV Cache Stability**: Added atomic disk persistence to `PromptLatch`, restricted `promptEpoch` increments on host lifecycle streams to real compactions, and anchored `agentUserTurnTag` to `turn/start` to prevent same-turn `system/message` replacements from invalidating KV cache.
- **Settings Panel & Runtime Polish**: Wired `vision.timeoutMs` into `callVision` abort timeouts, connected `modelFailover` request probes to the host `credentials` service, hid ignored `Style` / `Speaker Boost` controls for `eleven_v4*` models while clarifying supported failover providers, and refined direct-chat progress reporting guidance in bundled `personas/*.direct.md`.

## [0.9.1] - 2026-11-26

> Backwards-compatible with `0.9.0`; no data migration required. Restart the `dsh` process once after upgrading to reload the backend ESM bundle.

### Added & Enhanced

- **Lightweight Update Check & Copyable Upgrade Prompt in Settings**: Added a read-only version bar and **Check for Updates** button at the top of the Web Settings panel (6-hour in-memory cache with silent offline fallback). When a newer release is available, users can copy a ready-to-paste upgrade prompt for their AI Agent or jump straight to the changelog without risking automated disk edits or host restarts.
- **Owner QQ DM Experience Drafts (`/learn` integration)**: Captures explicit ongoing preferences and verified same-turn Vitest fail→edit→pass rechecks in an isolated `qqbot-learn-inbox` directory under the active profile. Readable only during an explicit `/learn` in the bot owner's QQ DM via `qqbot_learn_inbox`; never injected into shared note recall or auto-promoted to notes/skills.
- **D&D Battle Formation Solver & Declarative `ongoing` Condition Hooks**:
  - Added a dedicated formation solver for combat setup supporting 5 / 10 / 15 ft target spacing and single-character position adjustments.
  - Added `ongoing` hooks to `dnd_rule` for automatic turn-start/turn-end repeat saves, end-on-damage, wake-as-action (`dnd_apply` `wake_by`), and zero-speed effects, along with matching `dnd-rule-extension` skill updates.

### Hardened & Fixed

- **Attachment Download SSRF & Inbound Image Hardening**: Expanded private-network blocking to cover IPv4 `0.0.0.0/8`, CGNAT `100.64.0.0/10`, and IPv6 ULA/link-local/multicast ranges, tightened inbound image attachment checks, and added regression tests.
- **GIF Sprite-Sheet Frame Counting Fallback**: Added byte-level `countGifFrames` fallback when `ffprobe` returns empty or `N/A` so animated GIFs are not dropped as single frames, with clearer `ffprobe`/`ffmpeg` failure warnings.
- **Bundled Direct Persona Refinement**: Updated `personas/*.direct.md` so routine tool calls during coding/debugging are not narrated step-by-step unless blocked, awaiting a decision, or reaching a substantive milestone.

## [0.9.0] - 2026-11-24

### Upgrade Notes from 0.8.x (Agent Migration & Troubleshooting)

- **Let an AI Agent migrate or troubleshoot**: This package bundles [`docs/AGENT_GUIDE.md`](./docs/AGENT_GUIDE.md) (checklist, YAML merge guardrails, and troubleshooting quick reference), or paste the ready-to-copy Quick Start prompt from [`README_EN.md`](./README_EN.md) to your AI assistant.
- ① **Restart the `dsh` process once after upgrading**: Marketplace updates or profile reloads alone do not invalidate Node's ESM cache for the backend bundle. Restart `dsh`, then run `/bot-doctor` in QQ to check for configuration drift.
- ② **Optional utility tools are now opt-in (`enabled: false`)**: `bili`, `fanart`, `reverseImage`, and `sing` default to disabled. Re-enable the ones you rely on under the **Shared Notes, Failover & Extra Tools** drawer in Settings.
- ③ **Built-in Playwright browser & third-party vendor defaults removed**: `qqbot_browser` (`playwright-core`) and preset third-party gateways/models (`asr.chat*`, `video` direct endpoint, `modelFailover.backup*`, `dnd.combatAgent.*`) have been cleared. Legacy `0.8.x` `cordis.patch.yml` files remain loadable without blocking startup; saving Settings automatically removes stale `browser` keys, and an inline cleanup card clears legacy `groupPrompt`/`directPrompt` fields.

### Added

- **Persona Directory & Custom Persona Manager**: View the active personas folder and loaded personas (`both` / `group` / `direct` badges), open the folder in the OS file manager (Windows uses `ShellExecuteExW` with `explorer.exe` fallback), copy its path, and create new `<id>.md` templates directly from Settings; surfaces clear restart guidance if the backend returns `404`.
- **Agent Install/Migration Guide & Dual Quick Start**: Added bundled [`docs/AGENT_GUIDE.md`](./docs/AGENT_GUIDE.md) covering fresh install, replacing `@tencent-connect/dsh-qqbot`, `0.8.x -> 0.9.0` migration checks, and troubleshooting; split `README.md` / `README_EN.md` Quick Start into a ready-to-copy Agent prompt option and manual CLI option.
- **`/bot-doctor` 0.9.0 Drift Diagnostics & Legacy Prompt Cleanup Banner**: `/bot-doctor` detects leftover `browser` blocks, enabled `asr` (chat)/`modelFailover`/`dnd.combatAgent` with missing custom routes, and disabled `fanart`/`sing` with stale settings; Settings shows a targeted cleanup card only when legacy `groupPrompt`/`directPrompt` values exist, and `persist` strips deprecated `browser` entries on save.

### Changed

- **Collapsible Web Settings Panel**: Keeps Quick Start and core D&D controls at the top level while grouping advanced settings into four collapsible `<details>` drawers with active-state summaries, removing the deprecated `groupPrompt`/`directPrompt` fields from the form.
- **De-personalized Defaults & Bundled Public Personas**: Ships bundled public `personas/`, switches TTS `roleVoices` (ElevenLabs / DeepSeek / local TTS) to match directly by active `personaId`, clears built-in third-party vendor defaults, and removes `src/browser/` + `playwright-core` to slim package footprint.
- **Host-Adapter Boundary Hardening**: Consolidated Cordis host `ctx` access inside `src/host-adapter/` with boundary guard tests and stripped personal defaults across public docs and config templates.

## [0.8.1] - 2026-11-24

### Added

- **Atomic `/dnd end` pause & next-session preparation state machine**: integrates `/dnd end` into a transactional state machine that atomically persists saves, cleans up live combat state, and dispatches an internal post-session preparation prompt to the DM, removing the legacy static pause reply.
- **PC delegation (player control transfer & DM-managed reaction windows)**: adds a `delegate` parameter on `dnd_character` to temporarily transfer control to a teammate (by character name or U-number) or to the DM (`delegate="dm"`) while preserving the original player binding; delegated controllers gain button and verbal authorization, and DM-managed characters keep reaction windows unblocked so AFK players do not miss reactions or stall turns.

### Changed

- **Tightened `DndSnapshotGate` to same-turn lock with next-turn first-step breakthrough**: locks `runtime-context` snapshots across structural changes (`structKey`: room moves, combat start/end, check-in/absent toggles) within the same user dialogue turn to avoid mid-turn re-emissions, allowing immediate mid-turn breakthrough only on compaction (`epoch`) or `dnd_undo` (`forceSeq`), and automatically breaking through on the first step of the next user turn to sync the final settled state once.
- **Manifest dependencies & README cleanup**: declared `engines.dsh` (`>=0.1.0-rc.6 <1.0.0`), cleaned up `@deepseek-ai/dsh-*` `peerDependencies` ranges and `0.2.2-rc.5` compatibility metadata, and streamlined `README.md` / `README_EN.md` with a default PTC recommendation.

## [0.8.0] - 2026-11-22

### Added

- **D&D 5e combat completeness (transferable concentration, swap, auto-layout & status ring rendering)**: `Hex` and `Hunter's Mark` persist across target kills and short rests and can be reassigned at zero slot cost via `dnd_resource(action="transfer")`; `dnd_position(action="swap")` swaps ally positions upon confirmation without spending reactions; `dnd_position(action="auto")` auto-places units by front/mid/back rank priorities; battlemaps draw blue/red/dual-tone status rings and bottom condition badges; movement paths crossing hazardous zones emit split/detour hints.
- **Conditional combat passives & richer declarative `dnd_rule` hooks**: natively settles Colossus Slayer, Sneak Attack, Savage Attacks, Improved/Superior Critical, Divine Fury, Improved Divine Smite, Blessed Strikes, War Caster, Pack Tactics, and Blood Frenzy alongside unregistered passive reminders; adds `class_level`, `target_hp`, and `target_max_hp` formula variables plus `passive` / `class_filter` and target/turn-scoped hook filters, with matching updates to the bundled `dnd-rule-extension` skill.
- **End-to-end Counterspell & Shield reactions with DM-only enemy caster hints**: `reactionsOf` infers reaction spells from `spells` with higher-slot fallback; hostile save spells, damageless spell attacks, Magic Missile, spell zones, and leveled buff spells auto-hold within 60 ft for deterministic Counterspell checks (`DC 10 + spell level`) and `Shield` (`+5 AC` default / Magic Missile immunity); PC spells and non-crit hits on enemy casters append DM-only `【DM战术提醒】` hints.
- **Platform, diagnostics & multimodal additions**: added `/bot-doctor` runtime self-checks, `qqbot_image_gen` with bundled `qqbot-image-studio` skill, online TTS backends and configurable ASR/video gateways, unified group trigger modes and expanded config panel UI, bundled personas with transactional switching, scoped memory recall/media review, and archiving of bot outbound group messages.

### Changed & Fixed

- **Turn-throttled runtime context & resource synchronization**: `runtime-context` battle state injection is throttled by dialogue turn so multi-attack turns avoid repeated re-injections while room changes/compaction/undo/end bypass immediately; fixed multiclass/level-up spell slot `0/N` initialization and same-name resource collisions, automatically syncing hit dice and 5e spell slot maximums.
- **Modularization & hardening**: split `gateway` wiring, `client/config-panel` UI, and `atomic-fs`/`paths` helpers; tightened group access control and session tool scopes; and hardened check-in recovery, spell links, and read-only module access.

## [0.7.0] - 2026-11-18

### Added

- **Persistent battlefield zones (`BattleZone`) & map rendering**: `dnd_position` adds `zone` / `remove_zone` with built-in presets (Darkness, Fog Cloud, Poison Mist, Cloudkill, Stinking Cloud, Web, Cloud of Daggers, Moonbeam, Spike Growth, Wall of Fire, Silence) and customizable save/damage/obscurement/terrain parameters; `/dnd status` and PNG/ASCII battle maps render zone overlays and remaining rounds live, automatically trigger saves and damage on movement entry/exit or turn boundaries, suppress opportunity attacks under heavy obscurement, link to caster concentration, and clean up automatically on expiry or combat end.
- **2.5D flight altitude & crash falls**: characters and monsters support `fly_speed`, `hover`, `z` altitude, and room `ceiling` with 3D melee reach and opportunity checks; non-hovering flyers knocked prone, reduced to 0 speed, or incapacitated automatically fall and resolve `1d6 / 10 ft` bludgeoning damage plus prone.
- **Aura engine, automatic on-hit riders & concentration closure**: natively resolves Paladin Aura of Protection dynamic save bonuses, Spirit Guardians 15 ft enemy slow and upcast radiant save damage, automatic on-hit riders (Hex, Hunter's Mark, Divine Favor, Enlarge, Rage, and multi-part weapon `riders`), Life Domain healing bonuses (Disciple of Life, Blessed Healer, Preserve Life), Protection from Poison, and explicit `dnd_apply(drop_concentration)` cleanup for derived states and zones.
- **Extensible rule engine (`dnd_rule`) & `dnd-rule-extension` skill**: hot-registers `campaign`- or `global`-scoped custom attack, on-hit rider, defense/resistance, save, aura, and healing hooks evaluated by a sandboxed no-`eval` formula parser, paired with the bundled `dnd-rule-extension` skill guide for table house rules and third-party supplements (such as Warcraft 5e, signature weapons, and destiny passives).
- **Chibi sticker creation & registration skill (`qqbot-sticker-maker`)**: bundled skill and offline `sharp`-powered `sticker-cli.cjs` tool supporting 1024 alignment grids, red/cyan overlay diffs, local patch splicing, white-background flood matting with enclosed-pocket detection, native-alpha export, 1:1 light/dark 256px previews, and atomic `stickers/index.json` registration.

### Fixed

- **Combat subagent final-round narration cutoff**: fixed combat ending transitions via `dnd_initiative(action="end")` handing control back before broadcasting the closing turn's rolls and outcome; the subagent now narrates the final round to the group before returning the post-combat handoff to the main DM.
- **Model failover restart desync**: fixed `ModelWatch` starting out of sync when restarting on a backup channel with `modelFailover` enabled, preventing recovery back to primary, and automatically clears stale persisted `failover` markers when `modelFailover` is disabled.
- **Combat subagent context growth & group history cursor continuity**: suppressed optional host runtime contexts via `suppressRuntimeContext` and forced `required: true` runtime contexts (`qqbot:dnd-state` / `qqbot:sticker-additions`) to return empty for combat child sessions (preventing per-step `Current runtime context` re-emissions), injecting a compact delta-only `combatStateSnapshot` once per turn only when combatant state changes, and deduplicating redundant hit-die keys in `resourceTag`; disabled both host-level automatic/overflow compaction (`compaction.compactIfNeeded`) and plugin `maybeAutoCompact` for disposable combat subagents so active fights are never summarized away or cache-busted mid-combat; pinned `SessionManager.sessionIdFor` to the main session ID so combat handoffs and failovers never flush full group chat history; and added multi-tier subagent failover (`combatAgent -> modelFailover backup -> subagent reusing the main DM's effective model route -> main DM`) with cross-model `reasoningEffort` isolation.
- **Combat resolution guardrails, Chinese alias unification & `Slow` automation**: `dnd_apply` rejects simultaneous `damage` and `heal` arguments in the same call, adds bonus-action spellcasting economy reminders, and filters negated phrases (such as "cannot take opportunity attacks") from `reactionsOf` trait scanning; completes 5e `缓慢术`/`迟缓术` automation (-2 AC, halved speed, -2 DEX saves, blocked reactions/opportunity attacks, and multi-attack reminder), unifies multi-edition Chinese spell/condition/zone/aura/trait aliases across lookup and mechanics engines, and forwards `global`-scoped custom hazard auras to `/dnd status` and `/dnd map` rendering.

## [0.6.0] - 2026-11-16

### Added

- **D&D 5e AI Dungeon Master (`/dnd` and 17 `dnd_*` tools)**: adventure modules (dungeon & town hub modes), character sheets with unified spell/feature/item kit buttons, SRD lookup, grid battlefield pathfinding & AoE coverage, fog-of-war player maps and PNG/emoji battlemaps, chronicle ledger, backstory hooks, check-in roster, and snapshot undo.
- **Structured 5e condition engine & turn ledger**: automatic PHB condition, exhaustion (1–6), concentration, and combat state modifiers (advantage/disadvantage, AC/save dice, speed zeroing, prone half-speed stand-up, rage/petrified resistance) with single-line turn ledgers and `ignore_state_mods` escape hatches.
- **Staged reaction windows & targeted undo**: multi-stage reaction prompts (`foe_attacks`/`attacked`, `enemy_crit`, `damaged`) with one-time server authorization tokens; `dnd_undo` supports `steps`, `#R` roll IDs, and initial placement rollback without wiping combat initiative.
- **Dedicated combat subagent, automatic channel failover & rehearsal sandbox**: optional isolated combat subagent handoff with automatic post-combat delta/ledger summaries; automatically switches to the `modelFailover` backup route on 429 quota or upstream errors (or hands back cleanly to the main DM with failure reasons while suppressing raw error spam in chat), plus `rehearsal=true` dream/sparring fights that restore pre-combat state on completion.
- **Module authoring skill (`dnd-module-authoring`)**: bundled agent skill and guide for authoring adventure modules.
- **DSH plugin management**: install, enable/disable, and configure `dsh-dungeon-master` from the DSH Web Plugins page and the bundle detail form, without hand-editing profile files.
- **More editable settings**: group reply probability, group history size, session idle timeout, owner openid, and file-access allowlist / sensitive paths.
- **Automatic sticker collection**: the bot decides — based on how it feels about an image — whether to call `qqbot_save_sticker`; the tool deduplicates by content hash, updates `stickers/index.json`, and injects the new sticker into later turns' catalog, so the fixed persona table no longer needs manual edits.
- **Media with caption**: `qqbot_send_file` now accepts `caption`, so an image/video/file and the full reply can be sent as one rich-media message; the QQ-session prompt prefers caption over a separate text reply.
- **Bilibili read-only tools**: added `bili_search`, `bili_video`, `bili_comments`, `bili_subtitle` and QR login `bili_login` / `bili_login_check`; read-only, credentials stored locally, no comment/upload/DM write tools.
- **Native image input**: added the `deepseek-native` pi-ai route (`deepseek-flash`, text+image) and `vision.native`; QQ inbound images are committed as attachments and passed as ImageBlocks to the main model, skipping the `qqbot_describe_image` transcription. The tool remains as the OCR/chart fallback.
- **Automatic schedule migration after `/new`**: `/new` captures the old session's active daily/weekly/every schedules and injects a `schedule_list` / `schedule_create` rebuild instruction into the new session's first message; one-shot after/at tasks are not migrated.
- **Meme/sticker matching**: added `qqbot_match_sticker` (SHA-256 against the local `stickers/index.json`) plus a `meme-recognition` skill that falls back to OCR + KnowYourMeme/Moegirlpedia/Baidu/Bilibili text search. Exact hash only for now; perceptual hash is a follow-up.
- **Shared notes (long-term memory)**: Markdown under `notes.root` (default `cwd/notes`) is memory shared by all sessions; relevant sections are auto-recalled into each message, plus `qqbot_notes_search` / `qqbot_notes_save` tools. Local BM25 with Chinese bigrams, no vector service.
- **Group history images**: group memory records image URLs; on a trigger the latest 4 history images are downloaded, tagged `[图片#n]` and injected natively, so the bot can see images posted earlier.

### Changed

- **Config location**: in-app config moved from Settings → QQ Bot to Plugins → Installed plugins → `dsh-dungeon-master`; Settings keeps QR binding and status.
- **Linked installs**: profile resolution now uses `ctx.baseUrl`, `DSH_PROFILE_DIR`, and the installed link, fixing QR/config writes that could not locate the profile for local-path installs.
- **Runtime note**: in Web-plugin mode the bot shares the DSH Web process; do not run the standalone profile at the same time, or the same bot may open two connections.

### Fixed

- **Model ID clarification**: under `deepseek-official`, V4.1 Flash is `deepseek-flash`; `deepseek-v4-flash` belongs to the `deepseek-vision` route. This avoids keeping the old ID on the official route.
- **Long prompts failed to save**: raised the manual-config request body limit from 4KB to 256KB, so the config panel can save two full system prompts without `request body too large`.
- **Pseudo tool-call fallback**: when the model writes `qqbot_save_sticker` as text tags, the outbound layer strips the tags and executes the collection instead of sending XML to the user.
- **Pseudo send_file fallback**: `<qqbot_send_file>...` text tags are stripped by the outbound layer and do not trigger a second send.
- **Old session lost after `/new`**: kept a retired-session mapping (`old sessionId → current session`) so a resumed old schedule still routes to the current QQ conversation; failed sends are queued and a `[上次未送达]` hint is injected on the next user message for a resend.
- **Desktop pet balance with `deepseek-native`**: registered a matching balance provider via `petApi7340.balance.register` (`/user/balance` + `DEEPSEEK_API_KEY`) with the DeepSeek peak/idle tier, so switching to native no longer shows `unsupported`.
- **Approval card failed**: pending is now registered before the card is sent (race fix); stale cards/plugin-reload clicks say “审批已失效” instead of showing a QQ approval failure.

### Security

- **Hardened permissions**: an empty allowlist no longer degrades to `['*']` (fail-closed); `/model` and `/preset` changes are owner/admin-only; approval buttons accept only owner/admin clicks; added `adminOpenids`.
- **Bilibili login permission**: `bili_login` / `bili_login_check` are c2c owner/admin-only and rejected in groups; when a credential exists, `bili_subtitle` is also c2c owner/admin-only; search/video/comments now use guest mode and do not consume the owner's account.

### Documentation

- README covers the Web-plugin workflow, file-access settings, automatic sticker collection, and safe-commit guidance; `.gitignore` / `.npmignore` now exclude runtime media and the local sticker pack.

## [0.5.2] - 2026-10-12

### Fixed

- **Fixed clean installs failing to activate**: 0.5.1 shipped with the old SDK range (`^1.0.4`), so clean installs resolved 1.0.4 and the disconnect logging feature crashed at startup (`TypeError`), failing plugin activation. The range is now `^1.0.5`.
- **Graceful degradation on stale SDKs**: environments that still carry an older SDK now skip the disconnect listener with an upgrade hint instead of failing activation.

## [0.5.1] - 2026-10-12

### Added

- **In-app QR binding**: bind your bot entirely from the DSH Desktop / Web settings page — scan with your phone's QQ or enter the AppID / AppSecret manually, with live binding status; the sidebar opens a guided page automatically while unbound. Credential rotation and unbinding are one click away.
- **In-app config panel**: no more hand-editing files — c2c/group access control (open, allowlist, disabled), mention-required in groups, streaming, tool-result display, model overrides and extra prompts, all applied automatically on save.

### Improved

- **Upgraded the QQ Bot SDK to 1.0.5**: disconnects are now logged with the reason and whether the bot will recover on its own, and a connection that can never be established fails fast with a clear reason instead of waiting forever.

## [0.5.0] - 2026-09-08

### Added

- **Image understanding**: send images to the bot and it will automatically understand their content (screenshots, photos, charts, etc.), and can analyze them together with text instructions.
- **File sending**: the bot can send local files (documents, images, etc.) directly to you, no longer limited to plain-text replies.
- **Proactive questions**: when the bot encounters uncertain information, it proactively asks you questions, letting you pick an answer with a single tap for smoother interaction.
- **Action confirmation**: before performing sensitive or critical operations, the bot requests confirmation, which you approve or block via "Allow/Deny" buttons.
- **Session compaction**: new `/compact` command to compress the current session history in one step, preserving context while freeing space — ideal for very long conversations.
- **Preset switching**: new `/preset` command to view or switch the bot's persona/behavior preset.
- **Network latency test**: upgraded `/bot-ping` to return network transport time and plugin processing time, making it easier to diagnose connection latency.

### Improved

- Long-task execution timeout extended to 30 minutes, so complex tasks are no longer interrupted mid-way.
- Direct and group chats now receive more context-appropriate system prompts.
- Failed proactive message pushes automatically fall back to passive replies, reducing "the bot didn't respond" situations.
- Media files such as images are automatically cleaned up after use, avoiding long-term disk usage.

### Fixed

- Fixed the `/stop` command not actually aborting in-progress generation (it was previously a no-op).
- Fixed the registration order of the approval channel, ensuring confirmation requests are captured and handled correctly.

### Documentation

- README updated with the new `/preset` and `/compact` commands, plus QR-code upgrade guidance.

## [0.4.0] - 2026-08-16

### Added

- **QR link**: when the QR code renders incorrectly, you can click the link printed in the terminal to complete scanning in a browser.

### Improved

- Supports auto-saving QR credentials on Windows (previously failed due to path issues).
- When auto-saving credentials fails, it now clearly guides manual configuration instead of silently dropping existing config.

### Documentation

- Added QR-code screenshots and upgrade guidance.

## [0.3.0] - 2026-08-15

### Added

- **File understanding**: send a file to the bot and it will automatically download and understand its contents, supporting extract, read, analyze, and more.
- **Streaming replies**: replies are displayed incrementally in real time, no need to wait for full generation — a smoother, more natural experience.
- **Visible progress**: when the bot runs tasks (running commands, reading/writing files), you can see what it is doing — no longer a "black box".
- **Error feedback**: when a task ends abnormally, the bot clearly explains the reason, no more "half replies" or "no response at all".

### Improved

- Correctly displays the speaker's nickname in group chats instead of an unreadable string.
- Automatically clears group chat history after replying to avoid cross-conversation interference.
- Voice messages are recognized and kept as text only, without extra invalid links.
- The bot now "actually gets things done": for requests like "download, extract, install", it executes real tool actions instead of just restating the steps.

### Fixed

- Fixed the bot being unable to read/write files (the working directory was misconfigured).
- Fixed duplicate content and too-few chunks in streaming replies.

## [0.1.0] - 2026-08-14

### Added

- **First release**: QQ bot integrated with an AI assistant, supporting direct and group chats.
- **Model switching**: supports switching between different AI models.
- **Common commands**: built-in help, status query, session management, and more.
- **QR binding**: bind the bot by scanning a QR code on first use, with simple setup.

### Fixed

- Fixed config parsing issues.
