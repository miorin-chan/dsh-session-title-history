# Session title history

[简体中文](README.zh.md)

Open the session’s **⋯** menu and choose **Title history** to see the original title,
later edits, their timestamps, and which titles were generated automatically.
Click the pencil beside the current title to rename the session in the dialog.
The previous name stays in the history. Click **↗** beside a past title to make it current again.
These actions appear while the current connection may rename the session.
An Agent in the conversation can list, edit, or restore past titles through the `session_title_history` tool.
With **Watched sessions** or **Workspace Switcher** also enabled, search for past titles directly
in their sidebar or shortcut dialogs.

For DeepSeek Harness `0.2.2-rc.5` on Desktop and Web.
Enable **Session title history** in **Session Atlas**.
For a standalone install from source, run `npm ci` in the checkout to build the plugin,
then select that directory in **Plugins → Add plugin**.
Use one installation route per profile because both use the same plugin row.

History includes title events still present in the session log, including writes made before installation.
A manually requested regeneration is labeled by its generator.
DSH uses its rename API to append a number when it forks a session, so that entry also appears as **Manual edit**.

## Screenshots

The dialog shows the current title and earlier manual and generated titles.
The screenshots show the Chinese interface.

| | Light | Dark |
| --- | --- | --- |
| Title history dialog | ![Title history dialog with current and past titles in the light theme](docs/assets/screenshots/main-light.png) | ![Title history dialog with current and past titles in the dark theme](docs/assets/screenshots/main-dark.png) |

[Project documentation](docs/README.md)
