# DSH Dungeon Master

English | [简体中文](./README.md) | [Agent installation and migration guide](./docs/AGENT_GUIDE.md) | [Changelog](./CHANGELOG_EN.md)

Run D&D 5e in a QQ group with DeepSeek Harness (DSH). Players describe what they do, tools roll the dice and update character sheets, and the AI Dungeon Master (DM) narrates the outcome. This fork of [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot#readme) uses the same plugin ID, `im-qqbot`. Do not enable it alongside `@tencent-connect/dsh-qqbot` in the same profile.

## Quick start

Current version `0.15.0` (requires Node `>=20.3.0` and DSH `>=0.1.0-rc.6 <1.0.0`). See the [migration guide](./docs/AGENT_GUIDE.md) for cross-version upgrades or migrating from `@tencent-connect/dsh-qqbot` while preserving credentials, and the [changelog](./CHANGELOG_EN.md) for release notes.

**Upgrading from 0.15.0 to the unreleased source build**　Before saving settings, move the aliases you still use from `replyDesire.names` to the [default group persona](./docs/AGENT_GUIDE.md#persona-migration). Image generation and delivery now use separate tools. Update existing scripts using the [media migration checklist](./docs/AGENT_GUIDE.md#image-delivery).

**Bundled D&D plugin (unreleased source build)**　Keep your existing `dnd.enabled`, adventures and saves. Install the main package once and keep a single profile entry. Clean old build outputs before rebuilding from source. See the [upgrade checks](./docs/AGENT_GUIDE.md#dnd-plugin).

**Bundled image plugin (unreleased source build)**　Image search, reverse search and generation keep their existing switches. No extra installation or profile changes are needed. See the [upgrade checks](./docs/AGENT_GUIDE.md#image-plugin).

**Per-persona models (unreleased source build)**　`/model` and `/effort` remember your choice for each persona in each chat. Changing an inactive persona’s model in Web updates its binding. Opening its history leaves the binding intact. An existing chat preference goes to the active persona on first use. See [migration and reset](./docs/AGENT_GUIDE.md#persona-model).

**Persona consultation (0.15.0 → unreleased source build)**　`personaConsult` stays off by default. In an owner DM, ask “Who can I consult?” The model uses `qqbot_persona_query` without waking another persona. On explicit request it can ask a previously used persona one question without switching sessions. The recipient retains the exchange in its history. Only the initiating persona replies to QQ. See [requirements and checks](./docs/AGENT_GUIDE.md#persona-consult).

**DSH compatibility**　Tested with `0.1.0-rc.8`, `0.2.0-rc.2`, `0.2.1-rc.5`, `0.2.2-rc.5` and `0.4.0-rc.1`. The 0.4 Web checks covered plugin loading, QQ sign-in and heartbeat, restored sessions and the model catalog. Use a separate `DSH_HOME` when switching host versions and retain the original directory as a backup.

**Upgrading from 0.14.1**　Review the [voice, archive and mid-turn settings](./docs/AGENT_GUIDE.md#voice-and-turns). With media enabled, compatible models receive original QQ audio by default, even when online transcription is off. Set `asr.native: false` to disable direct audio input. Daily extraction and weekly review are off by default. Use `/queue text` or `/steer text` to override the mid-turn policy for one message.

### Option 1: Give this installation prompt to your AI agent

```text
Follow docs/AGENT_GUIDE.md to install or upgrade dsh-dungeon-master (im-qqbot).
Confirm the target profile and version. Back up the configuration and preserve credentials, the owner and access lists. Keep secrets out of chat and logs.
Check that the plugin loaded. Ask me before restarting or when a QR scan or owner confirmation is needed. Verify with /bot-ping and /bot-doctor.
```

Without a checkout, share the [installation guide](https://github.com/SuperChipper/dsh-dungeon-master/blob/main/docs/AGENT_GUIDE.md) with the agent.

### Option 2: Install from the command line

Install from npm into the `web` profile:

```bash
dsh plugin --profile web add dsh-dungeon-master
```

Or build from a source checkout and mount it in the same profile:

```bash
pnpm install && pnpm build
npx @deepseek-ai/dsh plugin --profile web add /path/to/dsh-dungeon-master
npx @deepseek-ai/dsh --profile web
```

After an upgrade or rebuild, follow the [activation check](./docs/AGENT_GUIDE.md#让新版插件生效) to reload via Plugin Manager, or restart `dsh` if it reports `restart-required` or lacks hot replacement (refreshing the browser alone does not update the backend). Enabling Programmatic Tool Calling (PTC, or Code mode) in DSH lets the DM check a sheet, roll an attack and spend a resource in one call. PNG maps require `sharp`; audio and video processing use `ffmpeg` and `ffprobe`.

### Start a game

1. In DSH Web under Plugins → QQ Bot, scan the binding QR code or enter the AppID and AppSecret in settings.
2. In the unreleased source build, confirm the account that scanned the QR code to set it as owner and add it to the private chat allowlist. Disabled private chats stay disabled. Rebinding keeps the existing owner and allowlist. With `0.15.0`, manual credentials or no scanner ID, use `/bot-me` to set your personal `openid` and review private chat access.
3. Invite the bot to the group and mention it in the same message as `/dnd start`. With buttons enabled, the game starts once everyone checks in or someone presses Start. Mention the bot to act: "I sneak up to the door and listen." There is no need to switch presets.

## Campaigns

### Rulings and saves

Each player character is bound to a QQ player, who can lend control to a teammate or the DM. Players confirm reactions such as opportunity attacks with a button or an explicit reply. Combat follows initiative and tracks distance on square or hex maps. It accounts for mounts, flight and persistent areas. Players see descriptions of enemy wounds; routine status reports omit monster AC, HP and difficulty classes.

Each group's campaign is saved locally. You can undo the last 40 changes or save named checkpoints. Pausing preserves unfinished combat and lets the DM prepare the next session in private; each archived campaign keeps its own progress and checkpoints.

### Common commands

| Command | Use |
|---|---|
| `/dnd start [module-id] [5e\|5r]` | Start or resume a campaign. Existing saves keep their ruleset. |
| `/dnd new [module-id] [blank] [5e\|5r]` | Archive the old game and carry the character sheets over. Add `blank` for fresh sheets. |
| `/dnd end [summary]`, `/dnd switch [number]` | Pause before switching saves. Omit the number to list archives; use `/dnd start` to resume. |
| `/dnd ruleset [5e\|5r]` | Show the ruleset or switch between the 2014 and 2024 rules outside combat. |
| `/dnd status`, `/dnd map [battle\|explore]` | Show party status, combat positions, or explored rooms. Text maps work without PNG support. |
| `/dnd scene [party]`, `/dnd map room [room] [grid]`, `/dnd map puzzle [grid]` | Show a public view of your room or the main party, a shared local map, or a previously published puzzle. |
| `/dnd handouts`, `/dnd handout <number or title>` | List or replay only successfully delivered player sheets. |
| `/dnd checkin`, `/dnd delegate [target]` | Repost check-in buttons or lend your character to a teammate or `dm`. Use `none` to take back control. |
| `/dnd checkpoint [name\|list]` | Save a named checkpoint or list existing ones. |
| `/dnd undo [list\|N\|cp-id\|name]` | Inspect undo history, roll back N changes, or restore a checkpoint. |
| `/dnd combat` | Show the model and token usage for the last combat agent run. |
| `/dnd dungeons`, `/dnd search <term>`, `/dnd spells [class]` | List modules or get wiki links for a rule or class spell list. |

### Combat agent

The main DM normally handles combat. To use another model for fights, enable the combat agent in campaign settings and pick a provider and model already configured in DSH:

```yaml
dnd:
  combatAgent:
    enabled: true
    provider: <your-provider-id>
    model: <your-model-id>
    reasoningEffort: high
    contextChars: 8000
```

The main DM opens the fight, the combat agent runs the turns and can consult the DM privately without group terminal access, and the main DM takes over again afterward. Use `/dnd combat` to check usage.

### DM tools

| Tools | Use |
|---|---|
| `dnd_roll`, `dnd_check`, `dnd_apply` | Roll dice, resolve attacks and saves, and apply damage, healing, or reactions. |
| `dnd_character`, `dnd_resource`, `dnd_rest` | Manage sheets, spend resources, and take rests. |
| `dnd_initiative`, `dnd_position`, `dnd_consult_dm` | Advance turns and move combatants. Only the combat agent can consult the main DM privately. |
| `dnd_move`, `dnd_map`, `dnd_lookup`, `dnd_story` | Explore rooms, show maps, look up module entries, and trigger events. |
| `dnd_scene`, `dnd_handout` | Track landmarks, mechanisms, pins, and split-party rooms (publish with `share` once revealed); show registered player handouts. |
| `dnd_hook`, `dnd_chronicle`, `dnd_clock`, `dnd_faction` | Record character hooks and rulings; track events and faction relations. |
| `dnd_progress`, `dnd_undo`, `dnd_prepare`, `dnd_end` | Save progress, undo changes, prepare privately, and pause play. |
| `dnd_rule`, `dnd_srd` | Add campaign or global rules; look up SRD monsters and spells. |

QQ chats without a campaign do not load these tools. Paused campaigns keep a subset for looking up records, prep, and undo.

### Modules and settings

The Sunken Bell Abbey is a seven-room adventure for levels 1-3. Put custom JSON modules in `<dnd.root>/adventures/`, and run `npm run validate:adventures -- --strict` from a source checkout to validate them. Keep commercial modules out of the repository.

Draft battlemaps (`review: draft`) disable automatic formations and `near` placement until the DM draws terrain from the source map and text or places each unit with explicit `x/y` coordinates. Automatic placement avoids marked hazards. See [battlemap review](./docs/battlemap-authoring.md) (Chinese).

| Setting | Default | Use |
|---|---|---|
| `dnd.enabled` | `true` | Enable campaign commands and tools. |
| `dnd.defaultRuleset` | `5e` | Start games with the 2014 rules. Set to `5r` for the 2024 rules. |
| `dnd.root` | Empty string | Store modules and saves under `dnd/` in the working directory by default. |
| `dnd.turnButtons` | `true` | Send turn buttons if the bot has QQ button permission. |
| `dnd.interjections` | `true` | Let the DM comment according to group trigger settings without resolving actions. When off, the DM replies only to mentions. |
| `dnd.snapshotIntervalTurns` | `4` | Chat turns between routine full campaign updates for the DM. |
| `dnd.combatAgent.enabled` | `false` | Use a separate agent for combat. |

Further reading: [module authoring skill](./skills/dnd-module-authoring/SKILL.md), [format guide](./skills/dnd-module-authoring/guide.md), [custom rules](./skills/dnd-rule-extension/SKILL.md), [combat statistics](./skills/dnd-combat-stats/SKILL.md), and [how saves and undo work](./docs/dnd-long-lived-state.md).

## Other features

| Feature | Use |
|---|---|
| Sessions and context | Use `/new` to restart a session with the current tools or preset (recent dialogue and existing DSH summaries carry over right away, while older context fills in asynchronously); `/new blank` starts empty and stays isolated across persona switches. Neither deletes chat archives. DSH manages direct-message compaction by default, group turn-end compaction keeps recent messages, and manual `/compact` works as usual. Mid-turn, use `/steer <text>` to amend a request, `/stop` to abort, or `/unarchive` to restore an archived chat. |
| Group chat and personas | The bot can join a conversation based on probability or message content. Owners and admins can switch personas with `/persona`, and each persona keeps its own chat history. |
| Notes | `qqbot_notes` saves and searches notes. `qqbot_history_search` supports keywords and `regex`. Owners and admins can check usage in private via `/bot-notes`. Optional daily and weekly reviews send filtered owner DM excerpts to independently selected models (off by default). See [/learn](./skills/learn/SKILL.md) for draft review. |
| Stickers and images | Use `qqbot_sticker` with `save` to collect stickers and `match` to find an exact hash match. Generate images with `qqbot_image_gen`, then send selected files with `qqbot_send_file`. See [sticker making](./skills/qqbot-sticker-maker/SKILL.md) and [image generation](./skills/qqbot-image-studio/SKILL.md). Fan art search (`qqbot_fanart`) and reverse image search (`qqbot_reverse_image`) are off by default. |
| Files, voice, and video | `qqbot_send_file` sends attachments; with group history and media downloads enabled, `qqbot_fetch_file` fetches un-downloaded group attachments on demand using `qqfile:` references from history. `qqbot_speak` sends voice messages, `qqbot_transcribe` transcribes recordings, and `qqbot_describe_video` analyzes local videos and Bilibili links. |
| Maintenance | `/bot-me` returns your openid. Owners and admins can run `/bot-doctor [fix-schedules [dry]]` to check configuration and task migration (`fix-schedules dry` previews repairs), or `/bot-cleanup dry` and `/bot-cleanup run` to clean temporary files. Scheduled tasks can follow session or persona changes, and `modelFailover` configures a fallback model. After upgrading DSH from a source checkout, run `node scripts/check-persona-handoff-host.mjs <host-package-dir>` to verify persona handoff compatibility. |

### Permissions and privacy

The unreleased source build adds [`toolAccess.ownerPrivateFiles`](./docs/AGENT_GUIDE.md#owner-private-files), off by default. When explicitly enabled, the owner can use their own DM to send files from additional paths back to themselves or match and save stickers from those paths. **All personas share the sticker library, so saved images may appear in other chats.** Terminal permissions are unchanged.

In allowlist mode, an empty list grants no access. Restricted QQ chats have no terminal or subagent access. File access is limited to media, stickers, temporary storage, and `toolAccess.readRoots`, with sensitive paths blocked. Image-generation requests made in a group through `qqbot_access` need owner approval within 10 minutes and grant no terminal rights. Bilibili QR login (`qqbot_bili_auth`) is for owners and admins in private chat only.

Keep credentials in local profiles or environment variables, not in shared notes. The following local data directories are ignored at the repository root: `data/`, `media/`, `stickers/`, `notes/`, `dnd/`, and `tmp/`.

## Credits and license

This plugin retains the [upstream QQ plugin](https://github.com/tencent-connect/dsh-qqbot)'s MIT license and runs on [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness). Monster and spell data come from Wizards of the Coast's SRD 5.1 and 5.2 ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Rules searches use the [Huiji D&D wiki](https://dnd.huijiwiki.com/wiki/). The Bilibili support draws on [dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll) (MIT).

[MIT license](./LICENSE)
