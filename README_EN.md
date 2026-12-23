# DSH Dungeon Master

English | [简体中文](./README.md) | [Agent installation and migration guide](./docs/AGENT_GUIDE.md)

Run D&D 5e in a QQ group with DeepSeek Harness (DSH). Players describe what they do, tools roll the dice and update character sheets, and the AI Dungeon Master (DM) narrates the outcome. This fork of [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot#readme) uses the same plugin ID, `im-qqbot`. Do not enable it alongside `@tencent-connect/dsh-qqbot` in the same profile.

## Quick start

The current version is `0.14.1`. Upgrading from `0.14.0` requires no data migration. DSH now handles direct message compaction by default. Group chats keep recent messages during turn-end compaction. Manual `/compact` is unchanged. See the [migration guide](./docs/AGENT_GUIDE.md) to restore the previous policy or upgrade from earlier versions, and the [changelog](./CHANGELOG_EN.md) for release notes.

After sharing two documents in a group, mention the bot and ask it to “revise the second document using the first.” If the files did not download automatically, the bot can use `qqbot_fetch_file` with the `qqfile:` references in group history. This requires group history and media downloads to be enabled.

Use `/new` to load the current tools or selected preset. Recent dialogue and existing DSH checkpoints are available immediately. Older context is added when ready. `/new blank` starts fresh, including across persona switches. Neither command deletes chat archives.

### Option 1: Give this installation prompt to your AI agent

```text
Install or upgrade the local DSH plugin dsh-dungeon-master (ID: im-qqbot).
1. Read docs/AGENT_GUIDE.md and follow its safeguards. Without a checkout, use https://github.com/SuperChipper/dsh-dungeon-master/blob/main/docs/AGENT_GUIDE.md. The npm package also includes node_modules/dsh-dungeon-master/docs/AGENT_GUIDE.md.
2. Confirm the target profile with me (default: web) and check for Node >=20.3.0 and DSH >=0.1.0-rc.6 and <1.0.0. If that profile has @tencent-connect/dsh-qqbot, back up ~/.dsh/profiles/<profile>/cordis.patch.yml before removing the conflicting package. Preserve existing credentials.
3. Run dsh plugin --profile <profile> add dsh-dungeon-master, or build the source before mounting it. When upgrading to 0.14.1, follow each migration checklist item. Back up the profile before editing. Use a YAML parser to merge only the im-qqbot config; preserve other entries and access lists.
4. Keep appSecret, apiKey and private voice_id values out of chat and logs. Confirm third-party endpoints, model IDs and key environment variable names with me.
5. Check that the plugin is active. Ask before restarting dsh, and only restart if required or hot replacement is unavailable. Scan the binding QR code in DSH Web under Plugins → QQ Bot. Use /bot-me to set my owner openid, then verify with /bot-doctor and a group /dnd start. Use /bot-doctor fix-schedules if scheduled tasks still point to an old persona.
```

### Option 2: Install from the command line

Requires Node `>=20.3.0` and DSH `>=0.1.0-rc.6 <1.0.0`. If the upstream package is installed, follow the [migration guide](./docs/AGENT_GUIDE.md) to back up the profile and preserve its credentials before removing that package. To install from npm in the `web` profile:

```bash
dsh plugin --profile web add dsh-dungeon-master
```

Or build from a checkout and mount it in the same profile:

```bash
pnpm install && pnpm build
npx @deepseek-ai/dsh plugin --profile web add /path/to/dsh-dungeon-master
npx @deepseek-ai/dsh --profile web
```

After an upgrade or rebuild, [check that the new plugin is active](./docs/AGENT_GUIDE.md#让新版插件生效). On Web profiles with hot module replacement, Plugin Manager can load changes to a locally linked package. Restart `dsh` if it reports `restart-required` or hot replacement is unavailable. Refreshing the browser alone does not update the backend.

To batch tool calls, enable Programmatic Tool Calling (PTC, or Code mode) in DSH. The DM can then check a sheet, roll an attack and spend a resource in one call. PNG maps require `sharp`; video processing uses `ffmpeg` and `ffprobe`.

### Start a game

1. In DSH Web under Plugins → QQ Bot, scan the binding QR code or enter the AppID and AppSecret in settings.
2. Invite the bot to your group. For owner access, send `/bot-me` and copy your personal `openid` into the owner setting. In a group, the command also returns the group's ID.
3. Send `/dnd start` in the group. With buttons enabled, the game starts once everyone checks in or someone presses Start. Mention the bot to act: "I sneak up to the door and listen." There is no need to switch presets.

## Campaigns

### Rulings and saves

Each player character is bound to a QQ player, who can lend control to a teammate or the DM. Players confirm reactions such as opportunity attacks with a button or an explicit reply. Combat follows initiative and tracks distance on square or hex maps. It accounts for mounts, flight and persistent areas. Players see descriptions of enemy wounds; routine status reports omit monster AC, HP and difficulty classes.

Each group's campaign is saved locally. You can undo the last 40 changes or save named checkpoints. Pausing preserves unfinished combat and lets the DM prepare the next session in private. Each archived campaign keeps its own progress and checkpoints.

### Common commands

| Command | Use |
|---|---|
| `/dnd start [module-id] [5e\|5r]` | Start or resume a campaign. Existing saves keep their ruleset. |
| `/dnd new [module-id] [blank] [5e\|5r]` | Archive the old game and carry the character sheets over. Add `blank` for fresh sheets. |
| `/dnd end [summary]`, `/dnd switch [number]` | Pause before switching saves. Omit the number to list archives; use `/dnd start` to resume. |
| `/dnd ruleset [5e\|5r]` | Show the ruleset or switch between the 2014 and 2024 rules outside combat. |
| `/dnd status`, `/dnd map [battle\|explore]` | Show party status, combat positions or explored rooms. Text maps work without PNG support. |
| `/dnd scene [party]`, `/dnd map room [room] [grid]`, `/dnd map puzzle [grid]` | Show a public view of your room or the main party, a shared local map or a previously published puzzle. |
| `/dnd handouts`, `/dnd handout <number or title>` | List or replay only successfully delivered player sheets. |
| `/dnd checkin`, `/dnd delegate [target]` | Repost check-in buttons or lend your character to a teammate or `dm`. Use `none` to take back control. |
| `/dnd checkpoint [name\|list]` | Save a named checkpoint or list existing ones. |
| `/dnd undo [list\|N\|cp-id\|name]` | Inspect undo history, roll back N changes or restore a checkpoint. |
| `/dnd combat` | Show the model and token usage for the last combat agent run. |
| `/dnd dungeons`, `/dnd search <term>`, `/dnd spells [class]` | List modules or get wiki links for a rule or class spell list. |
| `/bot-me`, `/bot-doctor [fix-schedules [dry]]` | Get your openid. Owners and admins can check configuration and tasks; `fix-schedules dry` previews repairs. |
| `/steer <text>`, `/stop`, `/unarchive` | Amend a request mid-turn, stop the current reply or restore an archived chat. |

### Combat agent

The main DM normally handles combat. To use another model for fights, enable the combat agent in campaign settings. Choose a provider and model already configured in DSH:

```yaml
dnd:
  combatAgent:
    enabled: true
    provider: <your-provider-id>
    model: <your-model-id>
    reasoningEffort: high
    contextChars: 8000
```

The main DM opens the fight. The combat agent runs the turns and can consult the DM privately without group terminal access. The main DM takes over again after the fight. Use `/dnd combat` to check usage.

### DM tools

| Tools | Use |
|---|---|
| `dnd_roll`, `dnd_check`, `dnd_apply` | Roll dice, resolve attacks and saves, and apply damage, healing or reactions. |
| `dnd_character`, `dnd_resource`, `dnd_rest` | Manage sheets, spend resources and take rests. |
| `dnd_initiative`, `dnd_position`, `dnd_consult_dm` | Advance turns and move combatants. Only the combat agent can consult the main DM privately. |
| `dnd_move`, `dnd_map`, `dnd_lookup`, `dnd_story` | Explore rooms, show maps, look up module entries and trigger events. |
| `dnd_scene`, `dnd_handout` | Record in the acting character’s room, share explicitly, use numbered interactions and publish registered player sheets. |
| `dnd_hook`, `dnd_chronicle`, `dnd_clock`, `dnd_faction` | Record character hooks and rulings; track events and faction relations. |
| `dnd_progress`, `dnd_undo`, `dnd_prepare`, `dnd_end` | Save progress, undo changes, prepare privately and pause play. |
| `dnd_rule`, `dnd_srd` | Add campaign or global rules; look up SRD monsters and spells. |

QQ chats without a campaign don't load these tools. Paused campaigns keep a subset for looking up records, prep and undo.

Draft battlemaps require a DM-authored terrain layout or explicit x/y coordinates. Automatic formations and near-placement avoid marked hazards and are disabled on drafts. See [battlemap review](docs/battlemap-authoring.md) (Chinese).

### Modules and settings

The Sunken Bell Abbey is a seven-room adventure for levels 1–3. Put custom JSON modules in `<dnd.root>/adventures/`. To check a module from a source checkout, run `npm run validate:adventures -- --strict`. Keep commercial modules out of the repository.

| Setting | Default | Use |
|---|---|---|
| `dnd.enabled` | `true` | Enable campaign commands and tools. |
| `dnd.defaultRuleset` | `5e` | Start games with the 2014 rules. Set to `5r` for the 2024 rules. |
| `dnd.root` | Empty string | Store modules and saves under `dnd/` in the working directory by default. |
| `dnd.turnButtons` | `true` | Send turn buttons if the bot has QQ button permission. |
| `dnd.interjections` | `true` | Let the DM comment according to group trigger settings without resolving actions. When off, the DM replies only to mentions. |
| `dnd.snapshotIntervalTurns` | `4` | Chat turns between routine full campaign updates for the DM. |
| `dnd.combatAgent.enabled` | `false` | Use a separate agent for combat. |

For custom adventures, see the [module authoring skill](./skills/dnd-module-authoring/SKILL.md) and [format guide](./skills/dnd-module-authoring/guide.md). See also [custom rules](./skills/dnd-rule-extension/SKILL.md), [combat statistics](./skills/dnd-combat-stats/SKILL.md) and [how saves and undo work](./docs/dnd-long-lived-state.md).

## Other features

| Feature | Use |
|---|---|
| Group chat and personas | The bot can join a conversation based on probability or message content. Owners and admins can switch personas with `/persona`. Each persona keeps its own chat history. After changing hosts, run `node scripts/check-persona-handoff-host.mjs <host-package-dir>` from a built checkout to check handoff compatibility. |
| Notes | `qqbot_notes` saves and searches shared or chat-specific notes. Owners and admins can inspect note usage in private with `/bot-notes`. See [/learn](./skills/learn/SKILL.md) for draft review. |
| Stickers and images | Use `qqbot_sticker` with `save` to collect stickers and `match` to find an exact hash match; generate images with `qqbot_image_gen`. See [sticker making](./skills/qqbot-sticker-maker/SKILL.md) and [image generation](./skills/qqbot-image-studio/SKILL.md). Fan art search (`qqbot_fanart`) and reverse image search (`qqbot_reverse_image`) are off by default. |
| Voice and video | `qqbot_send_file` sends attachments, `qqbot_speak` sends voice messages and `qqbot_transcribe` transcribes recordings. `qqbot_describe_video` accepts local videos and Bilibili links. |
| Maintenance | Owners and admins can preview temporary file cleanup with `/bot-cleanup dry` and run it with `/bot-cleanup run`. Scheduled tasks can follow a change of chat session or persona. Use `modelFailover` to configure a fallback model. |

### Permissions and privacy

In allowlist mode, an empty list grants no access. Restricted QQ chats have no terminal or subagent access. File access is limited to media, stickers, temporary storage and `toolAccess.readRoots`. Sensitive paths are blocked in these chats. Image-generation requests made in a group through `qqbot_access` need owner approval within 10 minutes and grant no terminal rights. Bilibili QR login (`qqbot_bili_auth`) is for owners and admins in private chat only.

Keep credentials in local profiles or environment variables, not in shared notes. The following local data directories are ignored at the repository root: `data/`, `media/`, `stickers/`, `notes/`, `dnd/` and `tmp/`.

## Credits and license

This plugin retains the [upstream QQ plugin](https://github.com/tencent-connect/dsh-qqbot)'s MIT license and runs on [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness). Monster and spell data come from Wizards of the Coast's SRD 5.1 and 5.2 ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Rules searches use the [Huiji D&D wiki](https://dnd.huijiwiki.com/wiki/). The Bilibili support draws on [dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll) (MIT).

[MIT license](./LICENSE)
