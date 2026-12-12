# dsh-engineering-team — 编制系统

[English](README.en.md) · 简体中文

把多个 DSH 会话组织成一个**有编制、有手册、有日志、有审批门禁**的组织，而不是一堆随意派生的子对话。

- 用户只和 **leader** 对话；
- 职位（role）独立于会话存在：会话可以轮换，职位、手册、日志、往来文档留在工作区；
- 部门增撤要**用户**批准，执行者增撤要 **leader** 批准——批准前职位根本不存在；
- 职位默认**静默**：不创建会话、不消耗配额，收到任务时才唤醒；
- 跨职位沟通写成**只追加的关系文档**（每个方向一个文件，带哈希链），角色只能读写给自己的那一份；
- **任务**独立于消息：状态、负责人、依赖、产物引用、验收；
- **版本协作**：任务开分支与 worktree，合并请求经测试结论与你的批准后，由插件执行 `git merge`；
- **分层规范**：项目约定 + 从根到自己的部门规则，自动进入职位的上岗提示；改动先提交草稿，经你在面板确认后才生效；
- **用量**：按会话与按职位累计 tokens（职位详情可见），只记事实、不猜价格。

## 环境要求

- DeepSeek Harness **0.2.1-rc.3 及以上**（`0.2.2-rc.*`、`0.3.0-rc.*` 也在范围内）。
- 任务开分支 / worktree、合并请求这些 git 功能要求工作区本身是 git 仓库；不用它们可以不装 git。

## 安装

**从 GitHub 安装（推荐）**

在 DSH 里打开 **插件 → + 添加插件**，填：

```text
github:wth373737/dsh-engineering-team
```

装完**重启一次** DSH —— 宿主半边与客户端面板都在启动时装配。

**从本地目录安装（开发用）**

把本包加到某个 profile 的依赖里（`link:<path>` / `file:<path>`），bundle 自带的 `cordis.patch.yml` 会插入一行：

```yaml
- insert:
    - id: engineering-team
      name: dsh-engineering-team
      config: {}
```

也可以在 DSH 里用 `plugin_manager` 的 `install_bundle` 指向本目录。

> 本包**零运行时依赖**：它不 import 任何 `@deepseek-ai/*` 包——以 `link:` 安装的工作区插件解析不到 Harness 自带的包，所以工具声明器（`defineTool`）在 `lib/core/tool.js` 里自带了一份。`package.json` 里的 `@deepseek-ai/dsh` 只是 peer 声明，标明兼容的宿主版本。

可选配置：`maxRunning`（同时在跑的编制会话上限，默认 3）。

## 使用

对话输入框的工具行会出现一颗胶囊：

```
● 公司 · 关      ← 点一下开启，本会话成为 leader
● 公司 · 开      ← 开启后旁边出现「组织」
```

「组织」面板：

- 职位按上下级排成树（缩进表示层级），点开看详情；
- 详情里可读**手册**、**日志尾部**、模型/权限钉住、直交配额、**可发/可收的边**，手册可直接编辑；
- 待批事项（新增/撤销部门或执行者）在这里批准或拒绝；
- 「审计」按钮打开跨职位时间线（开/关/到岗/唤醒/提交/归档/手册修改）。
- **轮换**：职位详情显示「回合 / 阈值」，到了阈值列表里标「该轮换」；下属由上级用 `team_rotate` 轮换，或在「自动轮换」打开时于空闲时刻自动执行。**leader 只能由用户接任**：对话里只在 leader 到期（回合数达阈值）时才出现「接任 leader」；临时更换与席位补位一律走设置页 →「leader 轮换（临时更换）」。
- **「任务」按钮**：按状态分组（阻塞 / 待验收 / 进行中 / 待办 / 完成），行内显示分支、依赖、产物；待验收条目带「验收 / 退回（可写原因）」。
- **「报告」按钮**：列出已落盘的阶段报告（`team_report` 生成），点开直接读正文。
- **合并队列**：有待合并时面板头部出现「合并 N」。每条显示测试结论；「合入」需要测试通过，由插件执行 `git merge`；冲突会留在 `merge/m-*` 的 worktree 里等解决。合入成功后自动清理临时 worktree 与该任务的工作树（分支保留）。配置了 `verifyCommand` 时，它在试合后的临时 worktree 里执行，退出码非 0 会挡下合并。

