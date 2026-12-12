// @ts-check
/**
 * 编制系统（Company）主机端。
 *
 * 职责边界：
 *  - 编制表、手册、日志、边文档、layer 包 —— 都在工作区 `.engineering-team/` 下，由 core/store.js 管；
 *  - 会话创建与投递 —— 用 DSH 的公开服务（agents / subagents），不依赖 experimental agent-team；
 *  - 开/关 —— 由用户通过界面开关决定（开关落盘在 activations.json），模型工具只读这个状态。
 *
 * 运行时拓扑与组织拓扑一致：leader 是根会话，部门 leader 是它的子会话，
 * 执行者是部门 leader 的子会话。投递载体恒为目标角色的直接上级。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { defineTool } from './core/tool.js'
import { CompanyStore, canSend, onCompanyChange, requireRoleId } from './core/store.js'
import { deliver, deliverQueued, deliverWithCap, parseModelRoute, runningCount, seatRole } from './core/delivery.js'
import { quotaFor } from './core/quota.js'
import { mainRepoWriteReason, readGuardReason, SHELL_TOOLS } from './core/guard.js'
import { normalizeSettings } from './core/settings.js'
import { bumpTurns, rotationDue, rotationLimit } from './core/turns.js'
import { addUsage, emptyUsage, sumEventsUsage } from './core/usage.js'
import { roleBootstrap } from './core/prompts.js'
import { collectRules } from './core/rules.js'
import {
  addWorktree,
  branchExists,
  branchName,
  commitAll,
  deleteBranch,
  isGitRepo,
  mergeBranches,
  mergeToBase,
  pruneWorktrees,
  removeWorktree,
  worktreePath,
} from './core/git.js'
import {
  applyTaskUpdate,
  canAssign,
  canChangeStatus,
  createTask,
  depsOpen,
  isSuperior,
  taskCounts,
  tasksFor,
} from './core/tasks.js'

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const STATE_DIR = join(HOME, 'dsh-engineering-team')
const STATE_FILE = join(STATE_DIR, 'activations.json')

/**
 * 未开启编制时把 team_* 工具从该会话的工具表里藏掉：只对顶层会话（用户对话）
 * 生效，子会话不受影响。restrict 不可用时静默退化（工具仍可见，但会拒绝调用）。
 */
const TEAM_TOOL_NAMES = []
const TOOL_RESTRICTIONS = new Map()
const lastIdleAt = new Map()
let duplicateSkips = 0

function teamToolsFor(agent) {
  const scope = agent?.ctx
  if (!scope) return undefined
  try {
    return typeof scope.get === 'function' ? scope.get('tools') : undefined
  } catch {
    return undefined
  }
}

function hideTeamTools(agent) {
  if (!agent?.id || TOOL_RESTRICTIONS.has(agent.id)) return
  const tools = teamToolsFor(agent)
  if (typeof tools?.restrict !== 'function' || TEAM_TOOL_NAMES.length === 0) return
  try {
    const dispose = tools.restrict({ deny: TEAM_TOOL_NAMES })
    TOOL_RESTRICTIONS.set(agent.id, dispose)
  } catch {
    // 契约不符就不藏：宁可多显示，也不要把自己的工具藏没了。
  }
}

function showTeamTools(agent) {
  if (!agent?.id) return
  const dispose = TOOL_RESTRICTIONS.get(agent.id)
  if (!dispose) return
  try {
    dispose()
  } catch {
    // 已经释放过就当没事。
  }
  TOOL_RESTRICTIONS.delete(agent.id)
}
const SETTINGS_FILE = join(STATE_DIR, 'settings.json')
const TURNS_FILE = join(STATE_DIR, 'turns.json')

const KINDS = {
  'dept-lead': 2,
  'test-lead': 2,
  executor: 3,
  'test-executor': 3,
}

const PERMISSIONS = new Set(['read-only', 'workspace-write', 'danger-full-access'])

const jsonOutput = {
  schema: { type: 'json' },
  render: (_args, value) => [
    { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
  ],
}

/** 领域拒绝是返回值，不是异常。 */
const refuse = (code, message) => ({ ok: false, code, message })

// ---------------------------------------------------------------- 激活状态

async function readState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8'))
  } catch {
    return { sessions: {} }
  }
}

let stateQueue = Promise.resolve()

/** 原子写：临时文件 + rename。写操作串行，避免并发开关互相覆盖。 */
function writeState(mutate) {
  const next = stateQueue.then(async () => {
    const state = await readState()
    const out = mutate(state) ?? state
    await mkdir(STATE_DIR, { recursive: true })
    const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
    await rename(tmp, STATE_FILE)
    return out
  })
  stateQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

// ---------------------------------------------------------------- 可设置项

/** 读设置；文件不存在或损坏时返回默认值。 */
async function readSettings() {
  try {
    return normalizeSettings(JSON.parse(await readFile(SETTINGS_FILE, 'utf8')))
  } catch {
    return normalizeSettings(undefined)
  }
}

/** 原子写入，并把越界字段规整掉。 */
async function writeSettings(input) {
  const settings = normalizeSettings(input)
  await mkdir(STATE_DIR, { recursive: true })
  const tmp = `${SETTINGS_FILE}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  await rename(tmp, SETTINGS_FILE)
  return settings
}

// ---------------------------------------------------------------- 回合计数

/** sessionId -> {turns, wasRunning, updatedAt} */
async function readTurns() {
  try {
    return JSON.parse(await readFile(TURNS_FILE, 'utf8'))
  } catch {
    return {}
  }
}

async function writeTurns(map) {
  await mkdir(STATE_DIR, { recursive: true })
  const tmp = `${TURNS_FILE}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, 'utf8')
  await rename(tmp, TURNS_FILE)
}

/** 串行化：多个状态事件不会互相覆盖。 */
let turnsQueue = Promise.resolve()
function queueTurns(mutate) {
  turnsQueue = turnsQueue
    .then(async () => {
      const map = await readTurns()
      return writeTurns(mutate(map))
    })
    .catch(() => {})
  return turnsQueue
}

// ---------------------------------------------------------------- git 执行

let gitExecutable

/**
 * 用宿主 subprocess 服务跑一条 git 命令；失败返回 {code, stdout, stderr}，
 * 不抛异常——上层按退出码判断。
 */
async function gitRun(ctx, args, cwd, signal) {
  // 用 ctx.get 可选获取：避免把 subprocess 写进 inject 后，若该服务未加载导致整个插件挂起。
  const service = typeof ctx.get === 'function' ? ctx.get('subprocess') : undefined
  if (!service) {
    return { code: null, stdout: '', stderr: 'subprocess service 不可用', spawnError: 'subprocess service 不可用' }
  }
  let executable
  try {
    gitExecutable ??= await service.resolveExecutable('git', undefined, AbortSignal.timeout(5000))
    executable = gitExecutable
  } catch (error) {
    // 可执行文件解析失败与「git 正常跑完但退出码非 0」必须分开。
    return { code: null, stdout: '', stderr: String(error), spawnError: `resolveExecutable: ${String(error)}` }
  }
  try {
    const handle = service.spawn({
      argv: [executable, ...args],
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 1024 * 1024 },
        stderr: { maxBytes: 256 * 1024 },
      },
      graceMs: 5000,
      ...(signal ? { signal } : {}),
    })
    const outcome = await handle.done
    const text = (reader) => (reader ? reader.readFrom(0).text : '')
    return {
      code: typeof outcome.exitCode === 'number' ? outcome.exitCode : 1,
      stdout: text(handle.collected?.stdout),
      stderr: text(handle.collected?.stderr),
    }
  } catch (error) {
    // 进程根本没起来（沙箱拒绝管道、cwd 不存在……）：这不是仓库问题，不能报成 code:1。
    return { code: null, stdout: '', stderr: String(error), spawnError: String(error) }
  }
}

/** 跑配置里的验证命令（项目自己的事，插件只认退出码）。 */
async function runVerify(ctx, command, cwd, signal) {
  const service = typeof ctx.get === 'function' ? ctx.get('subprocess') : undefined
  if (!service) return { code: null, stdout: '', stderr: 'subprocess service 不可用' }
  const windows = process.platform === 'win32'
  try {
    const handle = service.spawn({
      argv: windows ? ['cmd.exe', '/d', '/s', '/c', command] : ['sh', '-c', command],
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 512 * 1024 },
        stderr: { maxBytes: 512 * 1024 },
      },
      graceMs: 10000,
      ...(signal ? { signal } : {}),
    })
    const outcome = await handle.done
    const text = (reader) => (reader ? reader.readFrom(0).text : '')
    return {
      code: typeof outcome.exitCode === 'number' ? outcome.exitCode : 1,
      stdout: text(handle.collected?.stdout),
      stderr: text(handle.collected?.stderr),
    }
  } catch (error) {
    return { code: null, stdout: '', stderr: String(error), spawnError: String(error) }
  }
}

/** 合入成功后清掉来源任务的工作树（分支保留，任务记录里 worktree 置空）。 */
async function cleanupAfterMerge(run, store, merge, at) {
  const ledger = await store.readTasks()
  const task = ledger.items.find((item) => item.branch === merge.from)
  if (!task?.worktree) return
  const removed = await removeWorktree(run, store.workspace, task.worktree)
  if (!removed.ok) return
  await store.mutateTasks((current) => applyTaskUpdate(current, task.id, { worktree: null }, 'system', at))
  await store.appendLog(task.assignee ?? task.id, 'cleanup', `合入后清理 worktree ${task.worktree}`, {
    ref: task.id,
  })
}

/** 任何规范修改都先成为待确认草稿；只有用户在面板上按确认才落盘。 */
async function draftRules(store, caller, target, body) {
  return store.mutateRulesPending((ledger) => {
    const seq = ledger.seq + 1
    const item = { id: `r-${seq}`, target, body, requestedBy: caller.id, at: new Date().toISOString() }
    return { ledger: { seq, items: [...ledger.items, item] }, item }
  })
}

// ---------------------------------------------------------------- 合并请求
const mergesPath = (store) => join(store.dir, 'merges.json')
let mergesQueue = Promise.resolve()

async function readMerges(store) {
  try {
    const raw = await readFile(mergesPath(store), 'utf8')
    const ledger = JSON.parse(raw)
    return { seq: Number(ledger?.seq) || 0, items: Array.isArray(ledger?.items) ? ledger.items : [] }
  } catch {
    return { seq: 0, items: [] }
  }
}

async function writeMerges(store, ledger) {
  await mkdir(store.dir, { recursive: true })
  const target = mergesPath(store)
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await rename(tmp, target)
  return ledger
}

function mutateMerges(store, mutate) {
  mergesQueue = mergesQueue.then(async () => {
    const ledger = await readMerges(store)
    const result = mutate(ledger)
    await writeMerges(store, result.ledger)
    return result
  })
  return mergesQueue
}

