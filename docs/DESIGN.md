# 编制系统（Company）设计契约

> 状态：v0.1 定稿草案。本文件是后续代码的唯一契约来源，改语义先改这里。
> 目标：让"职位"脱离"对话"存在。会话是可替换的执行体，编制、手册、日志、往来文档才是状态。

---

## 1. 不变量（任何实现都不得违反）

1. **一个职位，同一时间只有一个在职会话。** `roster.roles[i].session` 是唯一权威，换会话必须走轮换流程。
2. **编制变更必须留痕且经批准。** 建/撤部门要用户点头；执行者的增减要 leader 同意，并进入阶段报告。
3. **边文档只追加。** 任何写入都是尾部追加；不存在改前文、删前文的接口。
4. **layer 包一次写死。** "提交第 x 层"的产物以独占创建写入，写完即不可变；重复写同一个 id 必须失败。
5. **跨角色只读自己的入箱。** 角色 A 只能读"写给 A"的边文档；写给别人的文档对它不可见，不是"不建议读"，是读不到。
6. **用户只与 leader 对话。** 其他角色的会话不对用户暴露为可聊天的对象。

---

## 2. 层级与编制

层号是架构维度，不是排序建议：

| layer | 角色 | 说明 |
|---|---|---|
| 0 | 用户 | 不入编制表，只有 leader 能联系 |
| 1 | leader | 编制根，用户唯一对话方 |
| 2 | 部门 leader | 含测试部门 leader；执行部与测试部为最小必需 |
| 3 | 执行者 | 含测试执行者；可以为 0，此时由部门 leader 亲自执行 |

编制的最小合法形态：`leader` + `执行部 leader` + `测试部 leader`，执行者数量为 0。

角色字段：

```
id         kebab-case，全局唯一，不可复用
name       显示名（中文）
layer      1 | 2 | 3
parent     上级角色 id（leader 无 parent）
kind       leader | dept-lead | test-lead | executor | test-executor
session    当前在职会话 id，或 null
preset     agent 预设 id（决定工具面与人格）
model      可选的 provider/model 钉住（解析失败直接拒绝创建，不静默退回默认）
permission 可选的权限钉住：read-only | workspace-write | danger-full-access（走 /permission 命令通道）
status     active | fired
```

---

## 3. 三条通道

### 3.1 边文档（关系文档）—— 双向箭头的实现

每一条**有向边**对应一个文档，写在**发送方**名下：

```
.engineering-team/edges/<from>__to__<to>.md
```

- 一条双向箭头 = 两个文档（A→B、B→A），各自独立，互不污染上下文。
- 每个角色在系统提示里只看到"写给自己的边"的索引（from、文件名、未读条数），看不到别人的。
- 块格式（严格，便于哈希与解析）：

```
<!--@edge seq=3 from=A部门 to=测试部门 at=2026-12-05T03:00:00.000Z sha256=<正文哈希> prev=<上一块的 sha256 或 GENESIS>-->
正文原样
<!--@end-->
```

- `sha256` 只覆盖正文（UTF-8 字节），`prev` 指向上一块的 `sha256`，形成链。
- `team_verify` 走链校验；被改动过的文件会在第一处断裂报告。

### 3.2 layer 包 —— "提交第 x 层"的实现

```
.engineering-team/layers/L<0..3>/MANIFEST.jsonl
.engineering-team/layers/L<0..3>/<at>-<id>.md
```

- **独占创建**（`O_EXCL`）：同 id 第二次创建必须失败，这是"不可更改"的机械保证。
- MANIFEST 记录 `{id, layer, sha256, bytes, from, at, note}`，一行一条，只追加。
- 原文完整入库；上层拿到的是"原文 + 指针"，摘要是否另写由上层自己决定，**原文不参与任何摘要链路**。
- 提交时同时给目标层发一条通知（见 3.3），通知里只带指针与哈希，不带正文。

### 3.3 原生唤醒 —— 文件不会自己叫醒人

文档是真相，唤醒是提醒。追加成功后：

- 目标 = leader：由发送方会话直接发给父会话（子→父，原生合法）。
- 目标 = 其他角色：载体 = **目标角色的直接上级会话**（父→子，原生合法）。
- 通知正文只含：来源角色、文档相对路径、seq、sha 前 12 位、读取入口。**不含正文**，避免二次摘要污染。
- 目标空闲：原生语义会自动起一轮；目标不在内存：冷恢复后再投递。

