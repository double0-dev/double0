# `d0` commands

What an agent may ask of double0 from its terminal. `d0-surface.test.ts` reads
the table: a namespace or verb without a row here fails the suite, so adding
one starts with deciding its tier.

## Tiers

1. Reads. Never asks.
2. Shows or drives something in the session. Asks where the notes say so.
3. Writes the user's data. Attributed to the agent, with Undo.
4. Starts or prompts another agent. Off by default, asks every time.

The switch is the project's, in Settings › Agent tools.

## Per command

| Command                                                                                          | Tier | Switch         | Notes                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------ | ---- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `d0 browser …`                                                                                   | 2    | `agentBrowser` | tabs of the session; another origin than its own asks first                                                                                                                                |
| `d0 commands list`                                                                               | 1    | commands       | names, commands, who added each                                                                                                                                                            |
| `d0 commands add <name> [--preview] -- <cmd>`                                                    | 3    | commands       | new name only; attributed; Undo                                                                                                                                                            |
| `d0 commands run <name>`                                                                         | 3    | commands       | only a command the user owns (added or kept by the user)                                                                                                                                   |
| `d0 commands remove <name>`                                                                      | 3    | commands       | attributed; Undo restores the row                                                                                                                                                          |
| `d0 open <file>[:line[:col]]`                                                                    | 2    | workspace      | file inside the session's folder; never activates the app                                                                                                                                  |
| `d0 tab new [--title T] [-- <cmd>]`                                                              | 2    | workspace      | plain tab free; with `<cmd>` asks once per session                                                                                                                                         |
| `d0 tab output <tab> [--lines N]`                                                                | 1    | workspace      | only tabs opened through `d0 tab new`                                                                                                                                                      |
| `d0 notify <text>`                                                                               | 2    | workspace      | plain text, capped, rate limited, the user's notification settings apply                                                                                                                   |
| `d0 sessions`                                                                                    | 1    | workspace      | this project's sessions: short id, name, status, branch                                                                                                                                    |
| `d0 servers`                                                                                     | 1    | workspace      | the session's detected dev servers                                                                                                                                                         |
| `d0 usage`                                                                                       | 1    | workspace      | this session's API-equivalent cost today and in all, its project since Monday                                                                                                              |
| `d0 tasks list [--column C]`                                                                     | 1    | tasks          | the local board only                                                                                                                                                                       |
| `d0 tasks add <title> [--column C] [--description D]`                                            | 3    | tasks          | attributed; Undo                                                                                                                                                                           |
| `d0 tasks move <#n> <column>`                                                                    | 3    | tasks          | attributed; Undo moves it back                                                                                                                                                             |
| `d0 session new --branch B --prompt P`                                                           | 4    | sessions (off) | asks every time; no nesting                                                                                                                                                                |
| `d0 session send <id> <text>`                                                                    | 4    | sessions (off) | asks every time; an idle session of the project                                                                                                                                            |
| `d0 session wait <id> [--timeout S]`                                                             | 1    | sessions (off) | status only                                                                                                                                                                                |
| `d0 device list`                                                                                 | 1    | devices        | every simulator, emulator and phone: id, name, platform, state, which are attached to this session and which is active                                                                     |
| `d0 device boot <device>`                                                                        | 2    | devices        | asks once per session and device; never opens a simulator or emulator window                                                                                                               |
| `d0 device attach <device>`                                                                      | 2    | devices        | attaches it to the session and makes it active; asks once per session and per device                                                                                                       |
| `d0 device install <path>`                                                                       | 2    | devices        | a `.app` (simulator) or `.apk` inside the session's folder or a build output folder (Xcode's derived data, Gradle's `build/`); any other path is refused; asks once per session and device |
| `d0 device launch <app id>`                                                                      | 2    | devices        | bundle id or package; restarts a running copy; asks once per session and device                                                                                                            |
| `d0 device open-url <url>`                                                                       | 2    | devices        | asks every time                                                                                                                                                                            |
| `d0 device tap <ref or label> [--id I] [--label L] [--at x,y]`                                   | 2    | devices        | asks once per session and device; answers the new screen                                                                                                                                   |
| `d0 device swipe <up, down, left, right, or --from x,y --to x,y>`                                | 2    | devices        | asks once per session and device; answers the new screen                                                                                                                                   |
| `d0 device type <text>`                                                                          | 2    | devices        | into the focused field; `--stdin` for anything with quotes                                                                                                                                 |
| `d0 device button <name>`                                                                        | 2    | devices        | home, lock, volume-up, volume-down; back on Android                                                                                                                                        |
| `d0 device snapshot [--root ref]`                                                                | 1    | devices        | the screen's elements with refs                                                                                                                                                            |
| `d0 device screenshot`                                                                           | 1    | devices        | PNG; prints its path                                                                                                                                                                       |
| `d0 device configure <setting> <value>`                                                          | 2    | devices        | appearance, text-size, location (emulators and simulators), status-bar clean / reset; asks once per session and device                                                                     |
| `d0 device wait [--label L] [--id I] [--gone] [--timeout S]`                                     | 1    | devices        | until an element shows or goes, or the screen settles                                                                                                                                      |
| `d0 device logs [--since T] [--level L] [--grep R] [--crashes] [--follow --until R --timeout S]` | 1    | devices        | the app's log ring                                                                                                                                                                         |

Most `device` verbs take `--device D`; `--stdin` reads long text and `--json`
prints data where `--help` lists them.

## Rules

- A verb that runs text an agent can shape is never on Claude's allow list.
- Automations are the user's: no verb creates, changes or turns one on.
- No verb shows a window or moves the keyboard.