/** worktree 目录是否在仓库的 .gitignore 里；不在就提醒，不改用户的文件。 */
async function worktreeIgnored(store, dir) {
  try {
    const raw = await readFile(join(store.workspace, '.gitignore'), 'utf8')
    const target = String(dir).replace(/[\\/]+$/, '')
    return raw
      .split('\n')
      .map((line) => line.trim().replace(/[\\/]+$/, ''))
      .some((line) => line === target)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- 用量

const USAGE_FILE = join(STATE_DIR, 'usage.json')

async function readUsage() {
  try {
    const parsed = JSON.parse(await readFile(USAGE_FILE, 'utf8'))
    return {
      sessions: parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      roles: parsed?.roles && typeof parsed.roles === 'object' ? parsed.roles : {},
    }
  } catch {
    return { sessions: {}, roles: {} }
  }
}

async function writeUsage(map) {
  await mkdir(STATE_DIR, { recursive: true })
  const tmp = `${USAGE_FILE}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, 'utf8')
  await rename(tmp, USAGE_FILE)
  return map
}

/** 串行化：会话空闲时各记各的，不会互相覆盖。 */
let usageQueue = Promise.resolve()
function recordUsage(ctx, agent) {
  usageQueue = usageQueue
    .then(async () => {
      if (typeof agent.session?.snapshotEvents !== 'function') return
      const map = await readUsage()
      const session = map.sessions[agent.id] ?? { seq: 0, usage: emptyUsage() }
      const events = agent.session.snapshotEvents(session.seq)
      const { usage, lastSeq } = sumEventsUsage(events, session.seq)
      if (usage.total === 0 && lastSeq === session.seq) return
      map.sessions[agent.id] = { seq: lastSeq, usage: addUsage(session.usage, usage) }
      const found = await resolveCompany(agent)
      if (found?.role) {
        map.roles[found.role.id] = addUsage(map.roles[found.role.id] ?? emptyUsage(), usage)
      }
      await writeUsage(map)
    })
    .catch(() => {})
  return usageQueue
}

// ---------------------------------------------------------------- 巡检

const HEARTBEAT_LAST = new Map()

/**
 * 每轮 tick：leader 空闲 + 有未完成任务 → 用一条在线下属作载体发一句巡检。
 * 没有在线载体时只记录本次时间，不硬造会话。
 */
async function heartbeatTick(ctx) {
  const settings = await readSettings()
  if (settings.heartbeat?.enabled === false) return
  const minutes = Number(settings.heartbeat?.minutes ?? 10)
  if (!(minutes > 0)) return

  const state = await readState()
  const now = Date.now()

  // 工具可见性自愈：顶层会话不是成员就藏 team_*，是成员就放行。
  for (const root of ctx.agents.roots()) {
    try {
      const found = await resolveCompany(root)
      if (found?.role) showTeamTools(root)
      else hideTeamTools(root)
    } catch {
      // 单个会话失败不影响别的。
    }
  }

  for (const sessionId of Object.keys(state.sessions)) {
    const agent = ctx.agents.get(sessionId)
    if (!agent || agent.status !== 'idle') continue
    if (now - (HEARTBEAT_LAST.get(sessionId) ?? 0) < minutes * 60_000) continue
    HEARTBEAT_LAST.set(sessionId, now)

    const found = await resolveCompany(agent)
    if (!found?.role || found.role.id !== 'leader') continue

    let openTasks = 0
    try {
      const ledger = await found.store.readTasks()
      openTasks = ledger.items.filter((item) => item.status !== 'done').length
    } catch {
      openTasks = 0
    }
    if (openTasks === 0) continue

    const childRole = found.roster.roles.find(
      (role) => role.parent === 'leader' && role.session && ctx.agents.get(role.session),
    )
    const carrier = childRole ? ctx.agents.get(childRole.session) : undefined
    if (!carrier) continue

    try {
      await ctx.subagents.sendMessage(
        carrier,
        sessionId,
        [
          {
            type: 'text',
            text: `[巡检] 编制里还有 ${openTasks} 个未完成任务。看一眼：谁在等谁？该推进的推进，该改状态的改状态；都做完了就 company_report 一次然后收尾。`,
          },
        ],
        {},
      )
      await found.store.appendLog('leader', 'heartbeat', `巡检：${openTasks} 个未完成任务`, { ref: sessionId })
    } catch {
      // 载体发不出去就等下一轮。
    }
  }
}

// ---------------------------------------------------------------- 编制解析

/**
 * 一个还没入编的会话接管 leader 所需的全部事实。
 * 不做门槛判断，供「设置页临时更换」与「对话内接任」各自决定是否放行。
 */
async function inspectClaim(ctx, sessionId) {
  const agent = ctx.agents.get(sessionId)
  if (!agent) return undefined
  const workspace = agent.session?.header?.cwd
  if (!workspace) return undefined

  const state = await readState()
  const match = Object.values(state.sessions).find((entry) => entry?.workspace === workspace)
  if (!match) return undefined

  const store = new CompanyStore(match.workspace)
  let roster
  try {
    roster = await store.readRoster()
  } catch {
    return undefined
  }
  const leader = roster.roles.find((role) => role.id === 'leader')
  if (!leader || leader.session === sessionId) return undefined

  const settings = await readSettings()
  const turns = await readTurns()
  const used = leader.session ? (turns[leader.session]?.turns ?? 0) : 0
  const limit = rotationLimit('leader', settings)
  return {
    workspace: match.workspace,
    leader: leader.session ?? null,
    archived: leader.session ? await store.hasLogRef('leader', 'archive', leader.session) : true,
    turns: used,
    limit,
    due: rotationDue(used, 'leader', settings),
    live: Boolean(leader.session && ctx.agents.get(leader.session)),
  }
}

/**
 * 对话内是否该给出「接任 leader」入口：
 * 只在 leader 真的到期时给。临时更换、席位空缺的补位一律走设置页。
 */
async function findClaimable(ctx, sessionId) {
  const info = await inspectClaim(ctx, sessionId)
  if (!info) return undefined
  if (!info.due) return undefined
  return info
}

/** 找到调用者所属的公司；找不到返回 undefined。 */
async function resolveCompany(agent) {
  const state = await readState()
  for (const [leaderSession, entry] of Object.entries(state.sessions)) {
    try {
      const store = new CompanyStore(entry.workspace)
      const roster = await store.readRoster()
      if (agent.id === leaderSession) {
        return { store, roster, role: roster.roles.find((r) => r.id === 'leader'), leaderSession }
      }
      const role = roster.roles.find((r) => r.session === agent.id)
      if (role) return { store, roster, role, leaderSession }
    } catch {
      // 编制表可能已被用户移走；跳过这一条，不影响其它公司。
    }
  }
  return undefined
}

function agentOf(ctx, sessionId) {
  if (sessionId === null || sessionId === undefined) return undefined
  return ctx.agents.get(sessionId)
}

/**
 * 轮换一个下属职位：归档门禁 → 释放旧会话 → 新建会话 → 重绑。
 * 工具 team_rotate 与自动轮换共用这一条路径。
 */
async function rotateRole(ctx, store, roster, target, caller, signal) {
  if (!target.session) return refuse('no-session', '该职位还没有在职会话')

  const archived = await store.hasLogRef(target.id, 'archive', target.session)
  if (!archived) {
    return refuse('archive-required', `职位 ${target.id} 尚未为会话 ${target.session} 归档，先调用 team_archive`)
  }

  const parentAgent = agentOf(ctx, caller.session)
  if (!parentAgent) return refuse('caller-offline', '上级会话不在线')
  try {
    await ctx.subagents.drainChildren(parentAgent, [target.session])
  } catch {
    // 释放失败不阻断轮换：旧会话仍落盘，只是可能还驻留。
  }

  const childId = randomUUID()
  const manual = await store.readManual(target.id)
  const logTail = await store.readLogTail(target.id, 3000)
  const blocks = await collectRules(roster, target.id, await store.readConventions(), (id) => store.readRoleRules(id))
  try {
    await ctx.subagents.startActivation({
      delivery: 'parent',
      childId,
      provider: 'spawn',
      label: target.name,
      request: {
        prompt: [
          {
            type: 'text',
            text: `${roleBootstrap(target, manual, logTail, blocks)}\n\n## 交接\n你将接替会话 ${target.session}。它的归档在上面日志里。`,
          },
        ],
        parent: parentAgent,
        cwd: parentAgent?.session?.header?.cwd ?? store.workspace,
        ...(target.preset ? { agentPreset: target.preset } : {}),
      },
      signal,
    })
  } catch (error) {
    return refuse('spawn-failed', String(error))
  }
  await store.rotateSession(target.id, target.session, childId)
  await store.appendLog(target.id, 'rotated', `会话 ${target.session} -> ${childId}，由 ${caller.name} 轮换`, {
    ref: childId,
  })
  return { ok: true, role: target.id, from: target.session, to: childId }
}

// ---------------------------------------------------------------- 开关（宿主 API）

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** 只服务本机或同源浏览器请求。 */
function trusted(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== req.headers.host) return false
    } catch {
      return false
    }
  }
  return LOOPBACK.has(req.socket?.remoteAddress) || origin !== undefined
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 65536) throw new Error('body too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function snapshot(store) {
  const roster = await store.readRoster()
  const settings = await readSettings()
  const turns = await readTurns()
  const counts = taskCounts(await store.readTasks())
  const usageMap = await readUsage()
  const roles = []
  for (const r of roster.roles) {
    const quota = quotaFor(r, settings)
    const used = turns[r.session]?.turns ?? 0
    roles.push({
      id: r.id,
      name: r.name,
      layer: r.layer,
      parent: r.parent,
      session: r.session,
      preset: r.preset ?? null,
      model: r.model ?? null,
      permission: r.permission ?? null,
      submitUsed: await store.countLogRef(r.id, 'submit', r.session ?? 'no-session'),
      submitQuota: Number.isFinite(quota) ? quota : null,
      turns: used,
      turnLimit: rotationLimit(r.kind, settings),
      rotationDue: rotationDue(used, r.kind, settings),
      tasks: counts[r.id] ?? {},
      usage: usageMap.roles[r.id] ?? emptyUsage(),
      sessionUsage: usageMap.sessions[r.session]?.usage ?? emptyUsage(),
    })
  }
  return { workspace: store.workspace, roles }
}

/** 给还没有手册的职位补一份骨架；幂等，不改已有内容。 */
async function ensureManuals(store, roster) {
  for (const role of roster.roles) {
    const manual = await store.readManual(role.id)
    if (manual.trim().length === 0) {
      await store.writeManual(role.id, `# ${role.name}\n\n（待编写。写清职责、输入、输出与验收标准。）\n`)
    }
  }
}

/** 用户点"开启"时调用的唯一入口；工具 team_open 也走这里。 */
async function openCompany(ctx, agent) {
  if (!agent) return refuse('no-agent', '缺少调用者身份')
  const workspace = agent.session?.header?.cwd ?? process.cwd()
  const store = new CompanyStore(workspace)
  const state = await readState()
  if (state.sessions[agent.id]) {
    try {
      await ensureManuals(store, await store.readRoster())
    } catch {
      // 编制表不可读时按原样返回，不因为补手册失败而卡住开关。
    }
    return { ok: true, alreadyOpen: true, ...(await snapshot(store)) }
  }

  let roster
  try {
    roster = await store.init()
  } catch (error) {
    if (error instanceof Error && error.message.includes('already exists')) {
      roster = await store.readRoster()
    } else {
      return refuse('init-failed', String(error))
    }
  }
  await ensureManuals(store, roster)

  const leader = roster.roles.find((r) => r.id === 'leader')
  if (leader && leader.session !== agent.id) {
    await store.bindSession('leader', agent.id)
    leader.session = agent.id
  }
  await writeState((s) => {
    s.sessions[agent.id] = { workspace, at: new Date().toISOString() }
    return s
  })
  showTeamTools(agent)
  await store.appendLog('leader', 'open', `编制系统开启，工作区 ${workspace}`, { ref: agent.id })
  return {
    ok: true,
    ...(await snapshot(store)),
    next: '用 team_hire 让部门到岗；用 team_status 查看编制。',
  }
}

/** 用户点"关闭"时调用：解绑、释放登记，文档与日志全部保留。 */
async function closeCompany(sessionId) {
  const state = await readState()
  const entry = state.sessions[sessionId]
  if (!entry) return { ok: true, alreadyClosed: true }
  await writeState((s) => {
    delete s.sessions[sessionId]
    return s
  })
  try {
    const store = new CompanyStore(entry.workspace)
    const roster = await store.readRoster()
    const leader = roster.roles.find((r) => r.id === 'leader')
    if (leader && leader.session === sessionId) {
      await store.bindSession('leader', null)
      await store.appendLog('leader', 'close', '编制系统关闭（文档保留）', { ref: sessionId })
    }
  } catch {
    // 编制表不可读时仍然完成登记摘除，避免卡在"关不掉"。
  }
  return { ok: true, closed: true }
}

/** 把批准过的职位真正写进编制表，并生成手册骨架。 */
async function materializeRole(store, roster, payload) {
  if (roster.roles.some((role) => role.id === payload.id)) {
    throw new Error(`role ${payload.id} already exists`)
  }
  const role = {
    id: payload.id,
    name: payload.name,
    layer: payload.layer,
    parent: payload.parent,
    kind: payload.kind,
    session: null,
    preset: payload.preset ?? null,
    model: payload.model ?? null,
    permission: payload.permission ?? null,
    status: 'active',
    createdAt: new Date().toISOString(),
  }
  roster.roles.push(role)
  await store.writeRoster(roster)
  await store.writeManual(role.id, `# ${role.name}\n\n（待编写。写清职责、输入、输出与验收标准。）\n`)
  return role
}