**设置**：DSH 设置页 →「编制系统」，可改这些数（保存后立即生效，越界值回落默认）：

| 项 | 说明 |
|---|---|
| 同时运行的会话上限 | 默认 3 |
| 审计默认条数 | 默认 60 |
| 直交配额 5 档 | leader / 测试部门 leader / 测试执行者 / 部门 leader / 执行者；leader 留空 = 不限 |
| 轮换阈值 | 按会话回合数，三档（执行者 / 部门 / leader） |
| 自动轮换 | 开关，默认关；打开后下属到阈值且空闲即换人（leader 除外） |
| 基线分支 | git 组，默认 `main` |
| worktree 目录 | 默认 `.worktrees`（相对仓库根） |
| 分支前缀 | 默认 `feat/` |
| 验证命令 | 可空；留空则由测试部门给结论 |
| 合并执行 | `plugin`（默认，插件跑 git）/ `session`（会话自己跑，不推荐） |
| 合入需你批准 | 默认开 |
| 待验收前必须有分支 | 默认关（文档类任务不该被强制开分支） |

设置存在 `$DSH_HOME/dsh-engineering-team/settings.json`。

## 工具面

所有职位可见：

| 工具 | 作用 |
|---|---|
| `team_status` | 编制快照（角色、层、会话、未读、配额） |
| `team_read` | 读自己的入箱（可按 seq 游标） |
| `team_send` | 向允许的边追加一条并唤醒对方 |
| `team_broadcast` | 一条消息发给多个允许的下属：各写自己的边，各自唤醒 |
| `team_conventions` | 读 / 写项目级约定（写仅 leader）；约定会进入每个职位的上岗提示 |
| `team_rules` | 读当前生效的规范（项目约定 + 部门规则链）；带 body 时提交草稿，等你在面板确认后生效 |
| `team_submit` / `team_read_layer` | 写 / 读不可变的 layer 包 |
| `team_archive` | 往自己日志追加归档块（轮换前置） |
| `team_hire` / `team_fire` | 登记 / 撤销职位（都只登记待批） |
| `team_release` | 让职位回到静默（释放会话，保留职位与日志） |
| `team_rotate` / `team_handover` | 轮换 / 补交接块（只能对自己直接下属） |
| `team_task_create` / `team_task_update` / `team_task_list` | 任务：创建（会唤醒负责人）、改状态、列表 |
| `team_task_start` / `team_task_commit` | 开分支 + worktree 并切 cwd / 在 worktree 里提交 |
| `team_merge_request` / `team_merge_verify` / `team_merge_resolve` | 发起合并、记录测试结论、解决冲突 |

仅 leader：`team_approve`（批准执行者增撤）、`team_report`（阶段报告）、`team_open`（初始化编制，过渡入口）。

## 目录

```
<workspace>/.engineering-team/
  roster.json                    编制表（原子写）
  roles/<roleId>/MANUAL.md       工作手册
  roles/<roleId>/LOG.md          运行日志（只追加）
  edges/<from>__to__<to>.md      关系文档（只追加 + 哈希链）
  layers/L<n>/                   第 n 层的不可变包 + 清单
  reports/                       阶段报告
  inbox/<roleId>.json            入箱游标
  approvals.json                 审批账
  queue.json                     待投队列（并发上限打满时）
  tasks.json                     任务账本（状态、依赖、产物引用、分支）
  merges.json                    合并请求（测试结论、冲突记录）
  CONVENTIONS.md                 项目级约定（全公司一致，进上岗提示）
```

