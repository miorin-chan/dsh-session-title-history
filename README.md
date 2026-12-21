# Session title history

[简体中文](README.zh.md)

Open the session’s **⋯** menu and choose **Title history** to see the original title,
later edits, their timestamps, and which titles were generated automatically.
Click the pencil beside the current title to rename the session in the dialog.
The previous name stays in the history. Click **↗** beside a past title to make it current again.
These actions appear while the current connection may rename the session.
An Agent in the conversation can list, edit, or restore past titles through the `session_title_history` tool.
The dialog shares one global overlay slot with the workspace switcher's session
and workspace dialogs and the Activity hub dialog.
While you are not editing a title, their shortcuts replace it and closing restores focus to where you opened it;
while you are editing or saving, those shortcuts leave it alone.

To search for past titles in the sidebar, enable **Watched sessions** or **View archived chats**.
Either plugin works on its own with title history.
**Workspace Switcher** also searches past titles in the **Mod+K** session list and the **Mod+Shift+K** workspace tree.
Each search respects its archive filter.

History includes title events still present in the session log, including writes made before installation.
A manually requested regeneration is labeled by its generator.
DSH uses its rename API to append a number when it forks a session, so that entry also appears as **Manual edit**.

## Installation

Requires DeepSeek Harness `>=0.3.0-alpha.1 <0.3.1-0` on Desktop or Web.
Enable **Session title history** in **Session Modular Improvement Plan**
or select the built plugin directory under **Plugins → Add plugin**.
Use one installation route per profile because both use the same plugin row.
The build includes the shared search code.
No separate library installation is needed.

## Build from source

Use Node.js 22.18 or later and pnpm. Place the shared library checkouts at `../../packages/dsh-session-list`
and `../../packages/dsh-global-overlay` relative to this plugin directory.
Run these commands from the plugin directory.

```sh
pnpm --dir ../../packages/dsh-global-overlay install --frozen-lockfile
pnpm --dir ../../packages/dsh-session-list install --frozen-lockfile
pnpm install --frozen-lockfile
```

## Screenshots

The dialog shows the current title and earlier manual and generated titles.
The screenshots show the Chinese interface.

**Title history dialog**

<picture> <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/main-dark.png"> <img width="397"
alt="Title history dialog with current and past titles" src="docs/assets/screenshots/main-light.png"> </picture>

[Project documentation](docs/README.md)