/** 撤销一个职位：释放会话、从编制表移除，日志留在原目录里。 */
async function fireRole(ctx, store, roster, target, parentAgent, decidedBy) {
  if (roster.roles.some((role) => role.parent === target.id)) {
    return refuse('has-children', '该职位还有下属，先撤下属')
  }
  if (target.session && parentAgent) {
    try {
      await ctx.subagents.drainChildren(parentAgent, [target.session])
    } catch {
      // 释放失败不阻断撤销：会话落盘保留，但不会再被引用。
    }
  }
  await store.appendLog(
    target.id,
    'fired',
    `由 ${decidedBy} 撤销${target.session ? `，释放会话 ${target.session}` : ''}`,
    target.session ? { ref: target.session } : {},
  )
  const next = { ...roster, roles: roster.roles.filter((role) => role.id !== target.id) }
  await store.writeRoster(next)
  if (target.parent) {
    await store.appendLog(target.parent, 'fire', `撤销职位 ${target.id}（${target.name}）`, { ref: target.id })
  }
  return { ok: true, fired: target.id, released: target.session ?? null }
}

// ---------------------------------------------------------------- 工具面

// ---------------------------------------------------------------- 变更推送

/** 已连上的 SSE 客户端；编制目录每写一次就推一条，客户端据此重拉状态。 */
const eventClients = new Set()