git 相关的目录在**仓库根**，不在 `.engineering-team` 里：`.worktrees/<branch>` 是各任务的工作树（默认位置，可配）。

## 机械保证 vs 提示词

代码挡住的：单在职、只追加、layer 一次写死、边方向、归档前置、增撤审批、批准只建职位不建会话、编制目录只能经 `team_*` 工具写入、读隔离（`read`/`glob`/`grep` 按路径判定，shell 一律拒绝访问编制目录）。

只靠提示词的：归档内容是否完整、摘要是否失真。UI 上这两类要分开标注。

## 直交配额

`team_submit` 的次数按**当前会话**计数，轮换后重置：

| 职位 | 配额 |
|---|---|
| leader | 不限 |
| 测试部门 leader | 8 |
| 测试执行者 | 6 |
| 部门 leader | 4 |
| 执行者 | 2 |

依据原始设计"每个执行者的打标签次数受限，而测试部门的提交限制最小"——即测试部门份额最多。

## 开发

```sh
node --check lib/index.js
node test/store.test.mjs
node test/delivery.test.mjs
node test/guard.test.mjs
node test/quota.test.mjs
node test/tool.test.mjs
node test/tools.test.mjs
node test/errors.test.mjs
node test/settings.test.mjs
node test/turns.test.mjs
node test/tasks.test.mjs
node test/git.test.mjs
node test/usage.test.mjs
```

测试全部是纯 Node（`node:test`），不需要 Harness 在跑。投递路径用假 ctx 覆盖了惰性唤醒、父子/兄弟/跨分支载体、并发上限与钉住。

## 更新与维护

DSH profile 用 `link:` 指向本目录，改完代码不需要重装：

1. 改 `lib/` 或 `client.js`；
2. 跑上面的测试；
3. `plugin_manager(action:"set_bundle", target:"dsh-engineering-team", enabled:true)` 让宿主重新加载；
4. 客户端改动刷新一次页面；
5. 提交并推送。

```sh
git add -A
git commit -m "feat: ..."
git push
```

设计契约见 [docs/DESIGN.md](docs/DESIGN.md)：不变量、层级、三条通道、存储布局、轮换门禁、开关归属。

## 已知限制

- 读围栏按路径文本判定，刻意构造的 shell 命令仍可能绕过；它是挡主路，不是沙箱。
- 权限钉住在会话启动后落地，第一轮存在极小窗口。
- 组织图是缩进树，不是图形化画布；边以职位 id 列表呈现。
- SSE 推送是进程级广播，所有公司共享一条通道（客户端收到后自己重拉，不会串数据）。
- `.worktrees` / `.engineering-team` 是否被忽略只做警告，不替你改 `.gitignore`。
- worktree 隔离是**协作式**的：会话 cwd 切过去了，且有一道窄门禁拦「在仓库根执行 git commit/merge/push」；但 shell 仍能 `cd` 回主树，也能用相对路径绕过。真正的按目录隔离要等宿主支持 per-session 文件作用域。
- 项目约定只在**新上岗**（首次唤醒或轮换）时注入；已在跑的会话要等下次重新上岗，或自己调 `team_conventions` 读一遍。
- 用量只在会话**回到空闲**时落盘：崩溃或永不 idle 的会话，这一段量会丢；也只统计本版本上线之后的事件。
- 边文档有硬上限：单条 64 KiB、单个文件 1 MiB；超限会被拒绝并提示改用 `team_submit` 的 layer 包。

- 心跳默认 10 分钟一次，只在「leader 空闲 + 有未完成任务 + 有在线下属」时触发；每次巡检都会真实消耗 token。
- 未开启编制时，顶层会话的 `team_*` 工具会被 `restrict` 隐藏（每分钟自愈扫描）；是否真的从模型的工具表里消失取决于宿主组装时机，执行侧一律由 `not-activated` 拒绝。

## 许可

MIT