> 运行时拓扑因此**与组织拓扑一致**：leader 是根，部门 leader 是 leader 的子会话，执行者是部门 leader 的子会话。投递载体恒为目标角色的直接上级。插件的编排调用直接走 `subagents.startActivation` / `subagents.sendMessage`，不经过模型面的 `subagent` 工具，因此不受 `maxDepth=1` 的工具侧限制。

---

## 4. 存储布局

```
<workspace>/.engineering-team/
  roster.json                    编制表（原子写：临时文件 + rename）
  roles/<roleId>/MANUAL.md       工作手册（可编辑，属于该职位）
  roles/<roleId>/LOG.md          运行日志（只追加）
  edges/<from>__to__<to>.md      边文档（只追加 + 哈希链）
  layers/L<n>/MANIFEST.jsonl     层包清单（只追加）
  layers/L<n>/<at>-<id>.md       层包正文（独占创建，不可变）
  reports/<at>-<id>.md           阶段报告
  inbox/<roleId>.jsonl           投递回执（只追加，用于未读计数与重投）
  queue.json                     待投队列（并发上限打满时排队，下次派活/状态刷新重投）
```

编制目录下的写操作**只允许经过公司工具**；插件用 `ctx.tools.guard` 拦掉 `write`/`edit`/shell 对编制目录的直接落笔（只检查路径类字段，正文里提到目录名不受影响）。

**并发上限**：同时在跑的编制会话默认不超过 3（`maxRunning` 可配）。超出的唤醒先入 `queue.json`，在下一次 `team_send` 或 `team_status` 调用时按容量重投；目标本来就在跑的不占新位。

---

## 5. 会话绑定与轮换

会话创建是**惰性**的：

1. 批准只产生职位：`roster` 里一条记录 + 手册骨架，**不创建会话、不消耗配额**；
2. 职位保持静默，直到有人给它派活（`team_send` / `team_submit` 命中它）；
3. 派活时才 `subagents.startActivation({provider:'spawn', childId, delivery:'parent', request:{prompt, parent:<上级会话>, agentPreset, cwd}})`，首条 prompt = 手册 + 日志尾部 + 这次的任务指针，随后绑定会话；
4. `team_release` 把职位送回静默：释放驻留会话（会话落盘保留），职位、手册、日志不动。

因此"常驻"只发生在真有活干的时候，空闲职位不占会话、不烧配额。

轮换（`team_rotate`）：

1. 前置门禁：该角色 LOG 里必须存在当前在职会话的 `## ARCHIVE <sessionId>` 记录，否则拒绝并提示先 `team_archive`；
2. `subagents.drainChildren(上级, [旧会话])` 释放驻留执行体（会话本身落盘保留）；
3. 新建会话承担同一职位；
4. 重绑 `roster.roles[i].session`；
5. LOG 追加 `## ROTATED <旧> -> <新>`。

上层补交接：`team_handover` 往该角色 LOG 尾部追加 `## HANDOVER by <上级>` 块，新会话启动时读到。

轮换频率属于策略，不进不变量：执行层每子任务、部门层每阶段、leader 每个里程碑。

---

## 6. 工具面（v1）

所有角色可见：

| 工具 | 作用 | 备注 |
|---|---|---|
| `team_status` | 编制快照：角色、层、在职会话、未读、待批 | 只读 |
| `team_read` | 读自己的入箱（可按 seq 游标） | 只返回 to=你的边 |
| `team_send` | 向允许的边追加一条，并唤醒对方 | 静默职位在这里被唤醒 |
| `team_submit` | 写一个 layer 包（独占、不可变）并通知目标层 | |
| `team_read_layer` | 按 id 读 layer 包原文 + 校验哈希 | |
| `team_archive` | 往自己的 LOG 追加归档块 | 轮换的前置条件 |
| `team_hire` | 登记职位（新职位只登记待批） | 批准前职位不存在 |
| `team_fire` | 撤销职位（同样走待批） | 有下属时先撤下属 |
| `team_release` | 把职位送回静默 | 释放会话，职位与日志保留 |
| `team_rotate` / `team_handover` | 轮换 / 补交接块 | 只能对自己的直接下属 |

仅 leader：

| 工具 | 作用 | 备注 |
|---|---|---|
| `team_approve` | 批准执行者的增员/撤销 | 部门类事项 leader 无权代批 |
| `team_report` | 阶段报告，落盘并回给用户 | |
| `team_open` | 初始化编制 | 过渡入口；UI 上线后只留给按钮调用 |