function notifyCompany() {
  for (const res of eventClients) {
    try {
      res.write('event: changed\ndata: {}\n\n')
    } catch {
      eventClients.delete(res)
    }
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx, config = {}) {
  const tool = (definition) => {
    const built = defineTool(definition)
    if (!TEAM_TOOL_NAMES.includes(built.name)) TEAM_TOOL_NAMES.push(built.name)
    return ctx.effect(() => {
      // 同一进程里被 apply 两次时，宿主的全局注册表会撞名；这里跳过并记数，
      // 让第二次加载不再把整份插件打挂（诊断见 /api/tool-debug）。
      if (typeof ctx.tools.get === 'function' && ctx.tools.get(built.name) !== undefined) {
        duplicateSkips += 1
        console.error(`[engineering-team] 跳过重复注册：${built.name}`)
        return () => {}
      }
      return ctx.tools.register(built)
    })
  }
  const route = (path, handler) => ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler }))

  onCompanyChange(notifyCompany)

  // 自动轮换：回合到阈值且开关打开时，趁会话空闲换人。leader 不在此列（只能由用户接任）。
  const maybeAutoRotate = async (sessionId) => {
    const agent = ctx.agents.get(sessionId)
    if (!agent) return
    const settings = await readSettings()
    if (settings.rotation.auto !== true) return

    const found = await resolveCompany(agent)
    if (!found?.role) return
    const role = found.role
    if (role.id === 'leader' || !role.parent) return

    const turns = await readTurns()
    const used = turns[sessionId]?.turns ?? 0
    if (!rotationDue(used, role.kind, settings)) return

    const parent = found.roster.roles.find((r) => r.id === role.parent)
    if (!parent) return
    const limit = rotationLimit(role.kind, settings)
    const result = await rotateRole(ctx, found.store, found.roster, role, parent, new AbortController().signal)
    if (result.ok) {
      await found.store.appendLog(role.id, 'auto-rotate', `回合 ${used} 达阈值 ${limit}，自动轮换`, {
        ref: result.to,
      })
    }
  }

  // 回合计数：running → idle 记一回合；空闲时顺带判断是否该自动轮换。
  ctx.on('agent/status', async (payload) => {
    const agent = payload?.agent
    const status = payload?.status
    if (!agent?.id || (status !== 'idle' && status !== 'running')) return
    try {
      await queueTurns((map) => {
        map[agent.id] = bumpTurns(map[agent.id], status, new Date().toISOString())
        return map
      })
      if (status === 'idle') {
        lastIdleAt.set(agent.id, Date.now())
        recordUsage(ctx, agent)
        await maybeAutoRotate(agent.id)
      }
      if (status === 'running') {
        // 顶层会话未开编制：把 team_* 藏起来。
        try {
          const isRoot = ctx.agents.roots().some((root) => root.id === agent.id)
          if (isRoot) {
            const found = await resolveCompany(agent)
            if (found?.role) showTeamTools(agent)
            else hideTeamTools(agent)
          }
        } catch {
          // 判定失败放行。
        }
      }
    } catch {
      // 状态处理失败不能影响会话本身。
    }
  })

  ctx.on('agent/created', async (agent) => {
    try {
      if (!agent?.id) return
      const isRoot = ctx.agents.roots().some((root) => root.id === agent.id)
      if (!isRoot) return
      const found = await resolveCompany(agent)
      if (!found?.role) hideTeamTools(agent)
    } catch {
      // 创建期判定失败不影响会话。
    }
  })

  ctx.effect(() => {
    const timer = setInterval(() => {
      heartbeatTick(ctx).catch(() => {})
    }, 60_000)
    // 定时器不阻止进程退出（测试里也不会挂住 node）。
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  // 同时在跑的编制会话上限；设置页可改，config 只是兜底默认。
  const fallbackMaxRunning =
    Number.isSafeInteger(config?.maxRunning) && config.maxRunning > 0 ? config.maxRunning : 3

  const drainQueue = async (store, roster, signal, maxRunning = fallbackMaxRunning) => {
    const ledger = await store.readQueue()
    if (ledger.items.length === 0) return { delivered: 0, remaining: 0 }
    const done = []
    let delivered = 0
    for (const item of ledger.items) {
      if (runningCount(ctx, roster) >= maxRunning) break
      const from = roster.roles.find((r) => r.id === item.from)
      const to = roster.roles.find((r) => r.id === item.to)
      if (!from || !to) {
        done.push(item.id)
        continue
      }
      if (to.session && ctx.agents.get(to.session)?.status === 'running') continue
      const result = to.session
        ? await deliverQueued(ctx, roster, from, to, store, signal)
        : await deliver(ctx, roster, from, to, undefined, store, signal)
      if (result.delivered) {
        delivered += 1
        done.push(item.id)
      }
    }
    if (done.length > 0) await store.dropDeliveries(done)
    return { delivered, remaining: ledger.items.length - done.length }
  }

  // 编制目录只能由 team_* 工具写入：否则模型可以用 write/edit/shell
  // 直接改 roster.json，把审批门禁绕过去。这是机械门的另一半。
  const MUTATING_TOOLS = new Set([
    'write',
    'edit',
    'bash',
    'pwsh',
    'win_bash',
    'terminal_open',
    'terminal_send',
    'str_replace_editor',
  ])
  ctx.effect(() =>
    ctx.tools.guard((execution) => {
      if (!MUTATING_TOOLS.has(execution.name)) return undefined
      const args = execution.arguments ?? {}
      // 只看"会落到路径上"的字段，避免把正文里提到该目录名的无关编辑也拦掉。
      const candidates = [args.file_path, args.path, args.command, args.cwd, args.text, args.script]
      const touches = candidates.some(
        (value) => typeof value === 'string' && /(^|[\\/])\.engineering-team([\\/]|$)/.test(value),
      )
      if (!touches) return undefined
      return '拒绝：编制目录只能通过 team_* 工具写入（审批与日志都在那里，直接改文件会绕过门禁）。'
    }),
  )

  // 读围栏：角色只能读写给自己的文档；shell 一律不许碰编制目录。
  // 用 pre-execute 而不是 guard，是因为要异步解析调用者的职位。
  ctx.on('tools/pre-execute', async (execution, next) => {
    const args = execution.arguments ?? {}
    const shellCommand = typeof args.command === 'string' ? args.command : ''
    const maybeGit = SHELL_TOOLS.has(execution.name) && /\bgit\b/i.test(shellCommand)
    const touches = [args.file_path, args.path, args.cwd, args.command, args.text].some(
      (value) => typeof value === 'string' && value.includes('.engineering-team'),
    )
    if (!touches && !maybeGit) return next()
    try {
      const found = execution.agent ? await resolveCompany(execution.agent) : undefined
      if (touches) {
        const reason = readGuardReason(execution.name, args, found?.role?.id)
        if (reason !== undefined) return { kind: 'deny', reason }
      }
      if (found && maybeGit) {
        const reason = mainRepoWriteReason(shellCommand, found.store.workspace)
        if (reason !== undefined) return { kind: 'deny', reason }
      }
    } catch {
      // 判定失败不阻断：宁可放行，也不要把工具链卡死。
    }
    return next()
  })

  route('/dsh-engineering-team/api/events', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    res.write('retry: 3000\n\n')
    eventClients.add(res)
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n')
      } catch {
        // 连接已断，close 事件会清理。
      }
    }, 25000)
    const cleanup = () => {
      clearInterval(keepAlive)
      eventClients.delete(res)
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
  })

  route('/dsh-engineering-team/api/state', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const state = await readState()
      const entry = state.sessions[sessionId]
      if (!entry) {
        const claimable = await findClaimable(ctx, sessionId)
        return sendJson(res, 200, { ok: true, active: false, ...(claimable ? { claimable } : {}) })
      }
      const store = new CompanyStore(entry.workspace)
      const pending = await store.listApprovals('pending')
      const pendingRules = (await store.readRulesPending()).items.length
      const openTasks = (await store.readTasks()).items.filter((item) => item.status !== 'done').length
      const idleSince = lastIdleAt.get(sessionId)
      return sendJson(res, 200, {
        ok: true,
        active: true,
        pendingRules,
        stall: {
          idleMinutes: idleSince ? Math.max(0, Math.floor((Date.now() - idleSince) / 60000)) : null,
          openTasks,
        },
        ...(await snapshot(store)),
        approvals: pending.map((item) => ({
          id: item.id,
          kind: item.kind,
          action: item.action ?? 'hire',
          name: item.payload?.name ?? item.payload?.id ?? '',
          by: item.requestedBy,
          at: item.at,
        })),
      })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/claim-leader', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const body = await readJson(req)
      const sessionId = String(body?.sessionId ?? '')
      const force = body?.force === true
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })

      const already = await resolveCompany(agent)
      if (already?.role) return sendJson(res, 409, { ok: false, code: 'already-member' })

      // 设置页的临时更换不受「到期」限制，只受归档门禁（或强制）约束。
      const claimable = await inspectClaim(ctx, sessionId)
      if (!claimable) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (!claimable.archived && !force) {
        return sendJson(res, 409, {
          ok: false,
          code: 'archive-required',
          message: '旧 leader 还没有归档；让它先归档，或再点一次强制接任',
        })
      }

      const store = new CompanyStore(claimable.workspace)
      const previous = claimable.leader
      if (previous) {
        await store.rotateSession('leader', previous, sessionId)
      } else {
        await store.bindSession('leader', sessionId)
      }
      await writeState((s) => {
        if (previous) delete s.sessions[previous]
        s.sessions[sessionId] = { workspace: claimable.workspace, at: new Date().toISOString() }
        return s
      })
      const nextAgent = ctx.agents.get(sessionId)
      if (nextAgent) showTeamTools(nextAgent)
      const oldAgent = previous ? ctx.agents.get(previous) : undefined
      if (oldAgent) hideTeamTools(oldAgent)
      await store.appendLog(
        'leader',
        'rotate',
        `leader 由 ${previous ?? '（空）'} 接任${force && !claimable.archived ? '（强制，旧 leader 未归档）' : ''}`,
        { ref: sessionId },
      )
      return sendJson(res, 200, { ok: true, leader: sessionId, previous })
    } catch (error) {
      return sendJson(res, 400, { ok: false, code: 'bad-request', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/approve', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const body = await readJson(req)
      const sessionId = String(body?.sessionId ?? '')
      const approvalId = String(body?.approvalId ?? '')
      const decision = body?.decision === 'reject' ? 'rejected' : 'approved'
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role || found.role.id !== 'leader') {
        return sendJson(res, 403, { ok: false, code: 'not-leader' })
      }
      const { store, roster } = found
      const pending = await store.listApprovals('pending')
      const approval = pending.find((item) => item.id === approvalId)
      if (!approval) return sendJson(res, 404, { ok: false, code: 'unknown-approval' })
      if (approval.kind !== 'dept') {
        return sendJson(res, 400, {
          ok: false,
          code: 'wrong-kind',
          message: '该事项应由 leader 用 team_approve 批准',
        })
      }
      if (decision === 'rejected') {
        await store.decideApproval(approvalId, { status: 'rejected', decidedBy: 'user' })
        return sendJson(res, 200, { ok: true, rejected: true })
      }
      const action = approval.action ?? 'hire'
      if (action === 'fire') {
        const target = roster.roles.find((role) => role.id === approval.payload?.id)
        if (!target) return sendJson(res, 404, { ok: false, code: 'unknown-role' })
        const leaderAgent = ctx.agents.get(found.role.session)
        const fired = await fireRole(ctx, store, roster, target, leaderAgent, 'user')
        if (fired.ok === false) return sendJson(res, 409, fired)
        await store.decideApproval(approvalId, { status: 'approved', decidedBy: 'user' })
        return sendJson(res, 200, { ok: true, approval: approvalId, ...fired })
      }
      let role
      try {
        role = await materializeRole(store, roster, approval.payload)
      } catch (error) {
        return sendJson(res, 409, { ok: false, code: 'materialize-failed', message: String(error) })
      }
      await store.decideApproval(approvalId, { status: 'approved', decidedBy: 'user' })
      // 批准只创建职位：不建会话、不消耗配额。它在收到任务时才被唤醒。
      return sendJson(res, 200, {
        ok: true,
        approval: approvalId,
        role: role.id,
        session: null,
        state: 'silent',
      })
    } catch (error) {
      return sendJson(res, 400, { ok: false, code: 'bad-request', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/role', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const roleId = url.searchParams.get('roleId') ?? ''
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader' && found.role.id !== roleId) {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '只能查看自己或（leader）全员的详情' })
      }
      const role = found.roster.roles.find((r) => r.id === roleId)
      if (!role) return sendJson(res, 404, { ok: false, code: 'unknown-role' })
      const settings = await readSettings()
      const quota = quotaFor(role, settings)
      const turns = await readTurns()
      const tasks = tasksFor(await found.store.readTasks(), role.id)
      const usageMap = await readUsage()
      const recent = (await found.store.readLogEntries(role.id)).slice(-10).reverse()
      const out = found.roster.roles
        .filter((other) => other.id !== role.id && canSend(found.roster, role.id, other.id))
        .map((other) => other.id)
      const incoming = found.roster.roles
        .filter((other) => other.id !== role.id && canSend(found.roster, other.id, role.id))
        .map((other) => other.id)
      return sendJson(res, 200, {
        ok: true,
        role: {
          id: role.id,
          name: role.name,
          layer: role.layer,
          kind: role.kind,
          parent: role.parent,
          session: role.session,
          preset: role.preset ?? null,
          model: role.model ?? null,
          permission: role.permission ?? null,
        },
        manual: await found.store.readManual(role.id),
        logTail: await found.store.readLogTail(role.id, 4000),
        submitUsed: await found.store.countLogRef(role.id, 'submit', role.session ?? 'no-session'),
        submitQuota: Number.isFinite(quota) ? quota : null,
        turns: turns[role.session]?.turns ?? 0,
        turnLimit: rotationLimit(role.kind, settings),
        rotationDue: rotationDue(turns[role.session]?.turns ?? 0, role.kind, settings),
        tasks,
        recent,
        usage: {
          role: usageMap.roles[role.id] ?? emptyUsage(),
          session: usageMap.sessions[role.session]?.usage ?? emptyUsage(),
        },
        edges: { out, in: incoming },
      })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/settings', async (req, res) => {
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      if (req.method === 'GET') {
        return sendJson(res, 200, { ok: true, settings: await readSettings() })
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
      const body = await readJson(req)
      const settings = await writeSettings(body)
      return sendJson(res, 200, { ok: true, settings })
    } catch (error) {
      return sendJson(res, 400, { ok: false, code: 'bad-request', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/companies', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const state = await readState()
      const settings = await readSettings()
      const turns = await readTurns()
      const seen = new Set()
      const companies = []
      for (const entry of Object.values(state.sessions)) {
        if (!entry?.workspace || seen.has(entry.workspace)) continue
        seen.add(entry.workspace)
        try {
          const store = new CompanyStore(entry.workspace)
          const roster = await store.readRoster()
          const leader = roster.roles.find((r) => r.id === 'leader')
          const used = leader?.session ? (turns[leader.session]?.turns ?? 0) : 0
          companies.push({
            workspace: entry.workspace,
            leader: leader?.session ?? null,
            turns: used,
            limit: rotationLimit('leader', settings),
            due: rotationDue(used, 'leader', settings),
            live: Boolean(leader?.session && ctx.agents.get(leader.session)),
          })
        } catch {
          // 编制表损坏或已移走，跳过这一个工作区。
        }
      }
      return sendJson(res, 200, { ok: true, companies })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/sessions', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const workspace = url.searchParams.get('workspace') ?? ''
      const agents = ctx.agents
        .roots()
        .filter((agent) => (agent.session?.header?.cwd ?? '') === workspace)
      return sendJson(res, 200, {
        ok: true,
        sessions: agents.map((agent) => ({ id: agent.id, cwd: agent.session?.header?.cwd ?? null })),
      })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/task-verdict', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const body = await readJson(req)
      const sessionId = String(body?.sessionId ?? '')
      const id = String(body?.id ?? '')
      const decision = body?.decision === 'redo' ? 'redo' : 'done'
      const note = typeof body?.note === 'string' ? body.note : ''

      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader') {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '验收只能由 leader 会话里的用户操作' })
      }

      const ledger = await found.store.readTasks()
      const task = ledger.items.find((item) => item.id === id)
      if (!task) return sendJson(res, 404, { ok: false, code: 'not-found' })
      if (task.status !== 'review') {
        return sendJson(res, 409, { ok: false, code: 'bad-request', message: '只有待验收的任务可以做验收' })
      }
      if (decision === 'done' && depsOpen(ledger, task)) {
        return sendJson(res, 409, { ok: false, code: 'bad-request', message: '依赖还没完成，不能验收' })
      }

      const next = decision === 'done' ? 'done' : 'todo'
      const text = note.length > 0 ? note : decision === 'done' ? '用户验收通过' : '用户退回待办'
      const at = new Date().toISOString()
      const result = await found.store.mutateTasks((current) =>
        applyTaskUpdate(current, id, { status: next, note: text }, 'user', at),
      )
      await found.store.appendLog(
        'leader',
        'verdict',
        `任务 ${id} ${decision === 'done' ? '验收通过' : '退回待办'}：${text}`,
        { ref: id },
      )
      return sendJson(res, 200, { ok: true, task: result.task })
    } catch (error) {
      return sendJson(res, 400, { ok: false, code: 'bad-request', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/tool-debug', async (req, res) => {
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      let body = {}
      if (req.method === 'POST') body = await readJson(req)
      if (req.method === 'POST' && body.sessionId) {
        const agent = ctx.agents.get(String(body.sessionId))
        if (!agent) return sendJson(res, 404, { ok: false, code: 'no-agent' })
        if (body.action === 'show') {
          showTeamTools(agent)
          return sendJson(res, 200, { ok: true, restricted: TOOL_RESTRICTIONS.has(agent.id) })
        }
        let error = null
        let ok = false
        try {
          const tools = teamToolsFor(agent)
          if (typeof tools?.restrict !== 'function') error = 'no restrict'
          else {
            const dispose = tools.restrict({ deny: TEAM_TOOL_NAMES })
            TOOL_RESTRICTIONS.set(agent.id, dispose)
            ok = true
          }
        } catch (thrown) {
          error = String(thrown)
        }
        return sendJson(res, 200, { ok, error, restricted: TOOL_RESTRICTIONS.has(agent.id), names: TEAM_TOOL_NAMES.length })
      }
      const roots = ctx.agents.roots().map((agent) => {
        let toolsType = 'none'
        let restrictType = 'none'
        try {
          const tools = agent?.ctx && typeof agent.ctx.get === 'function' ? agent.ctx.get('tools') : undefined
          toolsType = typeof tools
          restrictType = typeof tools?.restrict
        } catch (error) {
          toolsType = `throw:${String(error).slice(0, 80)}`
        }
        return {
          id: agent.id,
          cwd: agent.session?.header?.cwd ?? null,
          hasCtx: Boolean(agent?.ctx),
          toolsType,
          restrictType,
          restricted: TOOL_RESTRICTIONS.has(agent.id),
        }
      })
      return sendJson(res, 200, { ok: true, names: TEAM_TOOL_NAMES.length, duplicatesSkipped: duplicateSkips, roots })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/git-probe', async (req, res) => {
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const workspace = url.searchParams.get('workspace') ?? process.cwd()
      const version = await gitRun(ctx, ['--version'], workspace, AbortSignal.timeout(10000))
      const top = await gitRun(ctx, ['rev-parse', '--show-toplevel'], workspace, AbortSignal.timeout(10000))
      return sendJson(res, 200, { ok: true, workspace, version, top })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/merges', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader') {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '合并队列只对 leader 开放' })
      }
      const ledger = await readMerges(found.store)
      const merges = ledger.items.filter((item) => item.status === 'pending' || item.status === 'blocked')
      return sendJson(res, 200, { ok: true, merges })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/merge-verdict', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const body = await readJson(req)
      const sessionId = String(body?.sessionId ?? '')
      const id = String(body?.id ?? '')
      const decision = body?.decision === 'reject' ? 'reject' : 'merge'

      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader') {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '合入只能由 leader 会话里的用户操作' })
      }

      const ledger = await readMerges(found.store)
      const merge = ledger.items.find((item) => item.id === id)
      if (!merge) return sendJson(res, 404, { ok: false, code: 'not-found' })
      if (merge.status !== 'pending' && merge.status !== 'blocked') {
        return sendJson(res, 409, { ok: false, code: 'bad-request', message: '该请求已经处理过了' })
      }

      const at = new Date().toISOString()
      if (decision === 'reject') {
        const result = await mutateMerges(found.store, (current) => ({
          ledger: {
            ...current,
            items: current.items.map((item) =>
              item.id === id ? { ...item, status: 'rejected', decidedBy: 'user', decidedAt: at } : item,
            ),
          },
          item: { ...merge, status: 'rejected', decidedBy: 'user', decidedAt: at },
        }))
        await found.store.appendLog('leader', 'merge', `驳回合并 ${merge.from} → ${merge.into}（${id}）`, { ref: id })
        return sendJson(res, 200, { ok: true, merge: result.item })
      }

      const run = (cmdArgs, cwd, signal) => gitRun(ctx, cmdArgs, cwd, signal)

      const settings = await readSettings()
      const automated = String(settings.git.verifyCommand ?? '').trim().length > 0

      // 门禁一：没有测试通过记录就不许合（配置了自动验证时，由它在合并前跑）。
      if (!automated && merge.verify?.verdict !== 'pass') {
        return sendJson(res, 409, {
          ok: false,
          code: 'bad-request',
          message: '缺少测试通过记录：测试部门要先用 team_merge_verify 记录结论',
        })
      }

      // 门禁二：主工作树必须干净，否则合并会失败或误伤未提交内容。
      const dirty = await run(['status', '--porcelain'], found.store.workspace, AbortSignal.timeout(30000))
      if (dirty.code === 0 && String(dirty.stdout).trim().length > 0) {
        return sendJson(res, 409, {
          ok: false,
          code: 'bad-request',
          message: '主工作树有未提交改动，先清理再合并',
        })
      }

      const branch = `merge/${merge.id}`

      // 已经解决过冲突：直接合入解决分支。
      if (merge.worktree && merge.status === 'blocked') {
        const ready = await mergeToBase(run, found.store.workspace, { branch, base: merge.into, tag: '' })
        if (!ready.ok) {
          await run(['merge', '--abort'], found.store.workspace, AbortSignal.timeout(30000))
          return sendJson(res, 409, {
            ok: false,
            code: 'bad-request',
            message: `合入基线失败（${ready.step}）：${ready.message}`,
          })
        }
        const done = await mutateMerges(found.store, (current) => ({
          ledger: {
            ...current,
            items: current.items.map((item) =>
              item.id === id ? { ...item, status: 'merged', decidedBy: 'user', decidedAt: at } : item,
            ),
          },
          item: { ...merge, status: 'merged', decidedBy: 'user', decidedAt: at },
        }))
        await found.store.appendLog('leader', 'merge', `合入 ${merge.from} → ${merge.into}（${id}）`, { ref: id })
        if (merge.worktree) await removeWorktree(run, found.store.workspace, merge.worktree)
        await cleanupAfterMerge(run, found.store, merge, at)
        return sendJson(res, 200, { ok: true, merge: done.item })
      }

      // 首次：在独立 worktree 里试合，冲突留在那里给部门 leader 解决。
      // 清掉上次失败残留的合并分支，否则 worktree add -b 会报 branch exists。
      await pruneWorktrees(run, found.store.workspace)
      if (await branchExists(run, found.store.workspace, branch)) {
        await deleteBranch(run, found.store.workspace, branch)
      }

      const created = await addWorktree(run, found.store.workspace, {
        branch,
        base: merge.into,
        dir: settings.git.worktreeDir,
      })
      if (!created.ok) {
        return sendJson(res, 409, {
          ok: false,
          code: 'bad-request',
          message: `建合并 worktree 失败：${created.message}`,
        })
      }
      const attempt = await mergeBranches(run, created.path, [merge.from])
      if (!attempt.ok || attempt.conflicts.length > 0) {
        const blocked = await mutateMerges(found.store, (current) => ({
          ledger: {
            ...current,
            items: current.items.map((item) =>
              item.id === id
                ? {
                    ...item,
                    status: 'blocked',
                    step: 'merge',
                    message: attempt.message,
                    worktree: created.path,
                    conflicts: attempt.conflicts,
                  }
                : item,
            ),
          },
          item: {
            ...merge,
            status: 'blocked',
            step: 'merge',
            message: attempt.message,
            worktree: created.path,
            conflicts: attempt.conflicts,
          },
        }))
        return sendJson(res, 409, {
          ok: false,
          code: 'bad-request',
          message: `合并冲突（${attempt.conflicts.length} 个文件），已留在 ${created.path} 等解决`,
          merge: blocked.item,
        })
      }

      // 自动验证：配置了 verifyCommand 就在合并 worktree 里跑一遍；退出码非 0 直接挡下。
      if (automated) {
        const check = await runVerify(ctx, settings.git.verifyCommand.trim(), created.path, AbortSignal.timeout(120000))
        if (check.code !== 0) {
          const output = `${check.stdout}\n${check.stderr}`.trim()
          const tail = output.split('\n').slice(-5).join('\n').slice(0, 800)
          const blocked = await mutateMerges(found.store, (current) => ({
            ledger: {
              ...current,
              items: current.items.map((item) =>
                item.id === id ? { ...item, status: 'blocked', step: 'verify', message: tail } : item,
              ),
            },
            item: { ...merge, status: 'blocked', step: 'verify', message: tail },
          }))
          return sendJson(res, 409, {
            ok: false,
            code: 'bad-request',
            message: `验证命令未通过（退出码 ${check.code ?? '无法启动'}）：${tail}`,
            merge: blocked.item,
          })
        }
        const record = {
          verdict: 'pass',
          by: 'plugin',
          at,
          note: `verifyCommand 退出 0：${settings.git.verifyCommand.trim().slice(0, 200)}`,
        }
        await mutateMerges(found.store, (current) => ({
          ledger: {
            ...current,
            items: current.items.map((item) => (item.id === id ? { ...item, verify: record } : item)),
          },
          item: { ...merge, verify: record },
        }))
      }

      const final = await mergeToBase(run, found.store.workspace, { branch, base: merge.into, tag: '' })
      if (!final.ok) {
        await run(['merge', '--abort'], found.store.workspace, AbortSignal.timeout(30000))
        return sendJson(res, 409, {
          ok: false,
          code: 'bad-request',
          message: `合入基线失败（${final.step}）：${final.message}`,
        })
      }

      const result = await mutateMerges(found.store, (current) => ({
        ledger: {
          ...current,
          items: current.items.map((item) =>
            item.id === id ? { ...item, status: 'merged', decidedBy: 'user', decidedAt: at } : item,
          ),
        },
        item: { ...merge, status: 'merged', decidedBy: 'user', decidedAt: at },
      }))
      await found.store.appendLog('leader', 'merge', `合入 ${merge.from} → ${merge.into}（${id}）`, { ref: id })
      await removeWorktree(run, found.store.workspace, created.path)
      await cleanupAfterMerge(run, found.store, merge, at)
      return sendJson(res, 200, { ok: true, merge: result.item })
    } catch (error) {
      return sendJson(res, 400, { ok: false, code: 'bad-request', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/reports', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const id = url.searchParams.get('id')
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader') {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '报告只对 leader 开放' })
      }

      if (id !== null && id.length > 0) {
        try {
          const text = await found.store.readReport(id)
          return sendJson(res, 200, { ok: true, id, text: text.slice(0, 200000) })
        } catch (error) {
          return sendJson(res, 404, { ok: false, code: 'not-found', message: String(error) })
        }
      }
      return sendJson(res, 200, { ok: true, reports: await found.store.listReports() })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/rules', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    }
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = String(url.searchParams.get('sessionId') ?? '')
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader') return sendJson(res, 403, { ok: false, code: 'forbidden' })

      if (req.method === 'POST') {
        const body = await readJson(req)
        const target = String(body?.target ?? 'project')
        const text = String(body?.text ?? '')
        if (target === 'project') {
          await found.store.writeConventions(text)
        } else {
          if (!found.roster.roles.some((role) => role.id === target)) {
            return sendJson(res, 404, { ok: false, code: 'unknown-role', message: `未知职位 ${target}` })
          }
          await found.store.writeRoleRules(target, text)
        }
        await found.store.appendLog('leader', 'rules', `用户直接修改规范（${target}，${text.length} 字）`, {
          ref: target,
        })
        return sendJson(res, 200, { ok: true })
      }

      const rules = {}
      for (const role of found.roster.roles) {
        const text = await found.store.readRoleRules(role.id)
        if (text.trim().length > 0) rules[role.id] = text
      }
      return sendJson(res, 200, {
        ok: true,
        conventions: await found.store.readConventions(),
        rules,
        pending: (await found.store.readRulesPending()).items,
        roles: found.roster.roles.map((role) => ({ id: role.id, name: role.name, layer: role.layer })),
      })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/rules-verdict', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const body = await readJson(req)
      const sessionId = String(body?.sessionId ?? '')
      const id = String(body?.id ?? '')
      const decision = body?.decision === 'reject' ? 'reject' : 'approve'
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader') return sendJson(res, 403, { ok: false, code: 'forbidden' })

      const pending = await found.store.readRulesPending()
      const item = pending.items.find((entry) => entry.id === id)
      if (!item) return sendJson(res, 404, { ok: false, code: 'not-found', message: `未知草稿 ${id}` })

      if (decision === 'approve') {
        if (item.target === 'project') await found.store.writeConventions(item.body)
        else await found.store.writeRoleRules(item.target, item.body)
      }
      await found.store.mutateRulesPending((ledger) => ({
        ledger: { seq: ledger.seq, items: ledger.items.filter((entry) => entry.id !== id) },
        item,
      }))
      await found.store.appendLog(item.requestedBy ?? 'leader', 'rules', `${decision === 'approve' ? '用户确认' : '用户丢弃'}规范 ${id}（${item.target}）`, { ref: id })
      return sendJson(res, 200, { ok: true, decision, item })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/tasks', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader') {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '任务总表只对 leader 开放' })
      }
      const ledger = await found.store.readTasks()
      const byId = new Map(ledger.items.map((task) => [task.id, task]))
      const tasks = ledger.items.map((task) => {
        const history = task.history ?? []
        return {
          id: task.id,
          title: task.title,
          status: task.status,
          assignee: task.assignee,
          assigneeName: found.roster.roles.find((role) => role.id === task.assignee)?.name ?? task.assignee,
          deps: (task.deps ?? []).map((id) => ({
            id,
            title: byId.get(id)?.title ?? '',
            status: byId.get(id)?.status ?? 'missing',
          })),
          updatedAt: task.updatedAt,
          refs: task.refs ?? [],
          lastNote: history.length > 0 ? history[history.length - 1] : null,
        }
      })
      return sendJson(res, 200, { ok: true, tasks })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/audit', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const settings = await readSettings()
      const requested = Number(url.searchParams.get('limit') ?? settings.auditLimit)
      const limit = Math.min(Math.max(Number.isFinite(requested) ? requested : settings.auditLimit, 1), 200)
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader') {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '审计视图只对 leader 开放' })
      }
      const rows = []
      for (const role of found.roster.roles) {
        const entries = await found.store.readLogEntries(role.id)
        for (const entry of entries) rows.push({ role: role.id, roleName: role.name, ...entry })
      }
      rows.sort((a, b) => String(b.at).localeCompare(String(a.at)))
      return sendJson(res, 200, { ok: true, entries: rows.slice(0, limit) })
    } catch (error) {
      return sendJson(res, 500, { ok: false, code: 'internal', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/manual', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const body = await readJson(req)
      const sessionId = String(body?.sessionId ?? '')
      const roleId = String(body?.roleId ?? '')
      const text = typeof body?.body === 'string' ? body.body : ''
      if (Buffer.byteLength(text, 'utf8') > 65536) {
        return sendJson(res, 413, { ok: false, code: 'too-large', message: '手册上限 64 KiB' })
      }
      const agent = ctx.agents.get(sessionId)
      if (!agent) return sendJson(res, 409, { ok: false, code: 'session-not-live' })
      const found = await resolveCompany(agent)
      if (!found || !found.role) return sendJson(res, 404, { ok: false, code: 'not-activated' })
      if (found.role.id !== 'leader' && found.role.id !== roleId) {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '只能编辑自己的手册' })
      }
      const role = found.roster.roles.find((r) => r.id === roleId)
      if (!role) return sendJson(res, 404, { ok: false, code: 'unknown-role' })
      await found.store.writeManual(roleId, text)
      await found.store.appendLog(roleId, 'manual', '手册已更新（界面编辑）', { ref: found.role.id })
      return sendJson(res, 200, { ok: true, bytes: Buffer.byteLength(text, 'utf8') })
    } catch (error) {
      return sendJson(res, 400, { ok: false, code: 'bad-request', message: String(error) })
    }
  })

  route('/dsh-engineering-team/api/toggle', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
    if (!trusted(req)) return sendJson(res, 403, { ok: false, code: 'forbidden' })
    try {
      const body = await readJson(req)
      const sessionId = String(body?.sessionId ?? '')
      const enabled = body?.enabled === true
      if (sessionId.length === 0) return sendJson(res, 400, { ok: false, code: 'bad-request', message: 'sessionId is required' })
      if (!enabled) return sendJson(res, 200, await closeCompany(sessionId))
      const agent = ctx.agents.get(sessionId)
      if (!agent) {
        return sendJson(res, 409, { ok: false, code: 'session-not-live', message: '该会话当前不在线，无法开启编制' })
      }
      const result = await openCompany(ctx, agent)
      return sendJson(res, result.ok === false ? 400 : 200, result)
    } catch (error) {
      return sendJson(res, 400, { ok: false, code: 'bad-request', message: String(error) })
    }
  })

  // 每个被编制系统接管的会话，启动时注入身份段与规则。
  ctx.on('agent/created', async ({ agent }) => {
    try {
      const found = await resolveCompany(agent)
      if (!found || !found.role) return
      const manual = await found.store.readManual(found.role.id)
      agent.ctx.systemPrompt.section({
        name: 'company:role',
        order: 260,
        text: () => {
          const lines = [
            `[编制系统] 你是「${found.role.name}」(${found.role.id})，第 ${found.role.layer} 层。`,
            found.role.parent ? `直接上级：${found.role.parent}。` : '你是总负责人。',
            '所有跨职位沟通都用 team_send；它写的是只追加的关系文档。',
            '只读写给自己（to=你）的文档。',
          ]
          if (manual.trim().length > 0) lines.push(`工作手册见 .engineering-team/roles/${found.role.id}/MANUAL.md。`)
          return lines.join('\n')
        },
      })
    } catch {
      // 注入失败不应阻止会话启动；工具调用时还会再解析一次。
    }
  })

  tool({
    name: 'team_open',
    description:
      '初始化当前工作区的编制（leader + 执行部 + 测试部，执行者为 0），并把当前会话登记为 leader。只在用户明确要求时调用；用户界面上的开关会直接调用同一入口。',
    parameters: {},
    output: jsonOutput,
    async execute(_args, exec) {
      return openCompany(ctx, exec.agent)
    },
  })

  tool({
    name: 'team_status',
    description: '编制快照：每个职位的层、上级、在职会话与运行状态、入箱未读。只读。',
    parameters: {},
    output: jsonOutput,
    async execute(_args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found) return refuse('not-activated', '编制系统未开启。请用户在对话界面用「公司」按钮开启。')
      const { store, roster } = found
      const settings = await readSettings()
      const turns = await readTurns()
      const counts = taskCounts(await store.readTasks())
      const usageMap = await readUsage()
      const rows = []
      for (const role of roster.roles) {
        const live = agentOf(ctx, role.session)
        const inbox = await store.listInbox(role.id, roster)
        const cursors = await store.readCursors(role.id)
        const quota = quotaFor(role, settings)
        const submitUsed = await store.countLogRef(role.id, 'submit', role.session ?? 'no-session')
        rows.push({
          id: role.id,
          name: role.name,
          layer: role.layer,
          parent: role.parent,
          kind: role.kind,
          session: role.session,
          running: live?.status === 'running',
          unread: inbox.reduce((sum, row) => sum + Math.max(0, row.lastSeq - (cursors[row.from] ?? 0)), 0),
          submitUsed,
          submitQuota: Number.isFinite(quota) ? quota : null,
          turns: turns[role.session]?.turns ?? 0,
          turnLimit: rotationLimit(role.kind, settings),
          rotationDue: rotationDue(turns[role.session]?.turns ?? 0, role.kind, settings),
          tasks: counts[role.id] ?? {},
          usage: usageMap.roles[role.id] ?? emptyUsage(),
        })
      }
      try {
        await drainQueue(store, roster, exec.signal, settings.maxRunning)
      } catch {
        // 队列重投失败不影响快照本身。
      }
      return { ok: true, workspace: store.workspace, you: found.role?.id, roles: rows }
    },
  })

  tool({
    name: 'team_hire',
    description:
      '登记一个职位。新职位只登记为待批（部门需用户批准、执行者需 leader 批准），批准后职位存在但保持静默：不会创建会话、不消耗配额，直到你用 team_send 给它派活。已有职位调用本工具是幂等的，只返回其状态。',
    parameters: {
      id: { type: 'string', required: true, description: '职位 id（kebab-case）。' },
      name: { type: 'string', description: '显示名；职位已存在时可省略。' },
      kind: {
        type: 'string',
        description: '职位类型：dept-lead | test-lead | executor | test-executor。职位已存在时可省略。',
      },
      preset: { type: 'string', description: '该职位会话使用的 agent 预设 id。' },
      model: { type: 'string', description: '钉住 provider/model，例如 deepseek-account/deepseek-flash。' },
      permission: {
        type: 'string',
        description: '钉住权限：read-only | workspace-write | danger-full-access；省略则沿用部署默认。',
      },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found) return refuse('not-activated', '编制系统未开启')
      if (!found.role) return refuse('no-role', '当前会话没有对应职位')
      const { store, roster, role: caller } = found

      const id = requireRoleId(args.id)
      if (id === caller.id) return refuse('self', '不能给自己到岗')

      const existing = roster.roles.find((r) => r.id === id)
      if (existing) {
        return {
          ok: true,
          role: existing.id,
          session: existing.session,
          state: existing.session ? 'running' : 'silent',
          message: existing.session
            ? '该职位已有在职会话。'
            : '职位已存在且处于静默待命：只有收到消息/任务时才会创建会话。用 team_send 给它派活。',
        }
      }

      if (!args.name || !args.kind) return refuse('missing-kind', '新建职位需要 name 与 kind')
      const layer = KINDS[args.kind]
      if (layer === undefined) return refuse('bad-kind', `未知职位类型 ${args.kind}`)
      if (layer !== caller.layer + 1) return refuse('bad-layer', `第 ${caller.layer} 层只能建第 ${caller.layer + 1} 层职位`)
      if (layer !== 2 && layer !== 3) return refuse('bad-layer', '只支持新建第 2 层或第 3 层职位')

      const permission = args.permission === undefined ? null : String(args.permission).trim()
      if (permission !== null && !PERMISSIONS.has(permission)) {
        return refuse(
          'bad-permission',
          `未知权限 ${permission}；可选 read-only / workspace-write / danger-full-access`,
        )
      }
      const pin = args.model === undefined ? null : String(args.model).trim()
      if (pin !== null && parseModelRoute(pin) === undefined) {
        return refuse('bad-model-pin', 'model 必须是 provider/model 形式，例如 deepseek-account/deepseek-flash')
      }

      // 机械门禁：新建职位先只登记待批，批准前职位根本不存在。
      const approval = await store.createApproval({
        kind: layer === 2 ? 'dept' : 'executor',
        requestedBy: caller.id,
        payload: {
          id,
          name: args.name,
          kind: args.kind,
          layer,
          parent: caller.id,
          preset: args.preset ?? null,
          model: pin,
          permission,
        },
      })
      await store.appendLog(caller.id, 'request', `申请新建 ${args.name}（${args.kind}），待批 ${approval.id}`, {
        ref: approval.id,
      })

      if (layer === 3) {
        const leaderRole = roster.roles.find((r) => r.layer === 1)
        if (leaderRole) {
          await deliverWithCap(ctx, roster, caller, leaderRole, agent, store, exec.signal, undefined, (await readSettings()).maxRunning)
        }
      }

      return {
        ok: false,
        code: 'pending-approval',
        approval: approval.id,
        message:
          layer === 2
            ? '新建部门已登记为待批；在用户于界面批准之前，该职位不存在。'
            : '新建执行者已登记为待批；在 leader 用 team_approve 批准之前，该职位不存在。',
      }
    },
  })

  tool({
    name: 'team_approve',
    description:
      'leader 批准一条待批事项（目前只支持执行者增员）。部门新建只能由用户在界面上批准，leader 无权代批。批准只创建职位，不创建会话、不消耗配额；该职位保持静默直到被派活。',
    parameters: {
      approval: { type: 'string', required: true, description: '待批事项 id。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found) return refuse('not-activated', '编制系统未开启')
      if (!found.role) return refuse('no-role', '当前会话没有对应职位')
      const { store, roster, role: caller } = found
      if (caller.id !== 'leader') return refuse('leader-only', '只有 leader 能批准执行者增员')

      const pending = await store.listApprovals('pending')
      const approval = pending.find((item) => item.id === args.approval)
      if (!approval) return refuse('unknown-approval', '找不到该待批事项')
      if (approval.kind !== 'executor') return refuse('user-only', '部门新建必须由用户在界面上批准')

      const requester = roster.roles.find((r) => r.id === approval.requestedBy)
      if (!requester) return refuse('unknown-requester', '申请者已不存在')
      if (requester.parent !== caller.id) return refuse('not-your-report', '申请者不是你的直接下属')

      if ((approval.action ?? 'hire') === 'fire') {
        const target = roster.roles.find((role) => role.id === approval.payload?.id)
        if (!target) return refuse('unknown-role', '待撤销的职位已不存在')
        const parentAgent = agentOf(ctx, requester.session)
        const fired = await fireRole(ctx, store, roster, target, parentAgent, caller.id)
        if (fired.ok === false) return fired
        await store.decideApproval(approval.id, { status: 'approved', decidedBy: caller.id })
        return fired
      }

      let role
      try {
        role = await materializeRole(store, roster, approval.payload)
      } catch (error) {
        return refuse('materialize-failed', String(error))
      }
      await store.decideApproval(approval.id, { status: 'approved', decidedBy: caller.id })
      return {
        ok: true,
        role: role.id,
        session: null,
        state: 'silent',
        message: '职位已创建，静默待命；用 team_send 派活时才会创建会话。',
      }
    },
  })

  tool({
    name: 'team_release',
    description:
      '让一个下属职位回到静默：释放它的驻留会话（会话本身落盘保留），职位、手册、日志都不动。用于"先有职位，等有活再唤醒"。',
    parameters: {
      role: { type: 'string', required: true, description: '下属职位 id。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found
      const target = roster.roles.find((r) => r.id === args.role)
      if (!target) return refuse('unknown-role', `未知职位 ${args.role}`)
      if (target.parent !== caller.id) return refuse('not-your-report', '只能释放自己的直接下属')
      if (!target.session) {
        return { ok: true, role: target.id, state: 'silent', message: '本来就没有会话，已经是静默状态。' }
      }
      const parentAgent = agentOf(ctx, caller.session)
      if (!parentAgent) return refuse('caller-offline', '调用者会话不在线')
      try {
        await ctx.subagents.drainChildren(parentAgent, [target.session])
      } catch {
        // 释放失败不阻断：会话落盘保留，仍可在下次派活时恢复。
      }
      await store.bindSession(target.id, null)
      await store.appendLog(target.id, 'release', `会话 ${target.session} 释放，回到静默待命`, {
        ref: target.session,
      })
      return { ok: true, role: target.id, state: 'silent', released: target.session }
    },
  })

  tool({
    name: 'team_fire',
    description:
      '撤一个职位。部门撤销需用户在界面上批准，执行者撤销需 leader 用 team_approve 批准；批准前职位仍然存在。职位还有下属时先撤下属。',
    parameters: {
      role: { type: 'string', required: true, description: '要撤销的下属职位 id。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found
      const target = roster.roles.find((r) => r.id === args.role)
      if (!target) return refuse('unknown-role', `未知职位 ${args.role}`)
      if (target.parent !== caller.id) return refuse('not-your-report', '只能撤销自己的直接下属')
      if (roster.roles.some((role) => role.parent === target.id)) {
        return refuse('has-children', '该职位还有下属，先撤下属')
      }

      const kind = target.layer === 2 ? 'dept' : 'executor'
      const approval = await store.createApproval({
        kind,
        action: 'fire',
        requestedBy: caller.id,
        payload: { id: target.id, name: target.name },
      })
      await store.appendLog(caller.id, 'request', `申请撤销 ${target.name}，待批 ${approval.id}`, {
        ref: approval.id,
      })
      if (target.layer === 3) {
        const leaderRole = roster.roles.find((r) => r.layer === 1)
        if (leaderRole) {
          await deliverWithCap(ctx, roster, caller, leaderRole, agent, store, exec.signal, undefined, (await readSettings()).maxRunning)
        }
      }
      return {
        ok: false,
        code: 'pending-approval',
        approval: approval.id,
        message:
          target.layer === 2
            ? '撤销部门已登记为待批；用户批准前职位仍然存在。'
            : '撤销执行者已登记为待批；leader 批准前职位仍然存在。',
      }
    },
  })

  tool({
    name: 'team_handover',
    description:
      '上级给自己刚归档的下属补一段交接文档，追加到该职位的运行日志末尾；轮换后的新会话会读到。',
    parameters: {
      role: { type: 'string', required: true, description: '下属职位 id。' },
      body: { type: 'string', required: true, description: '交接内容；追加到日志，不改动已有内容。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found
      const target = roster.roles.find((r) => r.id === args.role)
      if (!target) return refuse('unknown-role', `未知职位 ${args.role}`)
      if (target.parent !== caller.id) return refuse('not-your-report', '只能给自己的直接下属补交接')
      const result = await store.appendLog(target.id, 'handover', args.body, { ref: caller.id })
      return { ok: true, role: target.id, seq: result.seq }
    },
  })

  tool({
    name: 'team_send',
    description:
      '给一个有向边写消息：追加到边文档并唤醒对方。对方只会收到指针与哈希，正文留在文档里。边方向不合规会在写入前拒绝。',
    parameters: {
      to: { type: 'string', required: true, description: '目标职位 id。' },
      body: { type: 'string', required: true, description: '正文；原样写入，不做摘要。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: from } = found
      const to = roster.roles.find((r) => r.id === args.to)
      if (!to) return refuse('unknown-role', `未知职位 ${args.to}`)
      if (!canSend(roster, from.id, to.id)) {
        return refuse('edge-denied', `编制表不允许 ${from.id} -> ${to.id} 这条边`)
      }
      const appended = await store.appendEdge(from.id, to.id, args.body)
      await store.appendReceipt(to.id, {
        edge: `${from.id}__to__${to.id}`,
        seq: appended.seq,
        sha256: appended.sha256,
      })

      const settings = await readSettings()
      await drainQueue(store, roster, exec.signal, settings.maxRunning)
      const delivery = await deliverWithCap(
        ctx,
        roster,
        from,
        to,
        agent,
        store,
        exec.signal,
        undefined,
        settings.maxRunning,
      )
      return {
        ok: true,
        seq: appended.seq,
        sha256: appended.sha256,
        edge: `.engineering-team/edges/${from.id}__to__${to.id}.md`,
        delivery,
      }
    },
  })

  tool({
    name: 'team_broadcast',
    description:
      '一条消息同时发给多个允许的边：每个目标各写自己那份关系文档（不共享），并各自唤醒。省略 to 时发给所有允许的下属。',
    parameters: {
      body: { type: 'string', required: true, description: '正文；原样写入每条边。' },
      to: {
        type: 'array',
        items: { type: 'string' },
        description: '目标职位 id 列表；省略 = 所有允许的下属。',
      },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: from } = found

      const body = String(args.body ?? '').trim()
      if (body.length === 0) return refuse('bad-request', '正文不能为空')

      const wanted = Array.isArray(args.to) && args.to.length > 0 ? args.to : roster.roles.map((role) => role.id)
      const targets = wanted
        .filter((id) => id !== from.id)
        .map((id) => roster.roles.find((role) => role.id === id))
        .filter((role) => role !== undefined && canSend(roster, from.id, role.id))

      if (targets.length === 0) {
        return refuse('edge-denied', '没有可发送的目标：检查边方向，或显式给 to')
      }

      const settings = await readSettings()
      await drainQueue(store, roster, exec.signal, settings.maxRunning)

      const results = []
      for (const to of targets) {
        const appended = await store.appendEdge(from.id, to.id, body)
        await store.appendReceipt(to.id, {
          edge: `${from.id}__to__${to.id}`,
          seq: appended.seq,
          sha256: appended.sha256,
        })
        let delivery
        try {
          delivery = await deliverWithCap(
            ctx,
            roster,
            from,
            to,
            agent,
            store,
            exec.signal,
            undefined,
            settings.maxRunning,
          )
        } catch (error) {
          delivery = { delivered: false, reason: String(error) }
        }
        results.push({ to: to.id, seq: appended.seq, delivery })
      }

      await store.appendLog(from.id, 'broadcast', `广播给 ${targets.map((t) => t.id).join(', ')}`, {
        ref: String(results.length),
      })
      return { ok: true, count: results.length, results }
    },
  })

  tool({
    name: 'team_read',
    description: '读取写给自己（to=你）的关系文档新增部分，并推进未读游标。只返回允许你读的边。',
    parameters: {
      from: { type: 'string', description: '只看某一条来源边；省略则读全部入箱。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role } = found
      const cursors = await store.readCursors(role.id)
      const sources = roster.roles.filter(
        (r) => r.id !== role.id && canSend(roster, r.id, role.id) && (!args.from || r.id === args.from),
      )
      const out = []
      for (const source of sources) {
        const cursor = cursors[source.id] ?? 0
        const { blocks, lastSeq } = await store.readEdge(source.id, role.id, cursor)
        if (blocks.length === 0) continue
        out.push({
          from: source.id,
          fromName: source.name,
          edge: `.engineering-team/edges/${source.id}__to__${role.id}.md`,
          blocks: blocks.map((b) => ({ seq: b.seq, at: b.at, body: b.body })),
        })
        await store.markRead(role.id, source.id, lastSeq)
      }
      return { ok: true, role: role.id, inbox: out, unread: out.length }
    },
  })

  tool({
    name: 'team_submit',
    description:
      '把一个完整包提交到第 x 层：独占创建、写完即不可变，原文完整入库；通知该层只带指针与哈希。用于"细节必须原样到达某一层"的场合。',
    parameters: {
      layer: { type: 'integer', required: true, description: '目标层号：1..3。' },
      body: { type: 'string', required: true, description: '完整正文；原样写入，不做摘要。' },
      note: { type: 'string', description: '一句话说明这个包是什么。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role } = found
      const layer = Number(args.layer)
      if (!Number.isInteger(layer) || layer < 1 || layer > 3) return refuse('bad-layer', 'layer 必须是 1..3')

      // 直交配额：测试部门份额最多，普通执行者最少；按当前会话计数。
      const settings = await readSettings()
      const quota = quotaFor(role, settings)
      const countRef = role.session ?? 'no-session'
      const used = await store.countLogRef(role.id, 'submit', countRef)
      if (Number.isFinite(quota) && used >= quota) {
        return refuse(
          'quota-exhausted',
          `本会话的直交配额已用完（${used}/${quota}）。改用 team_send 走普通边文档；轮换后会获得新配额。`,
        )
      }

      const created = await store.submitLayer(layer, args.body, { from: role.id, note: args.note })
      const targets = roster.roles.filter((r) => r.layer === layer && r.id !== role.id)
      const deliveries = []
      for (const target of targets) {
        deliveries.push(
          await deliverWithCap(ctx, roster, role, target, agent, store, exec.signal, {
            kind: 'layer',
            layer,
            id: created.id,
            sha256: created.sha256,
          }, settings.maxRunning),
        )
      }
      await store.appendLog(role.id, 'submit', `提交第 ${layer} 层：${created.id}`, { ref: countRef })
      return {
        ok: true,
        id: created.id,
        layer,
        sha256: created.sha256,
        file: created.file,
        deliveries,
        quota: Number.isFinite(quota) ? { used: used + 1, limit: quota } : { used: used + 1, limit: null },
      }
    },
  })

  tool({
    name: 'team_read_layer',
    description: '按 id 读取一个 layer 包的原文，并返回其哈希以便核对是否被改动。',
    parameters: {
      layer: { type: 'integer', required: true, description: '层号 1..3。' },
      id: { type: 'string', required: true, description: 'layer 包 id。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found) return refuse('not-activated', '编制系统未开启')
      const layer = Number(args.layer)
      try {
        const pack = await found.store.readLayer(layer, String(args.id))
        return { ok: true, ...pack }
      } catch (error) {
        return refuse('not-found', String(error))
      }
    },
  })

  tool({
    name: 'team_archive',
    description:
      '在轮换前归档：把自己的任务进度、关键决策、未决疑问写进运行日志，并绑定当前会话 id。没有这一步，team_rotate 会拒绝。',
    parameters: {
      body: { type: 'string', required: true, description: '归档内容：任务进度、关键决策、未解决疑问。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      if (!found.role.session) return refuse('no-session', '当前职位还没有在职会话')
      const result = await found.store.appendLog(found.role.id, 'archive', args.body, { ref: found.role.session })
      return { ok: true, role: found.role.id, seq: result.seq, session: found.role.session }
    },
  })

  tool({
    name: 'team_rotate',
    description:
      '轮换一个下属职位的会话：前置要求该职位已为当前会话归档；释放旧会话（保留落盘），新建会话承担同一职位并重绑。上级用它给下级换人。',
    parameters: {
      role: { type: 'string', required: true, description: '要被轮换的下属职位 id。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found
      const target = roster.roles.find((r) => r.id === args.role)
      if (!target) return refuse('unknown-role', `未知职位 ${args.role}`)
      if (target.parent !== caller.id) return refuse('not-your-report', '只能轮换自己的直接下属')
      return rotateRole(ctx, store, roster, target, caller, exec.signal)
    },
  })

  tool({
    name: 'team_task_create',
    description:
      '创建一个任务并派给某个职位：leader 可派给任何非 leader 职位，其余只能派给自己或直接下属。创建会唤醒对方并通知。',
    parameters: {
      title: { type: 'string', required: true, description: '任务标题（一句话）。' },
      assignee: { type: 'string', required: true, description: '负责的职位 id。' },
      body: { type: 'string', description: '任务说明、验收标准。' },
      deps: { type: 'array', items: { type: 'string' }, description: '依赖的任务 id；未完成前不能开始。' },
      refs: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', description: 'file | commit | build | image | log | url' },
            target: { type: 'string', description: '路径 / 提交号 / 构建 id / URL。' },
            note: { type: 'string' },
          },
          required: ['target'],
        },
        description: '产物引用：完成这件事时产出的文件、提交、构建、截图。',
      },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found

      const title = String(args.title ?? '').trim()
      if (title.length === 0) return refuse('bad-request', '标题不能为空')
      if (!roster.roles.some((role) => role.id === args.assignee)) {
        return refuse('unknown-role', `未知职位 ${args.assignee}`)
      }
      if (!canAssign(roster, caller.id, args.assignee)) {
        return refuse('not-your-report', '只能派给自己或直接下属')
      }

      const settings = await readSettings()
      const at = new Date().toISOString()
      const result = await store.mutateTasks((ledger) =>
        createTask(
          ledger,
          { title, body: args.body ?? '', assignee: args.assignee, creator: caller.id, deps: args.deps ?? [], refs: args.refs ?? [] },
          at,
        ),
      )
      await store.appendLog(
        caller.id,
        'task',
        `创建任务 ${result.task.id}「${title}」→ ${args.assignee}`,
        { ref: result.task.id },
      )

      const target = roster.roles.find((role) => role.id === args.assignee)
      let delivery
      try {
        delivery = await deliverWithCap(
          ctx,
          roster,
          caller,
          target,
          agent,
          store,
          exec.signal,
          { kind: 'task', id: result.task.id, title },
          settings.maxRunning,
        )
      } catch (error) {
        delivery = { delivered: false, reason: String(error) }
      }
      return { ok: true, task: result.task, delivery }
    },
  })

  tool({
    name: 'team_task_update',
    description:
      '更新任务状态：负责人可推进为 doing / blocked / review；done 与退回 todo 需要创建者或负责人的上级。依赖未完成时不能开始。',
    parameters: {
      id: { type: 'string', required: true, description: '任务 id，如 t-3。' },
      status: { type: 'string', description: 'todo | doing | review | done | blocked' },
      note: { type: 'string', description: '本次变更说明（写进历史）。' },
      refs: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', description: 'file | commit | build | image | log | url' },
            target: { type: 'string' },
            note: { type: 'string' },
          },
          required: ['target'],
        },
        description: '追加产物引用（不是替换）。',
      },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found

      const ledger = await store.readTasks()
      const task = ledger.items.find((item) => item.id === args.id)
      if (!task) return refuse('not-found', `未知任务 ${args.id}`)

      if (typeof args.status === 'string') {
        if (!canChangeStatus(roster, task, caller.id, args.status)) {
          return refuse('forbidden', `没有把你把任务推到 ${args.status} 的权限`)
        }
        if ((args.status === 'doing' || args.status === 'review' || args.status === 'done') && depsOpen(ledger, task)) {
          return refuse('bad-request', '依赖任务还没完成，不能开始')
        }
        if (args.status === 'review') {
          const settings = await readSettings()
          if (settings.git.requireBranchForReview && !task.branch) {
            return refuse('bad-request', '当前设置要求进入待验收前先开分支（team_task_start）')
          }
        }
      }

      const addingRefs = Array.isArray(args.refs) && args.refs.length > 0
      if (addingRefs) {
        const allowed =
          caller.id === task.assignee || isSuperior(roster, caller.id, task.assignee) || caller.id === 'leader'
        if (!allowed) return refuse('forbidden', '只有负责人或其上级能给任务挂产物')
      }

      const at = new Date().toISOString()
      const result = await store.mutateTasks((current) =>
        applyTaskUpdate(current, args.id, { status: args.status, note: args.note, refs: args.refs }, caller.id, at),
      )
      await store.appendLog(caller.id, 'task', `任务 ${args.id} → ${result.task.status}`, { ref: args.id })
      return { ok: true, task: result.task }
    },
  })

  tool({
    name: 'team_task_list',
    description: '列出任务；可按负责人与状态过滤。给 leader 看全局、给部门看自己名下的。',
    parameters: {
      assignee: { type: 'string', description: '只看这个职位的任务。' },
      status: { type: 'string', description: '只看这个状态。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const ledger = await found.store.readTasks()
      let items = ledger.items
      if (args.assignee) items = items.filter((task) => task.assignee === args.assignee)
      if (args.status) items = items.filter((task) => task.status === args.status)
      return { ok: true, tasks: items }
    },
  })

  tool({
    name: 'team_task_start',
    description:
      '给任务开一条分支与 worktree（没有则建），把负责人的工作目录切过去，并把任务推进为 doing。需要工作区是 git 仓库。',
    parameters: { id: { type: 'string', required: true, description: '任务 id，如 t-3。' } },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found

      const ledger = await store.readTasks()
      const task = ledger.items.find((item) => item.id === args.id)
      if (!task) return refuse('not-found', `未知任务 ${args.id}`)

      const owns = caller.id === task.assignee || isSuperior(roster, caller.id, task.assignee) || caller.id === 'leader'
      if (!owns) return refuse('forbidden', '只有负责人或其上级能开分支')
      if (depsOpen(ledger, task)) return refuse('bad-request', '依赖任务还没完成，不能开始')

      const settings = await readSettings()
      const run = (cmdArgs, cwd, signal) => gitRun(ctx, cmdArgs, cwd, signal)
      if (!(await isGitRepo(run, store.workspace))) {
        const top = await run(['rev-parse', '--show-toplevel'], store.workspace, exec.signal)
        if (top.spawnError) {
          return refuse('bad-request', `git 无法启动（环境问题，不是仓库问题）：${String(top.spawnError).split('\n')[0]}`)
        }
        const detected = top.code === 0 ? String(top.stdout).trim() : ''
        const detail = String(top.stderr ?? '').split('\n')[0]
        return refuse(
          'bad-request',
          `工作区不是 git 仓库：${store.workspace}${detected.length > 0 ? `（检测到的仓库根：${detected}）` : ''}${detail.length > 0 ? `（git 说：${detail}）` : ''}`,
        )
      }
      if (task.branch && task.worktree) {
        return { ok: true, task, branch: task.branch, worktree: task.worktree, reused: true }
      }

      const branch = branchName(settings.git.branchPrefix, task.id)
      const ignored = await worktreeIgnored(store, settings.git.worktreeDir)
      const companyIgnored = await worktreeIgnored(store, '.engineering-team')
      const created = await addWorktree(run, store.workspace, {
        branch,
        base: settings.git.baseBranch,
        dir: settings.git.worktreeDir,
      })
      if (!created.ok) return refuse('bad-request', `建 worktree 失败：${created.message}`)

      const at = new Date().toISOString()
      const result = await store.mutateTasks((current) =>
        applyTaskUpdate(
          current,
          task.id,
          { status: 'doing', branch, worktree: created.path, note: `开分支 ${branch}` },
          caller.id,
          at,
        ),
      )

      // 负责人在线就把它的工作目录切到 worktree。
      const assigneeRole = roster.roles.find((role) => role.id === task.assignee)
      const assigneeAgent = agentOf(ctx, assigneeRole?.session)
      const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
      let cwdMoved = false
      if (assigneeAgent && workingDirectory?.set) {
        try {
          await workingDirectory.set(assigneeAgent, created.path)
          cwdMoved = true
        } catch {
          // 切目录失败不阻断：分支与 worktree 已经建好。
        }
      }
      await store.appendLog(task.assignee, 'branch', `任务 ${task.id} 开分支 ${branch}`, { ref: task.id })
      return {
        ok: true,
        task: result.task,
        branch,
        worktree: created.path,
        cwdMoved,
        ...(ignored && companyIgnored
          ? {}
          : {
              warning: [
                ignored ? null : `${settings.git.worktreeDir} 不在 .gitignore 里`,
                companyIgnored ? null : '.engineering-team 不在 .gitignore 里（合并门禁会因工作树脏而拒绝）',
              ]
                .filter(Boolean)
                .join('；'),
            }),
      }
    },
  })

  tool({
    name: 'team_merge_request',
    description:
      '发起一条合并请求（from → into，默认基线分支）。不会立即合并：要等测试结论与用户在面板批准，插件才执行 git merge。',
    parameters: {
      from: { type: 'string', required: true, description: '来源分支，如 feat/t-3。' },
      into: { type: 'string', description: '目标分支，默认设置里的基线分支。' },
      note: { type: 'string', description: '这次合并的说明（会进审计）。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, role: caller } = found

      if (caller.id !== 'leader' && !caller.id.endsWith('-lead')) {
        return refuse('forbidden', '只有 leader 或部门 leader 能发起合并')
      }
      const settings = await readSettings()
      const run = (cmdArgs, cwd, signal) => gitRun(ctx, cmdArgs, cwd, signal)
      if (!(await isGitRepo(run, store.workspace))) return refuse('bad-request', '工作区不是 git 仓库')

      const exists = await run(['rev-parse', '--verify', '--quiet', args.from], store.workspace, exec.signal)
      if (exists.code !== 0) return refuse('not-found', `分支 ${args.from} 不存在`)

      const into = typeof args.into === 'string' && args.into.length > 0 ? args.into : settings.git.baseBranch
      const at = new Date().toISOString()
      const result = await mutateMerges(store, (ledger) => {
        const seq = ledger.seq + 1
        const item = {
          id: `m-${seq}`,
          from: args.from,
          into,
          requestedBy: caller.id,
          at,
          status: 'pending',
          note: typeof args.note === 'string' ? args.note : '',
        }
        return { ledger: { seq, items: [...ledger.items, item] }, item }
      })
      await store.appendLog(caller.id, 'merge', `请求合并 ${args.from} → ${into}（${result.item.id}）`, {
        ref: result.item.id,
      })
      return { ok: true, merge: result.item }
    },
  })

  tool({
    name: 'team_merge_verify',
    description:
      '给一条合并请求记录测试结论。没有"通过"记录，用户面板不会放行合入——这是门禁，不是建议。',
    parameters: {
      id: { type: 'string', required: true, description: '合并请求 id，如 m-1。' },
      verdict: { type: 'string', required: true, description: 'pass | fail' },
      note: { type: 'string', description: '测试说明（引用了哪个构建/日志）。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, role: caller } = found

      if (!(caller.id === 'test-lead' || caller.id === 'test-executor' || caller.id === 'leader')) {
        return refuse('forbidden', '只有测试部门或 leader 能给测试结论')
      }
      const ledger = await readMerges(store)
      const merge = ledger.items.find((item) => item.id === args.id)
      if (!merge) return refuse('not-found', '未知合并请求')
      if (merge.status === 'merged' || merge.status === 'rejected') {
        return refuse('bad-request', '该请求已经结束')
      }

      const verdict = args.verdict === 'fail' ? 'fail' : 'pass'
      const at = new Date().toISOString()
      const record = { verdict, by: caller.id, at, note: typeof args.note === 'string' ? args.note : '' }
      const result = await mutateMerges(store, (current) => ({
        ledger: {
          ...current,
          items: current.items.map((item) => (item.id === args.id ? { ...item, verify: record } : item)),
        },
        item: { ...merge, verify: record },
      }))
      await store.appendLog(caller.id, 'verify', `合并 ${args.id} 测试${verdict === 'pass' ? '通过' : '不通过'}`, {
        ref: args.id,
      })
      return { ok: true, merge: result.item }
    },
  })

  tool({
    name: 'team_merge_resolve',
    description:
      '在冲突 worktree 里提交解决结果（部门 leader 用）。提交后请求回到待批，用户可再次点合入。',
    parameters: {
      id: { type: 'string', required: true, description: '合并请求 id。' },
      message: { type: 'string', description: '解决说明（会写进提交与审计）。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, role: caller } = found

      if (!(caller.id === 'leader' || caller.id.endsWith('-lead'))) {
        return refuse('forbidden', '只有 leader 或部门 leader 能解决冲突')
      }
      const ledger = await readMerges(store)
      const merge = ledger.items.find((item) => item.id === args.id)
      if (!merge) return refuse('not-found', '未知合并请求')
      if (!merge.worktree) return refuse('bad-request', '这条请求没有冲突 worktree')

      const run = (cmdArgs, cwd, signal) => gitRun(ctx, cmdArgs, cwd, signal)
      const committed = await commitAll(
        run,
        merge.worktree,
        typeof args.message === 'string' && args.message.length > 0 ? args.message : `resolve ${merge.id}`,
      )
      if (!committed.ok) return refuse('bad-request', `提交失败：${committed.message}`)

      const at = new Date().toISOString()
      const result = await mutateMerges(store, (current) => ({
        ledger: {
          ...current,
          items: current.items.map((item) =>
            item.id === args.id ? { ...item, status: 'pending', resolvedAt: at, resolvedBy: caller.id } : item,
          ),
        },
        item: { ...merge, status: 'pending', resolvedAt: at, resolvedBy: caller.id },
      }))
      await store.appendLog(caller.id, 'merge', `解决合并冲突 ${args.id}`, { ref: args.id })
      return { ok: true, merge: result.item }
    },
  })

  tool({
    name: 'team_task_commit',
    description:
      '在任务自己的 worktree 里提交改动，并把提交号记进任务产物。需要任务已经开过分支（team_task_start）。',
    parameters: {
      id: { type: 'string', required: true, description: '任务 id。' },
      message: { type: 'string', required: true, description: '提交说明（会拼上任务 id 作为前缀）。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found

      const ledger = await store.readTasks()
      const task = ledger.items.find((item) => item.id === args.id)
      if (!task) return refuse('not-found', `未知任务 ${args.id}`)
      const owns = caller.id === task.assignee || isSuperior(roster, caller.id, task.assignee) || caller.id === 'leader'
      if (!owns) return refuse('forbidden', '只有负责人或其上级能提交')
      if (!task.worktree) return refuse('bad-request', '任务还没有 worktree，先调 team_task_start')

      const run = (cmdArgs, cwd, signal) => gitRun(ctx, cmdArgs, cwd, signal)
      const text = String(args.message ?? '').trim()
      if (text.length === 0) return refuse('bad-request', '提交说明不能为空')

      const committed = await commitAll(run, task.worktree, `${task.id}: ${text}`)
      if (!committed.ok) return refuse('bad-request', `提交失败：${committed.message}`)

      const head = await run(['rev-parse', 'HEAD'], task.worktree, AbortSignal.timeout(15000))
      const commit = head.code === 0 ? String(head.stdout).trim() : ''

      const at = new Date().toISOString()
      const result = await store.mutateTasks((current) =>
        applyTaskUpdate(
          current,
          task.id,
          { refs: commit.length > 0 ? [{ kind: 'commit', target: commit, note: text }] : [], note: text },
          caller.id,
          at,
        ),
      )
      await store.appendLog(task.assignee, 'commit', `${task.id} 提交 ${commit.slice(0, 12)}`, { ref: task.id })
      return { ok: true, task: result.task, commit }
    },
  })

  tool({
    name: 'team_conventions',
    description:
      '读或写项目级约定：全公司一致，会进入每个职位的上岗提示。不带 body 是读；带 body 是写，只有 leader 能写。',
    parameters: { body: { type: 'string', description: '新约定全文；省略则只读。' } },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, role: caller } = found

      if (typeof args.body === 'string') {
        if (caller.id !== 'leader') return refuse('forbidden', '只有 leader 能起草项目约定')
        const result = await draftRules(store, caller, 'project', args.body)
        return { ok: true, pending: result.item, note: '已提交草稿，等待用户在面板确认后才生效' }
      }
      return {
        ok: true,
        conventions: await store.readConventions(),
        pending: (await store.readRulesPending()).items,
      }
    },
  })

  tool({
    name: 'team_rules',
    description:
      '读当前生效的规范（项目约定 + 从根到自己的部门规则）；带 body 时提交一份草稿，等用户在面板确认后才生效。',
    parameters: {
      body: { type: 'string', description: '草稿全文；省略则只读。' },
      target: { type: 'string', description: '写入目标：project（项目约定）或部门职位 id；省略 = project。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启，或当前会话没有职位')
      const { store, roster, role: caller } = found

      if (typeof args.body === 'string') {
        const target = typeof args.target === 'string' && args.target.length > 0 ? args.target : 'project'
        if (target === 'project') {
          if (caller.id !== 'leader') return refuse('forbidden', '项目约定只能由 leader 起草')
        } else {
          if (!roster.roles.some((role) => role.id === target)) return refuse('unknown-role', `未知职位 ${target}`)
          if (!(caller.id === 'leader' || caller.id === target || isSuperior(roster, caller.id, target))) {
            return refuse('forbidden', '只能起草自己部门（或下属）的规则')
          }
        }
        const result = await draftRules(store, caller, target, args.body)
        await store.appendLog(caller.id, 'rules', `规范草稿 ${result.item.id}（${target}）待用户确认`, {
          ref: result.item.id,
        })
        return { ok: true, pending: result.item, note: '草稿已提交，等待用户确认后才生效' }
      }

      const blocks = await collectRules(roster, caller.id, await store.readConventions(), (id) => store.readRoleRules(id))
      return { ok: true, blocks, pending: (await store.readRulesPending()).items }
    },
  })

  tool({
    name: 'team_report',
    description: '生成一份阶段报告：落盘到 .engineering-team/reports/ 并把正文返回给用户。只有 leader 应该调用。',
    parameters: {
      body: { type: 'string', required: true, description: '报告正文。' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const found = agent ? await resolveCompany(agent) : undefined
      if (!found || !found.role) return refuse('not-activated', '编制系统未开启')
      if (found.role.id !== 'leader') return refuse('leader-only', '只有 leader 出阶段报告')
      const report = await found.store.appendReport(args.body)
      await found.store.appendLog('leader', 'report', args.body.slice(0, 400), { ref: report.id })
      return { ok: true, ...report }
    },
  })
}

export const inject = ['tools', 'agents', 'subagents', 'systemPrompt', 'webServer']
export const name = 'dsh-engineering-team'
