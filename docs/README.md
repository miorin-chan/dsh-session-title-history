# 会话标题历史开发说明

- [产品设计](../DESIGN.md)：问题、目标体验、边界与成功标准。

宿主通过 Connection 为 profile 所有者读写标题历史。
`sessionQuery.observeSession` 也能读取归档日志。
读取接口返回 `session/title` 的序号、时间、标题、来源、继承标记和已保存的文字修订。
列表按日志里的原始标题分组，再按序号倒序显示。连续同名的写入保留各自的来源和时间。
编辑根据会话和旧标题组的首条事件定位，修订持久化到 `session_title_history` 存储领域。
分叉中对继承标题的编辑仅作用于该分叉。
保存回原文字时移除修订，原始会话日志可继续用于回放。

客户端向 `contextMenus` 注册原生会话菜单项，排在「复制会话 ID」上一项，并通过 `contextMenu.icon` 提供原生时钟图标。
标题历史与复制会话 ID 共用组首分隔线。
当前宿主的注册接口只允许贡献方设置自己的分隔线，因此样式在这两个原生菜单行相邻时隐藏复制项原来的分隔线。
标题历史弹窗注册为 `@miorin/dsh-global-overlay` 的提供方，由 `OverlayOutlet` 仅在激活时挂载，
复用宿主的 `Modal`、`Button`、`Input` 和 `Tooltip`。
弹窗根元素声明共享的 `dsh-global-overlay` 快捷键作用域；行内编辑或标题写入进行期间不声明该作用域，
快捷键不会切走未保存的编辑。
关闭后由共享管理器把焦点恢复到打开前的控件。历史列表默认折叠组内的同名写入。
标题旁的原生 `Tag` 标出折叠条数，点击标题展开或收起。
悬停、聚焦或点按「自动生成」可查看标题提供方及模型。
首行当前标题旁的铅笔打开行内输入。保存或取消后焦点回到当前标题的铅笔，保存失败时保留草稿并显示原因。
文字不同于当前标题的旧标题提供右上箭头，用于一键设回。
修改和设回当前标题都通过 `sessions.using` 和 `SessionFace.rename` 写入一条手动命名事件，成功后重新读取历史。
引用来源标签 `dsh-session-title-history` 登记在 `SessionReferenceSourceMap`。
两种按钮都使用原生「重命名」菜单项的权限判定 `useSessionAccess(sessionId, 'session/rename')`。
一键设回后焦点移到下一条更早的可设回标题，失败时焦点回到原按钮。
触屏设备提供 36 px 方形点击区域。

## 会话搜索接入

「常驻会话」和「查看归档会话」分别提供的侧栏都能搜索旧标题，任一插件单独启用时即可接入。
「工作区切换」在会话列表和工作区树中接入同一服务，纯工作区选择器不查会话。
各入口按需读取可选的 Cordis 服务 `sessionTitleHistorySearch`，停用本插件后仍可沿用原有搜索。

客户端通过 `@miorin/dsh-session-list/search` 的 `TITLE_SEARCH_SERVICE` 注册服务，
按 `SessionTitleHistorySearch` 校验接口。
`searchHistory(query, signal, archive?)` 只查历史标题，归档范围可选 `unarchived`、`archived` 或 `all`（默认）。
客户端将 Host 返回的标题转换为本地化摘要，返回命中页、超时或不可用。
调用方独立执行原有正文查询，两路结果各自在就绪时显示，按会话 ID 合并。
取消查询或卸载插件会中止对应的历史请求。前端历史请求期限为 5 秒，服务端等待首次索引的期限为 4.5 秒。
单次请求超时不取消共享索引构建。构建期间已就绪的命中直接返回，并标明可能还有结果，空结果等索引构建完成。

Host 入口使用共享的 `isSearchArchive` 校验 HTTP 参数。
HTTP 路径、查询限制、原始标题页和索引由本插件维护。
构建时只把所需的共享代码打入 Host 和 Client 入口。
`lib/` 下的模块独立编译，只从共享库导入类型。
运行时无需解析共享库；第三方开源署名见 [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md)。

宿主启动时后台按批读取可见普通会话，仅保留标题变更，不恢复 Agent，也不保留或修改完整日志。
已打开的会话随着标题事件增量更新。
每 30 秒在后台核对冷会话目录，只读取新增会话和持久化修订已变化的会话，并移除已不在目录内的记录。
查询只读内存标题，不枚举或打开日志。冷会话标题索引持久化在 `session_title_history` 存储领域中；宿主重启后，
修订号未变的会话直接复用缓存而跳过读取完整日志，缺失、损坏或版本不匹配的缓存按会话重建，已删除会话同步清理。
每个会话只取最近的匹配旧标题，按弹窗显示文字即时读取修订。
宿主先过滤归档范围，再返回最多 20 个命中和 `hasMore`。

## Agent 工具

宿主向 `tools` 注册 `session_title_history`。
省略 `sessionId` 时作用于发起调用的会话。

- `list` 返回弹窗里的标题文字（最新在前，最多 50 组，其余计入 `omitted`）。
- `edit` 用 `list` 返回的 `seq` 和新文字 `title` 保存一条旧标题的文字修订。
- `restore` 根据显示文字定位过去标题，调用 `sessionController.rename` 后写入一条手动命名事件。

失败结果带 `reason`，取消交给执行器处理。停用插件时清理菜单、弹层、接口和工具，关闭存储领域。
分叉只呈现实际继承的前缀。DSH 客户端的分叉命名也走原生重命名接口，日志将其记为 `user`。
界面按这个来源标注。未写入或已丢失的历史无法恢复。

## 构建与验证

先按[源码构建说明](../README.zh.md#从源码构建)准备共享库和本插件的依赖。
修改源码后在插件目录执行以下检查。

```sh
pnpm test
pnpm run check
pnpm pack --dry-run --json
```

从工作区根目录运行 `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-session-title-history`。
升级 DSH 后重新核对会话日志字段、菜单入口、共享浮层切换、编辑保护、焦点恢复、分叉标记、
独立开关、重命名接口与 `session/rename` 权限判定。
从工作区根目录运行 `node tools/dsh-web-drive/verify-title-history-search.mts`，
可在临时 Web profile 对照是否安装本插件，覆盖「常驻会话」侧栏和「工作区切换」的两个快捷键弹窗。
脚本在两组临时 profile 都启用原生正文索引，本插件不改变正文索引的启停状态。
另需在仅由「查看归档会话」提供侧栏时核对旧标题搜索和归档筛选。