审批账分 `action: hire | fire`：部门类由用户在界面上批准（`POST /dsh-engineering-team/api/approve`），执行者类由 leader 用 `team_approve` 批准。

**直交配额**（`team_submit`）：原始设计要求"每个执行者的打标签次数受限，而测试部门的提交限制最小"——即**测试部门份额最多**：

| 职位 | 配额 |
|---|---|
| leader | 不限 |
| 测试部门 leader | 8 |
| 测试执行者 | 6 |
| 部门 leader | 4 |
| 执行者 | 2 |

配额按**当前会话**计数（日志 `kind=submit`、`ref=会话 id`），轮换后重置；超限返回 `quota-exhausted`，引导改用 `team_send`。

边是否允许，由编制表推导：父子边双向允许；"其他部门 leader → 测试部门 leader" 单向允许；其余默认拒绝。拒绝发生在写入之前。

---

## 7. 强制 vs 近似（必须对用户说清楚）

**机械保证**：单在职、只追加、layer 一次写死、边方向、换会话前必须有归档块、部门增撤必须用户批准（批准前职位不变）、执行者增撤必须 leader 批准（`team_approve`）、批准只产生职位不创建会话（收到任务才唤醒）、编制目录只能经 `team_*` 工具写入、读隔离（`read`/`glob`/`grep` 按路径判定，只能读写给自己的边；shell 一律拒绝访问编制目录）。

**只能靠提示词**：归档内容是否完整、摘要是否失真。可见性、方向、增撤权限是代码挡住的，内容质量不是。UI 上要把这两类分开标注，不能混为一谈。

---

## 8. 与官方 agent-team 的关系

吸收的是**投递机制**：leader 自己收消息用 `agent.steer(createUserMessage(...))`；给子会话投递用 `subagents.sendMessage(载体, 目标, content, {signal})`，`source` 里可带 `{kind:'agent-message', form:'relay', senderSessionId}`。

不吸收的是**状态归属**：官方团队把名册与任务 DAG 作为事件写进 lead 会话的日志，团队随 lead 会话存亡。我们的编制表独立落在工作区，因此 leader 轮换不影响编制，角色会话可以被重新绑定。这是"职位比会话活得久"能成立的关键差别。

---

## 9. 开关由用户掌握（UI，二期）

编制系统的开/关**只能由用户在对话界面拨**，不由对话体自行判断：

- 界面上是一个按钮（建议放在输入框工具行），状态二选一：已开启 / 未开启。
- 「组织」面板：职位按上下级排成缩进树 + 待批事项（批准/拒绝）；点任一职位看详情——层级、上级、会话、模型/权限钉住、直交配额、**可发/可收的边**、手册与日志尾部。手册可在详情里编辑（走 `POST /dsh-engineering-team/api/manual`，不直接落盘）；日志保持只读。
- 「审计」：跨职位时间线（`GET /dsh-engineering-team/api/audit`），按时间倒序展示开/关、到岗、唤醒、提交、归档、手册修改等日志条目；只对 leader 开放。
- 状态刷新走 SSE（`GET /dsh-engineering-team/api/events`），编制目录每写一次推一条；30/60 秒轮询仅作兜底。
- 可设置项在 DSH 设置页 →「编制系统」（客户端注册 `settings.section`）：并发上限、审计条数、直交配额 5 档、三档轮换阈值与自动轮换开关。存 `$DSH_HOME/dsh-engineering-team/settings.json`，读写走 `GET/POST /dsh-engineering-team/api/settings`；越界值回落默认。
- 轮换：回合数由 `agent/status` 的 running→idle 累计（`$DSH_HOME/dsh-engineering-team/turns.json`），阈值来自设置；职位详情显示「回合/阈值」，到达后列表标「该轮换」。下属由上级 `team_rotate`，或在「自动轮换」打开时于空闲时刻自动执行（仍需已归档，否则只提示不换）。**leader 只能由用户接任**：对话内的「接任」入口**只在 leader 到期时出现**（`/api/state` 的 `claimable` 仅在 `due` 时返回）；临时更换与席位补位一律在设置页「leader 轮换（临时更换）」里选一个同工作区的在线会话完成（`POST /dsh-engineering-team/api/claim-leader`，仍受归档门禁，可强制）。旧会话随即退出编制。
- 开启 = 把当前会话登记为该公司 leader、初始化编制目录；关闭 = 解绑、释放子会话，文档与日志全部保留。
- 开关状态按会话落盘（`$DSH_HOME/dsh-engineering-team/activations.json`），刷新页面、重启 Harness 后保持。
- 关闭状态下，所有 `team_*` 工具一律返回 `not-activated`，模型没有任何"自己开启"的路径。
- 目前唯一的过渡入口是 `team_open`（模型工具），**UI 上线后它只保留给按钮调用**，模型侧将不再可见。

