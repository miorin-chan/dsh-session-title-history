# 会话标题历史

[English](README.md)

打开会话的 **⋯** 菜单，选择 **标题历史**。
弹窗显示首次命名、历次修改、写入时间，以及标题由用户手动输入还是系统生成。
点击首行当前标题旁的铅笔，在弹窗内修改会话名称。保存后，原名称进入标题历史。
点击旧标题旁的 **↗** 可把它设回当前标题。有权重命名会话时才显示这些操作。
对话中的 Agent 也能用 `session_title_history` 工具列出、编辑或设回旧标题。
弹窗与工作区切换器的会话、工作区弹窗及中控台浮窗共用同一个全局浮层位置。
未在编辑标题时，按这些弹窗的快捷键会切换到对应弹窗，关闭后焦点回到打开前的位置；编辑或保存标题期间，
这些快捷键不会切走弹窗。

搭配 **常驻会话** 或 **查看归档会话** 中的任意一个，即可在侧栏搜索旧标题。
启用 **工作区切换** 后，也可在 **Mod+K** 会话列表和 **Mod+Shift+K** 工作区树中搜索旧标题。
各入口沿用自己的归档筛选。

只要会话日志仍保留标题事件，安装前的记录也能查看。
手动触发重新生成时，标题仍按生成方式标注。
DSH 给分叉会话自动加编号时会调用重命名接口，这条记录也会显示为「手动修改」。

## 安装

需要 DeepSeek Harness `>=0.3.0-alpha.1 <0.3.1-0`（桌面端或 Web 端）。
可在 **会话模块化改良计划** 中启用 **会话标题历史**，或在 **插件 → 添加插件** 中选择已构建的插件目录。
两种方式使用同一插件行，每个 profile 选择一种即可。
插件已包含所需的共享搜索与全局浮层协调代码，无需另装共享库。

## 从源码构建

使用 Node.js 22.18 或更新版本和 pnpm。
共享库源码应位于相对本插件目录的 `../../packages/dsh-session-list` 与 `../../packages/dsh-global-overlay`。
在插件目录依次运行以下命令。

```sh
pnpm --dir ../../packages/dsh-global-overlay install --frozen-lockfile
pnpm --dir ../../packages/dsh-session-list install --frozen-lockfile
pnpm install --frozen-lockfile
```

## 实拍截图

弹窗显示当前标题，以及先前手动修改和自动生成的标题。

**标题历史弹窗**

<picture> <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/main-dark.png"> <img
width="397" alt="列出当前标题和旧标题的标题历史弹窗" src="docs/assets/screenshots/main-light.png"> </picture>

[项目文档](docs/README.md)
