// @ts-check
/**
 * 编制系统的可设置项。
 *
 * 这些数会直接影响行为（并发、配额、轮换阈值），所以集中在一处：
 * 默认值在这里，实际值存 `$DSH_HOME/dsh-engineering-team/settings.json`，
 * 设置页读写它。
 */

export const DEFAULT_SETTINGS = {
  /** 同时在跑的编制会话上限 */
  maxRunning: 3,
  /** 审计默认返回条数 */
  auditLimit: 60,
  /** 直交配额；null 表示不限 */
  submitQuota: {
    leader: null,
    'test-lead': 8,
    'test-executor': 6,
    'dept-lead': 4,
    executor: 2,
  },
  /** 轮换阈值（按会话回合数）与是否自动 */
  rotation: {
    executorTurns: 20,
    deptTurns: 60,
    leaderTurns: 200,
    auto: false,
  },
  /** 定时巡检：leader 空闲且有未完成任务时，每 N 分钟推一条提醒。 */
  heartbeat: {
    enabled: true,
    minutes: 10,
  },
  /**
   * 版本协作：插件只提供通用形状，不包含任何项目的知识。
   * 验证跑什么命令、怎么判断，是项目自己的事（可留空，由测试部门给结论）。
   */
  git: {
    baseBranch: 'main',
    worktreeDir: '.worktrees',
    branchPrefix: 'feat/',
    /** plugin = 插件执行合并；session = 由会话自己跑（不推荐） */
    mergeExecutor: 'plugin',
    requireUserApproval: true,
    /** 进入待验收前是否必须有分支：默认关（文档类任务不该被强制开分支） */
    requireBranchForReview: false,
    verifyCommand: '',
  },
}

const clone = (value) => JSON.parse(JSON.stringify(value))

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {{min?: number, max?: number}} [range]
 */
function int(value, fallback, range = {}) {
  const min = range.min ?? 0
  const max = range.max ?? 100000
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  if (floored < min || floored > max) return fallback
  return floored
}

/**
 * 把任意输入规整成完整设置；越界或类型不对的字段回落到默认值。
 * @param {any} input
 */
export function normalizeSettings(input) {
  const base = clone(DEFAULT_SETTINGS)
  if (input === null || typeof input !== 'object') return base

  base.maxRunning = int(input.maxRunning, base.maxRunning, { min: 1, max: 64 })
  base.auditLimit = int(input.auditLimit, base.auditLimit, { min: 1, max: 500 })

  const quotas = input.submitQuota ?? {}
  base.submitQuota.leader =
    quotas.leader === null || quotas.leader === undefined
      ? null
      : int(quotas.leader, DEFAULT_SETTINGS.submitQuota.leader ?? 1, { min: 1, max: 1000 })
  for (const key of ['test-lead', 'test-executor', 'dept-lead', 'executor']) {
    base.submitQuota[key] = int(quotas[key], base.submitQuota[key], { min: 0, max: 1000 })
  }

  const rotation = input.rotation ?? {}
  base.rotation.executorTurns = int(rotation.executorTurns, base.rotation.executorTurns, { min: 1, max: 10000 })
  base.rotation.deptTurns = int(rotation.deptTurns, base.rotation.deptTurns, { min: 1, max: 10000 })
  base.rotation.leaderTurns = int(rotation.leaderTurns, base.rotation.leaderTurns, { min: 1, max: 10000 })
  base.rotation.auto = rotation.auto === true

  const git = input.git ?? {}
  const text = (value, fallback) =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= 300 ? value.trim() : fallback
  base.git.baseBranch = text(git.baseBranch, base.git.baseBranch)
  base.git.worktreeDir = text(git.worktreeDir, base.git.worktreeDir)
  base.git.branchPrefix = text(git.branchPrefix, base.git.branchPrefix)
  base.git.mergeExecutor = git.mergeExecutor === 'session' ? 'session' : 'plugin'
  base.git.requireUserApproval = git.requireUserApproval !== false
  base.git.requireBranchForReview = git.requireBranchForReview === true
  base.git.verifyCommand = typeof git.verifyCommand === 'string' ? git.verifyCommand.slice(0, 2000) : ''

  return base
}

/**
 * 某职位类型的直交配额；`Infinity` 表示不限。
 * @param {{kind?: string} | undefined} role
 * @param {{submitQuota?: Record<string, number | null>}} [settings]
 */
export function quotaFor(role, settings) {
  const table = settings?.submitQuota ?? DEFAULT_SETTINGS.submitQuota
  const quota = role ? table[role.kind] : undefined
  if (quota === null || quota === Infinity) return Number.POSITIVE_INFINITY
  if (quota === undefined) return 2
  return quota
}
