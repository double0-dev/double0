# double0

A desktop workspace for coding agents. Run Claude Code, Codex, OpenCode or any
other terminal agent in parallel sessions, each in its own git worktree, and
see at a glance which one is working, which one is done and which one needs
you.

Free, open source, no account. Your projects, sessions and tokens stay on your
computer.

![double0: projects and sessions with what each agent is doing, the editor, and a dev server running in the Commands dock](.github/screenshots/workspace.png)

**[Download the latest release](https://github.com/double0-dev/double0/releases/latest)** ·
[Website](https://double0.dev) ·
[Report a bug](https://github.com/double0-dev/double0/issues)

## What it does

- **Parallel agent sessions** with live status, in worktrees of their own.
  Terminals run in a background process, so they survive closing the app.
- **Agents that see what they build**: a browser tab and iPhone / Android
  simulators beside the terminal, which an agent can drive with the `d0`
  command - with your permission.
- **A full git client**: commit, push, graph, merge, review comments sent back
  to the agent, pull and merge requests, CI runs.
- **An editor** with language servers, a file explorer, and search across
  everything.
- **Your own servers**: run sessions on a machine you reach over ssh.
- **A task board and Jira**, saved commands, usage and cost per session.

## Screenshots

| Files and editor                                                                     | Git                                                                                       |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| ![The file explorer beside the editor](.github/screenshots/explorer.png)             | ![Branches and worktrees, the commit graph and staged files](.github/screenshots/git.png) |
| **Tasks**                                                                            | **Pipelines**                                                                             |
| ![The task board with the agent working on each card](.github/screenshots/tasks.png) | ![CI runs with their status and stages](.github/screenshots/pipelines.png)                |

## Platforms

| Platform                     | State                                                                    |
| ---------------------------- | ------------------------------------------------------------------------ |
| macOS (Apple silicon, Intel) | Signed and notarized, updates itself                                     |
| Windows (x64), Linux (x64)   | **Preview**: less tested, unsigned on Windows, updates by a new download |

You bring your own agents: double0 runs the CLIs you already have installed and
signed in to.

## Build from source

You need Node 22 (`.nvmrc`), pnpm (`corepack enable`) and a C++ toolchain for
the terminal module: the Xcode command line tools on macOS, the Visual Studio
Build Tools and Python on Windows, `build-essential` and Python on Linux.

```bash
pnpm install      # also compiles the terminal module for Electron
pnpm dev          # the app, with hot reload
pnpm quality      # types, lint, format, tests - what CI runs
pnpm build:unpack # a packaged app in dist/
```

No `.env` file, key or account is needed.

**A build you make yourself is a local build**: a red icon, a DEV badge, its own
data folder (`double0-desktop-dev`), no updates. It runs
beside an installed double0 without touching its data.

## Layout

```
src/          the workspace: windows, terminals and their background process,
              git, files, search, editor, sessions
pro/          the rest of the features (git client, browser, devices, chat,
              servers, tasks, Jira, CI, usage), plugged into src/ through four
              entry points
pro/docs/     architecture, releasing, what agents may ask through d0
scripts/      build and release checks, agent CLI probes
patches/      changes to two dependencies, applied at install
```

`pro/` is a historical name: it was once a paid edition. It is open source like
everything else here, and will be folded into `src/`.

Start with [the architecture](pro/docs/ARCHITECTURE.md). The detailed rules and
hard-won gotchas are in [.claude/CLAUDE.md](.claude/CLAUDE.md) and
[pro/CLAUDE.md](pro/CLAUDE.md) - written for coding agents, useful for people.

## Privacy

- No account, no analytics, no usage statistics, no crash reports.
- An official build asks GitHub for new releases. GitHub sees your IP address,
  as with any download, and the check carries a random id and your platform.
  You can turn the automatic check off.
- The commit graph shows authors' pictures: it asks gravatar.com with a hash of
  each author's e-mail address, or the hosting service you connected.
- Some features download when you use them: language servers and chat agents
  from the npm registry, the list of chat agents from the Agent Client Protocol's registry,
  Node.js for a server you add. On Windows and Linux the spell checker may
  download a dictionary from Google.
- What you connect (GitHub, GitLab, Jira) is contacted directly from your
  computer, with tokens encrypted by your system's keychain.

## Contributing

Bug reports and pull requests are welcome - see
[CONTRIBUTING.md](CONTRIBUTING.md). Please report a vulnerability privately:
[SECURITY.md](SECURITY.md).

Coming from double0 Core? It kept its data in a folder of its own: use
Settings › Export there and Import here.

## License

[Apache License 2.0](LICENSE). Third-party code in this repository is listed in
[NOTICE](NOTICE), and every package the app ships with in Settings › General ›
Open-source licences.

The double0 name and logo are not part of that license (its section 6): a build
you distribute needs a name and an icon of its own.