## 10. 任务与版本协作（v0.2）

### 任务

- 账本 `.engineering-team/tasks.json`：id、标题、说明、负责人、创建者、状态（todo / doing / review / done / blocked）、依赖、产物引用、分支与 worktree、历史。
- 指派：leader 可派给任何非 leader 职位；其余只能派给自己或直接下属。
- 状态：负责人可推进 doing / blocked / review；done 与退回 todo 需要创建者或上级链。
- 依赖未完成不能开始；`review` 是否必须有分支由设置 `git.requireBranchForReview` 决定（默认关）。
- 产物引用：`kind`（file / commit / build / image / log / url）+ `target` + `note`，追加而非替换。
- 验收：面板上由 leader 会话里的用户操作（`POST /api/task-verdict`），历史记 `by: user`；退回可写原因。

### 版本协作

- **插件只提供形状，不含项目知识**：跑什么验证、怎么算通过是项目的事；`git.verifyCommand` 可留空，由测试部门给结论。
- 设置（`settings.git`）：基线分支、worktree 目录、分支前缀、合并执行者、是否需用户批准、待验收前是否必须有分支、验证命令。
- 开分支：`team_task_start` → `git worktree add -b <prefix><task> <repo>/<worktreeDir>/... <base>`，并把负责人会话 cwd 切到该 worktree。
- 提交：`team_task_commit` 在 worktree 里提交，提交号作为产物引用挂回任务。
- 合并：`team_merge_request` → 测试结论（`team_merge_verify`）→ 用户在面板批准 → 插件在 `merge/<id>` 临时 worktree 里试合；冲突留在那里，部门 leader 用 `team_merge_resolve` 提交解决，再次批准即合入基线并清理临时 worktree。
- 门禁：没有 `verify=pass` 不许合；主工作树不干净不许合。
- git 执行走宿主 `ctx.get('subprocess')`（可选获取，不写进 inject）；「进程起不来」与「不是 git 仓库」分开报，错误带 stderr 首行。
- 主树写入门禁：shell 命令同时出现仓库根与 `git commit/merge/push/rebase/reset` 时拒绝（`.worktrees` 下放行；命令里不带仓库根视为在 worktree 内执行）。这是护栏，不是沙箱。

### 共享约定与用量

- 约定存 `.engineering-team/CONVENTIONS.md`，`team_conventions` 读写（写仅 leader）；每次新上岗与轮换时注入启动提示。
- 用量在会话回到空闲时增量累加：按会话（轮换清零）与按职位（跨轮换累计）两级，存 `$DSH_HOME/dsh-engineering-team/usage.json`；只记 tokens，不含价格。
- 职位详情提供最近 10 条日志（只读，不发消息、不唤醒）。

### 报告与边文档边界

- 阶段报告由 `team_report` 落盘到 `.engineering-team/reports/<id>.md`；面板「报告」列出并可直接读（`GET /api/reports`，仅 leader）。
- 边文档有硬上限：单条 64 KiB、单文件 1 MiB；超限拒绝并提示改用 layer 包。分段策略就是"换通道"，不做自动切分。

### 巡检与工具可见性

- 心跳：每 60 秒 tick 一次；当 leader 会话空闲、存在未完成任务、且有在线下属可作载体时，每 `heartbeat.minutes`（默认 10）推一条巡检并记 `heartbeat` 日志。没有在线载体就跳过，不硬造会话。
- 工具可见性：顶层会话（用户对话）不是编制成员时，用 `agent.ctx.get('tools').restrict({ deny: [...team_*] })` 隐藏；成员放行。每分钟做一次自愈扫描，不依赖事件时序。
- 诊断：`GET /dsh-engineering-team/api/tool-debug` 列出所有顶层会话的 ctx 与限制状态；`POST { sessionId, action: "hide"|"show" }` 可对单个会话强制切换。
- 已知边界：`restrict` 是否改变模型实际看到的工具表，取决于宿主组装时机；执行侧无论如何都会被 `not-activated` 拒绝。

## 11. 待定

- 心跳的间隔与开关尚未在设置页暴露（目前只能改 settings.json）。
- `stall`（空闲分钟 / 未完成任务数）已在 `/api/state`，但面板还没展示。
- `restrict` 对新会话的展示效果尚未真机验证。