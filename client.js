// @ts-check
/**
 * 编制系统的浏览器半区。
 *
 * 两件事：
 *  1. 输入框工具行上的开关——是否让当前会话进入编制，由用户按，不由模型判断；
 *  2. 开关旁边的「组织」——展开当前编制表（谁在第几层、到岗没有）。
 *
 * 状态全部来自宿主路由，模型没有任何能改变它的工具。
 */

window.__ModuleLoader__.load({
  id: 'dsh-engineering-team',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const api = '/dsh-engineering-team/api'

    const pill = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 5,
      height: 26,
      padding: '0 9px',
      borderRadius: 13,
      border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      font: 'inherit',
      fontSize: 12,
      lineHeight: '18px',
      whiteSpace: 'nowrap',
    }

    const dotStyle = (on) => ({
      width: 8,
      height: 8,
      borderRadius: 4,
      background: on ? '#2fb37a' : '#9aa4b2',
    })

    const miniBtn = {
      height: 22,
      padding: '0 8px',
      borderRadius: 11,
      border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      font: 'inherit',
      fontSize: 11,
      lineHeight: '18px',
    }

    const preStyle = {
      margin: '2px 0 0',
      maxHeight: 120,
      overflow: 'auto',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      fontSize: 11,
      lineHeight: '16px',
      opacity: 0.9,
      background: 'rgba(127,127,127,0.10)',
      borderRadius: 6,
      padding: '4px 6px',
    }

    const textareaStyle = {
      width: '100%',
      minHeight: 96,
      boxSizing: 'border-box',
      marginTop: 2,
      padding: '4px 6px',
      borderRadius: 6,
      border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
      background: 'rgba(127,127,127,0.10)',
      color: 'inherit',
      font: 'inherit',
      fontSize: 11,
      lineHeight: '16px',
      resize: 'vertical',
    }

    const panelStyle = {
      position: 'fixed',
      right: 24,
      bottom: 112,
      width: 320,
      maxHeight: 380,
      overflowY: 'auto',
      padding: '10px 12px',
      borderRadius: 12,
      border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
      background: 'rgba(127,127,127,0.14)',
      backdropFilter: 'blur(14px)',
      WebkitBackdropFilter: 'blur(14px)',
      boxShadow: '0 12px 32px rgba(0,0,0,0.22)',
      color: 'inherit',
      fontSize: 12,
      lineHeight: '20px',
      zIndex: 40,
      textAlign: 'left',
    }

    function CompanyControl(props) {
      const sessionId = props.sessionId
      const [active, setActive] = React.useState(false)
      const [roles, setRoles] = React.useState([])
      const [approvals, setApprovals] = React.useState([])
      const [pendingRules, setPendingRules] = React.useState(0)
      const [detail, setDetail] = React.useState(null)
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const [audit, setAudit] = React.useState(null)
      const [claimable, setClaimable] = React.useState(null)
      const [rules, setRules] = React.useState(null)
      const [reports, setReports] = React.useState(null)
      const [tasks, setTasks] = React.useState(null)
      const [merges, setMerges] = React.useState([])
      const [showDone, setShowDone] = React.useState(false)
      const [redo, setRedo] = React.useState(null)
      const [forceHint, setForceHint] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [open, setOpen] = React.useState(false)
      const [note, setNote] = React.useState('')

      const load = React.useCallback(async () => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        try {
          const res = await fetch(`${api}/state?sessionId=${encodeURIComponent(sessionId)}`, {
            headers: { accept: 'application/json' },
          })
          const data = await res.json()
          setActive(data.active === true)
          setRoles(Array.isArray(data.roles) ? data.roles : [])
          setApprovals(Array.isArray(data.approvals) ? data.approvals : [])
          setPendingRules(data.active === true ? Number(data.pendingRules ?? 0) : 0)
          setClaimable(data.claimable ?? null)
          if (data.active === true) {
            try {
              const mres = await fetch(`${api}/merges?sessionId=${encodeURIComponent(sessionId)}`, {
                headers: { accept: 'application/json' },
              })
              const mdata = await mres.json()
              setMerges(mdata.ok === false ? [] : mdata.merges ?? [])
            } catch {
              setMerges([])
            }
          } else {
            setMerges([])
          }
        } catch {
          // 宿主未就绪时保持关闭态，不打断输入。
        }
      }, [sessionId])

      React.useEffect(() => {
        load()
      }, [load])

      // 优先用宿主推送：编制目录每写入一次就推一条 changed，收到即重拉。
      React.useEffect(() => {
        if (!active || typeof sessionId !== 'string' || sessionId.length === 0) return undefined
        let source
        try {
          source = new EventSource(`${api}/events?sessionId=${encodeURIComponent(sessionId)}`)
          source.addEventListener('changed', () => {
            load()
          })
        } catch {
          // 不支持 SSE 时只剩下面的兜底轮询。
        }
        return () => {
          if (source) source.close()
        }
      }, [active, sessionId, load])

      // 兜底：SSE 断开或事件丢失时仍会收敛，频率放得很低。
      React.useEffect(() => {
        if (!active) return undefined
        const period = open ? 30000 : 60000
        const timer = setInterval(() => {
          load()
        }, period)
        return () => clearInterval(timer)
      }, [active, open, load])

      const toggle = async () => {
        if (busy || typeof sessionId !== 'string' || sessionId.length === 0) return
        setBusy(true)
        setNote('')
        try {
          const res = await fetch(`${api}/toggle`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, enabled: !active }),
          })
          const data = await res.json()
          if (data.ok === false) setNote(data.message ?? '操作失败')
          await load()
        } catch (error) {
          setNote(String(error))
        } finally {
          setBusy(false)
        }
      }

      const decide = async (approvalId, decision) => {
        setBusy(true)
        setNote('')
        try {
          const res = await fetch(`${api}/approve`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, approvalId, decision }),
          })
          const data = await res.json()
          if (data.ok === false) setNote(data.message ?? '操作失败')
          await load()
        } catch (error) {
          setNote(String(error))
        } finally {
          setBusy(false)
        }
      }

      const claimLeader = async (force) => {
        setBusy(true)
        setNote('')
        try {
          const res = await fetch(`${api}/claim-leader`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, force: force === true }),
          })
          const data = await res.json()
          if (data.ok === false) {
            if (String(data.message ?? '').includes('强制')) setForceHint(true)
            setNote(data.message ?? '接任失败')
            return
          }
          setForceHint(false)
          setNote(`已接任 leader（原 ${data.previous ?? '空'}）`)
          await load()
        } catch (error) {
          setNote(String(error))
        } finally {
          setBusy(false)
        }
      }

      const openDetail = async (roleId) => {
        setEditing(false)
        setDetail({ id: roleId, loading: true })
        try {
          const res = await fetch(
            `${api}/role?sessionId=${encodeURIComponent(sessionId)}&roleId=${encodeURIComponent(roleId)}`,
            { headers: { accept: 'application/json' } },
          )
          const data = await res.json()
          setDetail(data.ok === false ? { id: roleId, error: data.message ?? '读取失败' } : { ...data, loading: false })
        } catch (error) {
          setDetail({ id: roleId, error: String(error) })
        }
      }

      const saveManual = async () => {
        const roleId = detail?.role?.id ?? detail?.id
        if (!roleId) return
        setDetail((current) => ({ ...current, loading: true, error: undefined }))
        try {
          const res = await fetch(`${api}/manual`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, roleId, body: draft }),
          })
          const data = await res.json()
          if (data.ok === false) {
            setDetail((current) => ({ ...current, loading: false, error: data.message ?? '保存失败' }))
            return
          }
          setEditing(false)
          await openDetail(roleId)
        } catch (error) {
          setDetail((current) => ({ ...current, loading: false, error: String(error) }))
        }
      }

      const openAudit = async () => {
        setDetail(null)
        setAudit({ loading: true })
        try {
          const res = await fetch(`${api}/audit?sessionId=${encodeURIComponent(sessionId)}&limit=60`, {
            headers: { accept: 'application/json' },
          })
          const data = await res.json()
          setAudit(data.ok === false ? { error: data.message ?? '读取失败' } : { entries: data.entries ?? [] })
        } catch (error) {
          setAudit({ error: String(error) })
        }
      }

      const openTasks = async () => {
        setDetail(null)
        setAudit(null)
        setTasks({ loading: true })
        try {
          const res = await fetch(`${api}/tasks?sessionId=${encodeURIComponent(sessionId)}`, {
            headers: { accept: 'application/json' },
          })
          const data = await res.json()
          setTasks(data.ok === false ? { error: data.message ?? '读取失败' } : { items: data.tasks ?? [] })
          try {
            const mres = await fetch(`${api}/merges?sessionId=${encodeURIComponent(sessionId)}`, {
              headers: { accept: 'application/json' },
            })
            const mdata = await mres.json()
            setMerges(mdata.ok === false ? [] : mdata.merges ?? [])
          } catch {
            setMerges([])
          }
        } catch (error) {
          setTasks({ error: String(error) })
        }
      }

      const openReports = async () => {
        setDetail(null)
        setAudit(null)
        setTasks(null)
        setReports({ loading: true })
        try {
          const res = await fetch(`${api}/reports?sessionId=${encodeURIComponent(sessionId)}`, {
            headers: { accept: 'application/json' },
          })
          const data = await res.json()
          setReports(data.ok === false ? { error: data.message ?? '读取失败' } : { items: data.reports ?? [] })
        } catch (error) {
          setReports({ error: String(error) })
        }
      }

      const openReport = async (id) => {
        setReports((current) => ({ ...current, loading: true, error: undefined }))
        try {
          const res = await fetch(
            `${api}/reports?sessionId=${encodeURIComponent(sessionId)}&id=${encodeURIComponent(id)}`,
            { headers: { accept: 'application/json' } },
          )
          const data = await res.json()
          if (data.ok === false) {
            setReports((current) => ({ ...current, loading: false, error: data.message ?? '读取失败' }))
            return
          }
          setReports((current) => ({ items: current?.items ?? [], current: { id, text: data.text ?? '' } }))
        } catch (error) {
          setReports((current) => ({ ...current, loading: false, error: String(error) }))
        }
      }

      const openRules = async (target) => {
        setDetail(null)
        setAudit(null)
        setTasks(null)
        setReports(null)
        setRules((current) => ({ ...(current ?? {}), loading: true }))
        try {
          const res = await fetch(`${api}/rules?sessionId=${encodeURIComponent(sessionId)}`, {
            headers: { accept: 'application/json' },
          })
          const data = await res.json()
          if (data.ok === false) {
            setRules({ error: data.message ?? '读取失败' })
            return
          }
          const pick = target ?? rules?.edit?.target ?? 'project'
          const text = pick === 'project' ? data.conventions ?? '' : data.rules?.[pick] ?? ''
          setRules({ ...data, edit: { target: pick, text } })
        } catch (error) {
          setRules({ error: String(error) })
        }
      }

      const saveRules = async () => {
        const edit = rules?.edit
        if (!edit) return
        setBusy(true)
        try {
          const res = await fetch(`${api}/rules?sessionId=${encodeURIComponent(sessionId)}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, target: edit.target, text: edit.text }),
          })
          const data = await res.json()
          if (data.ok === false) {
            setRules((current) => ({ ...current, note: data.message ?? '保存失败' }))
            return
          }
          await openRules(edit.target)
          await load()
          setRules((current) => ({ ...current, note: '已保存（立即生效，下一个上岗的职位就会看到）' }))
        } catch (error) {
          setRules((current) => ({ ...current, note: String(error) }))
        } finally {
          setBusy(false)
        }
      }

      const rulesVerdict = async (id, decision) => {
        try {
          const res = await fetch(`${api}/rules-verdict`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, id, decision }),
          })
          const data = await res.json()
          if (data.ok === false) {
            setRules((current) => ({ ...current, error: data.message ?? '操作失败' }))
            return
          }
          await openRules()
          await load()
        } catch (error) {
          setRules((current) => ({ ...current, error: String(error) }))
        }
      }

      const verdict = async (id, decision, note) => {
        try {
          const res = await fetch(`${api}/task-verdict`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, id, decision, note: note ?? '' }),
          })
          const data = await res.json()
          if (data.ok === false) {
            setTasks((current) => ({ ...current, error: data.message ?? '操作失败' }))
            return
          }
          await openTasks()
        } catch (error) {
          setTasks((current) => ({ ...current, error: String(error) }))
        }
      }

      const mergeVerdict = async (id, decision) => {
        try {
          const res = await fetch(`${api}/merge-verdict`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, id, decision }),
          })
          const data = await res.json()
          if (data.ok === false) {
            setTasks((current) => ({ ...current, error: data.message ?? '操作失败' }))
            return
          }
          await openTasks()
        } catch (error) {
          setTasks((current) => ({ ...current, error: String(error) }))
        }
      }

      const formatTokens = (value) => {
        const n = Number(value) || 0
        if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
        if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
        return String(n)
      }

      const detailView = detail
        ? h(
            'div',
            { style: { marginBottom: 8, paddingBottom: 8, borderBottom: '1px solid rgba(127,127,127,0.25)' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
              h('button', { type: 'button', onClick: () => setDetail(null), style: miniBtn }, '← 返回'),
              h('span', { style: { opacity: 0.85 } }, detail.role?.name ?? detail.id ?? ''),
            ),
            detail.loading
              ? h('div', { style: { opacity: 0.6 } }, '读取中…')
              : detail.error
                ? h('div', { style: { color: '#d9534f' } }, detail.error)
                : h(
                    'div',
                    null,
                    h('div', null, `L${detail.role.layer} · ${detail.role.kind}`),
                    h('div', null, `上级 ${detail.role.parent ?? '—'}`),
                    h('div', null, `会话 ${detail.role.session ?? '未到岗'}`),
                    h('div', null, `模型 ${detail.role.model ?? '默认'} · 权限 ${detail.role.permission ?? '默认'}`),
                    h(
                      'div',
                      null,
                      `直交配额 ${detail.submitQuota === null ? '不限' : `${detail.submitUsed}/${detail.submitQuota}`}`,
                    ),
                    h('div', null, `回合 ${detail.turns ?? 0}/${detail.turnLimit ?? '—'}${detail.rotationDue ? ' · 已到阈值' : ''}`),
                    h(
                      'div',
                      null,
                      `用量 ${formatTokens(detail.usage?.role?.total ?? 0)}（本会话 ${formatTokens(detail.usage?.session?.total ?? 0)}）`,
                    ),
                    h('div', null, `可发 ${(detail.edges?.out ?? []).join(', ') || '—'}`),
                    h('div', null, `可收 ${(detail.edges?.in ?? []).join(', ') || '—'}`),
                    h('div', { style: { marginTop: 6, opacity: 0.6 } }, '任务'),
                    (detail.tasks ?? []).length === 0
                      ? h('div', { style: { fontSize: 11, opacity: 0.55 } }, '（无）')
                      : (detail.tasks ?? []).map((task) =>
                          h(
                            'div',
                            { key: task.id, style: { fontSize: 11, padding: '2px 0' } },
                            `${task.id} · ${task.status} · ${task.title}`,
                          ),
                        ),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 } },
                      h('span', { style: { opacity: 0.6 } }, '手册'),
                      editing
                        ? null
                        : h(
                            'button',
                            {
                              type: 'button',
                              onClick: () => {
                                setDraft(detail.manual ?? '')
                                setEditing(true)
                              },
                              style: miniBtn,
                            },
                            '编辑',
                          ),
                    ),
                    editing
                      ? h(
                          'div',
                          null,
                          h('textarea', {
                            value: draft,
                            onChange: (event) => setDraft(event.target.value),
                            style: textareaStyle,
                          }),
                          h(
                            'div',
                            { style: { display: 'flex', gap: 6, marginTop: 4 } },
                            h('button', { type: 'button', onClick: saveManual, style: miniBtn }, '保存'),
                            h('button', { type: 'button', onClick: () => setEditing(false), style: miniBtn }, '取消'),
                          ),
                        )
                      : h('pre', { style: preStyle }, detail.manual || '（空）'),
                    h('div', { style: { marginTop: 6, opacity: 0.6 } }, '最近记录'),
                    (detail.recent ?? []).length === 0
                      ? h('div', { style: { fontSize: 11, opacity: 0.55 } }, '（无）')
                      : (detail.recent ?? []).slice(0, 5).map((entry) =>
                          h(
                            'div',
                            { key: entry.seq, style: { fontSize: 11, padding: '2px 0' } },
                            `${formatStamp(entry.at)} · ${entry.kind} · ${String(entry.body ?? '').slice(0, 80)}`,
                          ),
                        ),
                    h('div', { style: { marginTop: 6, opacity: 0.6 } }, '日志尾部'),
                    h('pre', { style: preStyle }, detail.logTail || '（空）'),
                  ),
          )
        : null

      // 日志里是 UTC ISO；界面上要按本机时区显示，不能直接截字符串。
      const formatStamp = (iso) => {
        const date = new Date(iso)
        if (Number.isNaN(date.getTime())) return String(iso ?? '').slice(0, 19)
        const pad = (value) => String(value).padStart(2, '0')
        return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
      }

      const auditView = audit
        ? h(
            'div',
            { style: { marginBottom: 8, paddingBottom: 8, borderBottom: '1px solid rgba(127,127,127,0.25)' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
              h('button', { type: 'button', onClick: () => setAudit(null), style: miniBtn }, '← 关闭'),
              h('span', { style: { opacity: 0.85 } }, `审计 · 最近 ${(audit.entries ?? []).length} 条`),
            ),
            audit.loading
              ? h('div', { style: { opacity: 0.6 } }, '读取中…')
              : audit.error
                ? h('div', { style: { color: '#d9534f' } }, audit.error)
                : (audit.entries ?? []).map((entry) =>
                    h(
                      'div',
                      {
                        key: `${entry.role}-${entry.seq}`,
                        style: { padding: '3px 0', borderTop: '1px solid rgba(127,127,127,0.15)' },
                      },
                      h(
                        'div',
                        { style: { fontSize: 11, opacity: 0.7 } },
                        `${formatStamp(entry.at)} · ${entry.roleName} · ${entry.kind}`,
                      ),
                      entry.body.length > 0
                        ? h(
                            'div',
                            {
                              style: {
                                fontSize: 11,
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                maxHeight: 48,
                                overflow: 'auto',
                              },
                            },
                            entry.body.slice(0, 300),
                          )
                        : null,
                    ),
                  ),
          )
        : null

      const TASK_LABELS = { blocked: '阻塞', review: '待验收', doing: '进行中', todo: '待办', done: '完成' }

      const rulesView = rules
        ? h(
            'div',
            { style: { marginBottom: 8, paddingBottom: 8, borderBottom: '1px solid rgba(127,127,127,0.25)' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
              h('button', { type: 'button', onClick: () => setRules(null), style: miniBtn }, '← 返回'),
              h('span', { style: { opacity: 0.85 } }, '规范'),
            ),
            rules.loading
              ? h('div', { style: { opacity: 0.6 } }, '读取中…')
              : rules.error
                ? h('div', { style: { color: '#d9534f' } }, rules.error)
                : h(
                    'div',
                    null,
                    h('div', { style: { fontSize: 11, opacity: 0.6, marginBottom: 3 } }, '编辑目标'),
                    h(
                      'div',
                      { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 4 } },
                      h(
                        'button',
                        {
                          type: 'button',
                          style: miniBtn,
                          onClick: () =>
                            setRules((current) => ({
                              ...current,
                              edit: { target: 'project', text: current.conventions ?? '' },
                            })),
                        },
                        '项目约定',
                      ),
                      (rules.roles ?? [])
                        .filter((role) => role.layer >= 2)
                        .map((role) =>
                          h(
                            'button',
                            {
                              type: 'button',
                              key: role.id,
                              style: miniBtn,
                              onClick: () =>
                                setRules((current) => ({
                                  ...current,
                                  edit: { target: role.id, text: current.rules?.[role.id] ?? '' },
                                })),
                            },
                            role.name,
                          ),
                        ),
                    ),
                    h(
                      'div',
                      { style: { fontSize: 11, opacity: 0.6, marginBottom: 2 } },
                      `当前：${rules.edit?.target === 'project' ? '项目约定（全公司）' : `${rules.edit?.target} 及其下属`}`,
                    ),
                    h('textarea', {
                      value: rules.edit?.text ?? '',
                      rows: 5,
                      onChange: (event) =>
                        setRules((current) => ({ ...current, edit: { ...current.edit, text: event.target.value } })),
                      style: {
                        width: '100%',
                        boxSizing: 'border-box',
                        fontSize: 11,
                        fontFamily: 'inherit',
                        background: 'rgba(127,127,127,0.08)',
                        color: 'inherit',
                        border: '1px solid rgba(127,127,127,0.3)',
                        borderRadius: 4,
                        padding: 6,
                      },
                    }),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 } },
                      h(
                        'button',
                        { type: 'button', style: miniBtn, onClick: saveRules, disabled: busy },
                        '保存（立即生效）',
                      ),
                      rules.note ? h('span', { style: { fontSize: 11, opacity: 0.7 } }, rules.note) : null,
                    ),
                    (rules.pending ?? []).length > 0
                      ? h(
                          'div',
                          {
                            style: {
                              marginTop: 8,
                              borderTop: '1px solid rgba(127,127,127,0.25)',
                              paddingTop: 6,
                            },
                          },
                          h('div', { style: { fontSize: 11, opacity: 0.7 } }, `待你确认（${rules.pending.length}）`),
                          (rules.pending ?? []).map((item) =>
                            h(
                              'div',
                              { key: item.id, style: { fontSize: 11, padding: '4px 0' } },
                              h(
                                'div',
                                { style: { opacity: 0.75 } },
                                `${item.id} · ${item.target === 'project' ? '项目约定' : item.target} · by ${item.requestedBy}`,
                              ),
                              h('pre', { style: { ...preStyle, maxHeight: 120 } }, item.body ?? ''),
                              h(
                                'div',
                                { style: { display: 'flex', gap: 6 } },
                                h(
                                  'button',
                                  { type: 'button', style: miniBtn, onClick: () => rulesVerdict(item.id, 'approve') },
                                  '确认',
                                ),
                                h(
                                  'button',
                                  { type: 'button', style: miniBtn, onClick: () => rulesVerdict(item.id, 'reject') },
                                  '丢弃',
                                ),
                              ),
                            ),
                          ),
                        )
                      : h(
                          'div',
                          { style: { fontSize: 11, opacity: 0.55, marginTop: 6 } },
                          '没有待确认草稿；leader 用 team_rules 提交后会出现在这里。',
                        ),
                  ),
          )
        : null

      const reportsView = reports
        ? h(
            'div',
            { style: { marginBottom: 8, paddingBottom: 8, borderBottom: '1px solid rgba(127,127,127,0.25)' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => (reports.current ? setReports({ items: reports.items ?? [] }) : setReports(null)),
                  style: miniBtn,
                },
                '← 返回',
              ),
              h('span', { style: { opacity: 0.85 } }, reports.current ? reports.current.id : `报告 ${(reports.items ?? []).length}`),
            ),
            reports.loading
              ? h('div', { style: { opacity: 0.6 } }, '读取中…')
              : reports.error
                ? h('div', { style: { color: '#d9534f' } }, reports.error)
                : reports.current
                  ? h('pre', { style: { ...preStyle, maxHeight: 260 } }, reports.current.text || '（空）')
                  : (reports.items ?? []).length === 0
                    ? h('div', { style: { opacity: 0.6 } }, '还没有报告：让 leader 调 team_report')
                    : (reports.items ?? []).map((item) =>
                        h(
                          'div',
                          {
                            key: item.id,
                            onClick: () => openReport(item.id),
                            style: {
                              fontSize: 11,
                              padding: '3px 0',
                              cursor: 'pointer',
                              borderTop: '1px solid rgba(127,127,127,0.15)',
                            },
                          },
                          `${formatStamp(item.at)} · ${item.id} · ${Math.max(1, Math.round(item.bytes / 1024))}K`,
                        ),
                      ),
          )
        : null

      const tasksView = tasks
        ? h(
            'div',
            { style: { marginBottom: 8, paddingBottom: 8, borderBottom: '1px solid rgba(127,127,127,0.25)' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
              h('button', { type: 'button', onClick: () => setTasks(null), style: miniBtn }, '← 关闭'),
              h('span', { style: { opacity: 0.85 } }, `任务 ${(tasks.items ?? []).length}`),
            ),
            merges.length > 0
              ? h(
                  'div',
                  { style: { marginBottom: 6 } },
                  h('div', { style: { fontSize: 11, opacity: 0.7 } }, `待合并 ${merges.length}`),
                  merges.map((merge) =>
                    h(
                      'div',
                      {
                        key: merge.id,
                        style: { padding: '3px 0', borderTop: '1px solid rgba(127,127,127,0.15)' },
                      },
                      h(
                        'div',
                        { style: { fontSize: 11 } },
                        `${merge.id} · ${merge.from} → ${merge.into}` +
                          (merge.status === 'blocked' ? `（${merge.step ?? 'merge'} 失败）` : ''),
                      ),
                      h(
                        'div',
                        { style: { fontSize: 11, opacity: 0.6 } },
                        merge.verify?.verdict === 'pass'
                          ? `测试通过${merge.verify.by ? ` · ${merge.verify.by}` : ''}`
                          : merge.verify?.verdict === 'fail'
                            ? '测试未通过'
                            : '未测（等测试部门给结论）',
                      ),
                      merge.status === 'blocked' && merge.worktree
                        ? h(
                            'div',
                            { style: { fontSize: 11, opacity: 0.6, wordBreak: 'break-all' } },
                            `冲突留在 ${merge.worktree}，解决后点 team_merge_resolve`,
                          )
                        : null,
                      h(
                        'div',
                        { style: { display: 'flex', gap: 6, marginTop: 2 } },
                        h(
                          'button',
                          {
                            type: 'button',
                            onClick: () => mergeVerdict(merge.id, 'merge'),
                            disabled: merge.verify?.verdict !== 'pass',
                            style: { ...miniBtn, opacity: merge.verify?.verdict === 'pass' ? 1 : 0.5 },
                          },
                          '合入',
                        ),
                        h(
                          'button',
                          { type: 'button', onClick: () => mergeVerdict(merge.id, 'reject'), style: miniBtn },
                          '驳回',
                        ),
                      ),
                    ),
                  ),
                )
              : null,
            tasks.loading
              ? h('div', { style: { opacity: 0.6 } }, '读取中…')
              : tasks.error
                ? h('div', { style: { color: '#d9534f' } }, tasks.error)
                : (tasks.items ?? []).length === 0
                  ? h('div', { style: { opacity: 0.6 } }, '还没有任务')
                  : ['blocked', 'review', 'doing', 'todo', 'done'].map((status) => {
                      const group = (tasks.items ?? []).filter((task) => task.status === status)
                      if (group.length === 0) return null
                      // 完成组默认收起：否则跑一周之后面板全是被完成的任务占满。
                      if (status === 'done' && !showDone) {
                        return h(
                          'button',
                          {
                            key: status,
                            type: 'button',
                            onClick: () => setShowDone(true),
                            style: { ...miniBtn, marginTop: 6 },
                          },
                          `完成 ${group.length}（展开）`,
                        )
                      }
                      return h(
                        'div',
                        { key: status },
                        h(
                          'div',
                          { style: { fontSize: 11, opacity: 0.6, marginTop: 6 } },
                          `${TASK_LABELS[status]} ${group.length}`,
                        ),
                        group.map((task) =>
                          h(
                            'div',
                            { key: task.id, style: { fontSize: 11, padding: '2px 0' } },
                            `${task.id} · ${task.assigneeName} · ${task.title}` +
                              (task.branch ? ` · ${task.branch}` : '') +
                              (task.deps.length > 0
                                ? ` · 等 ${task.deps.map((dep) => `${dep.id}(${dep.status})`).join(', ')}`
                                : '') +
                              ((task.refs ?? []).length > 0 ? ` · 📎${task.refs.length}` : ''),
                            (task.refs ?? []).length > 0
                              ? h(
                                  'div',
                                  { style: { opacity: 0.6, paddingLeft: 12 } },
                                  task.refs.map((ref) => `${ref.kind}:${ref.target}`).join(' · ').slice(0, 240),
                                )
                              : null,
                            task.lastNote?.note
                              ? h('div', { style: { opacity: 0.55, paddingLeft: 12 } }, `↳ ${task.lastNote.note}`)
                              : null,
                            task.status === 'review'
                              ? h(
                                  'div',
                                  { style: { display: 'flex', gap: 6, marginTop: 2 } },
                                  h(
                                    'button',
                                    { type: 'button', onClick: () => verdict(task.id, 'done'), style: miniBtn },
                                    '验收',
                                  ),
                                  h(
                                    'button',
                                    { type: 'button', onClick: () => setRedo({ id: task.id, note: '' }), style: miniBtn },
                                    '退回',
                                  ),
                                )
                              : null,
                            redo?.id === task.id
                              ? h(
                                  'div',
                                  { style: { marginTop: 2 } },
                                  h('textarea', {
                                    value: redo.note,
                                    onChange: (event) => setRedo({ id: task.id, note: event.target.value }),
                                    placeholder: '退回原因（会写进任务历史）',
                                    style: { ...textareaStyle, minHeight: 44 },
                                  }),
                                  h(
                                    'div',
                                    { style: { display: 'flex', gap: 6, marginTop: 2 } },
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        onClick: () => {
                                          const note = redo.note
                                          setRedo(null)
                                          verdict(task.id, 'redo', note)
                                        },
                                        style: miniBtn,
                                      },
                                      '确认退回',
                                    ),
                                    h('button', { type: 'button', onClick: () => setRedo(null), style: miniBtn }, '取消'),
                                  ),
                                )
                              : null,
                          ),
                        ),
                      )
                    }),
          )
        : null

      // 按上下级把平铺列表排成树：深度只影响缩进，行本身仍可点开详情。
      const ordered = (() => {
        const byParent = new Map()
        for (const role of roles) {
          const key = role.parent ?? ''
          const bucket = byParent.get(key) ?? []
          bucket.push(role)
          byParent.set(key, bucket)
        }
        const out = []
        const seen = new Set()
        const walk = (parentKey, depth) => {
          for (const role of byParent.get(parentKey) ?? []) {
            if (seen.has(role.id)) continue
            seen.add(role.id)
            out.push({ role, depth })
            walk(role.id, depth + 1)
          }
        }
        walk('', 0)
        for (const role of roles) if (!seen.has(role.id)) out.push({ role, depth: 0 })
        return out
      })()

      const panel =
        open && active
          ? h(
              'div',
              { style: panelStyle },
              rules ? rulesView : reports ? reportsView : tasks ? tasksView : audit ? auditView : detail ? detailView : null,
              h(
                'div',
                { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, opacity: 0.85 } },
                h('span', null, '编制'),
                h(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                  h('span', { style: { opacity: 0.75 } }, `${roles.length} 个职位`),
                  h('button', { type: 'button', onClick: openAudit, style: miniBtn }, '审计'),
                  h('button', { type: 'button', onClick: openTasks, style: miniBtn }, '任务'),
                  h('button', { type: 'button', onClick: openReports, style: miniBtn }, '报告'),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => openRules(),
                      style:
                        pendingRules > 0
                          ? { ...miniBtn, borderColor: 'rgba(111,146,217,0.7)', background: 'rgba(111,146,217,0.16)' }
                          : miniBtn,
                    },
                    pendingRules > 0 ? `规范 ${pendingRules}` : '规范',
                  ),
                  merges.length > 0
                    ? h(
                        'button',
                        {
                          type: 'button',
                          onClick: openTasks,
                          style: {
                            ...miniBtn,
                            borderColor: 'rgba(217,154,43,0.65)',
                            background: 'rgba(217,154,43,0.14)',
                          },
                        },
                        `合并 ${merges.length}`,
                      )
                    : null,
                ),
              ),
              approvals.length > 0
                ? h(
                    'div',
                    { style: { marginBottom: 8 } },
                    h(
                      'div',
                      { style: { opacity: 0.8, marginBottom: 2, color: '#d99a2b' } },
                      `待批 ${approvals.length}`,
                    ),
                    approvals.map((item) =>
                      h(
                        'div',
                        {
                          key: item.id,
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            padding: '4px 0',
                            borderTop: '1px solid rgba(127,127,127,0.18)',
                          },
                        },
                        h(
                          'span',
                          { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' } },
                          `${item.action === 'fire' ? '撤销' : '新增'} ${item.name}（${item.kind === 'dept' ? '部门' : '执行者'}）`,
                        ),
                        h(
                          'button',
                          { type: 'button', onClick: () => decide(item.id, 'approve'), style: miniBtn },
                          '批准',
                        ),
                        h(
                          'button',
                          { type: 'button', onClick: () => decide(item.id, 'reject'), style: miniBtn },
                          '拒绝',
                        ),
                      ),
                    ),
                  )
                : null,
              roles.length === 0
                ? h('div', { style: { opacity: 0.6 } }, '还没有职位')
                : ordered.map(({ role, depth }) =>
                    h(
                      'div',
                      {
                        key: role.id,
                        onClick: () => openDetail(role.id),
                        title:
                          [role.model ? `模型 ${role.model}` : null, role.permission ? `权限 ${role.permission}` : null]
                            .filter(Boolean)
                            .join(' · ') || undefined,
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          padding: '5px 0',
                          paddingLeft: 6 + depth * 14,
                          cursor: 'pointer',
                          borderTop: '1px solid rgba(127,127,127,0.18)',
                        },
                      },
                      h('span', { style: { opacity: 0.55, width: 30 } }, `L${role.layer}`),
                      h(
                        'span',
                        { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' } },
                        role.name,
                      ),
                      (() => {
                        const counts = role.tasks ?? {}
                        const parts = [
                          counts.doing ? `做${counts.doing}` : null,
                          counts.blocked ? `卡${counts.blocked}` : null,
                          counts.review ? `验${counts.review}` : null,
                        ].filter(Boolean)
                        return parts.length > 0
                          ? h('span', { style: { fontSize: 11, opacity: 0.55 } }, parts.join(' · '))
                          : null
                      })(),
                      h(
                        'span',
                        { style: { opacity: 0.6, fontSize: 11 } },
                        role.session ? (role.rotationDue ? '在岗 · 该轮换' : '在岗') : '未到岗',
                      ),
                    ),
                  ),
              note.length > 0 ? h('div', { style: { marginTop: 8, opacity: 0.75 } }, note) : null,
            )
          : null

      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h(
          'button',
          {
            type: 'button',
            onClick: toggle,
            disabled: busy,
            'aria-pressed': active,
            title: '编制系统由你开关：开启后本会话成为 leader，关闭后只保留文档',
            style: {
              ...pill,
              background: active ? 'rgba(47,179,122,0.14)' : 'transparent',
              borderColor: active ? 'rgba(47,179,122,0.55)' : 'var(--dsh-border, rgba(127,127,127,0.35))',
              opacity: busy ? 0.6 : 1,
            },
          },
          h('span', { style: dotStyle(active) }),
          h('span', null, active ? '公司 · 开' : '公司 · 关'),
        ),
        active
          ? h(
              'button',
              {
                type: 'button',
                onClick: () => {
                  setOpen((value) => {
                    const next = !value
                    if (next) load()
                    return next
                  })
                },
                title: '查看当前编制与待批事项',
                style: {
                  ...pill,
                  padding: '0 7px',
                  opacity: 0.9,
                  ...(approvals.length > 0
                    ? {
                        borderColor: 'rgba(217,154,43,0.65)',
                        background: 'rgba(217,154,43,0.14)',
                      }
                    : {}),
                },
              },
              approvals.length > 0 ? `组织 · 待批${approvals.length}` : '组织',
            )
          : null,
        !active && claimable
          ? h(
              'button',
              {
                type: 'button',
                onClick: () => claimLeader(forceHint),
                disabled: busy,
                title: `接任 ${claimable.workspace} 的 leader`,
                style: { ...pill, opacity: busy ? 0.6 : 1 },
              },
              forceHint ? '强制接任 leader' : '接任 leader',
            )
          : null,
        panel,
      )
    }

    CompanyControl.displayName = 'CompanyControl'

    const fieldStyle = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: '4px 0',
      fontSize: 13,
    }

    const inputStyle = {
      width: 96,
      padding: '3px 6px',
      borderRadius: 6,
      border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      fontSize: 12,
      textAlign: 'right',
    }

    function CompanySettings() {
      const [draft, setDraft] = React.useState(null)
      const [error, setError] = React.useState('')
      const [note, setNote] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [companies, setCompanies] = React.useState([])
      const [sessions, setSessions] = React.useState([])
      const [company, setCompany] = React.useState('')
      const [candidate, setCandidate] = React.useState('')

      const load = React.useCallback(async () => {
        try {
          const res = await fetch('/dsh-engineering-team/api/settings', { headers: { accept: 'application/json' } })
          const data = await res.json()
          if (data.ok === false) {
            setError(data.message ?? '读取失败')
            return
          }
          setDraft(data.settings)
          setError('')
        } catch (err) {
          setError(String(err))
        }
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      const loadCompanies = React.useCallback(async () => {
        try {
          const res = await fetch('/dsh-engineering-team/api/companies', { headers: { accept: 'application/json' } })
          const data = await res.json()
          const list = data.ok === false ? [] : data.companies ?? []
          setCompanies(list)
          setCompany((current) => current || list[0]?.workspace || '')
        } catch {
          setCompanies([])
        }
      }, [])

      const loadSessions = React.useCallback(async (workspace) => {
        if (!workspace) {
          setSessions([])
          return
        }
        try {
          const res = await fetch(`/dsh-engineering-team/api/sessions?workspace=${encodeURIComponent(workspace)}`, {
            headers: { accept: 'application/json' },
          })
          const data = await res.json()
          setSessions(data.ok === false ? [] : data.sessions ?? [])
        } catch {
          setSessions([])
        }
      }, [])

      React.useEffect(() => {
        loadCompanies()
      }, [loadCompanies])

      React.useEffect(() => {
        loadSessions(company)
      }, [company, loadSessions])

      const rotateLeader = async (force) => {
        if (candidate.length === 0) {
          setNote('先选一个接手会话')
          return
        }
        setSaving(true)
        setNote('')
        try {
          const res = await fetch('/dsh-engineering-team/api/claim-leader', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: candidate, force: force === true }),
          })
          const data = await res.json()
          if (data.ok === false) {
            setNote(data.message ?? '更换失败')
            return
          }
          setNote(`已更换，新 leader ${data.leader}`)
          await loadCompanies()
        } catch (err) {
          setNote(String(err))
        } finally {
          setSaving(false)
        }
      }

      const setPath = (path, value) => {
        setDraft((current) => {
          const next = JSON.parse(JSON.stringify(current))
          const keys = path.split('.')
          let node = next
          for (let i = 0; i < keys.length - 1; i += 1) node = node[keys[i]]
          node[keys[keys.length - 1]] = value
          return next
        })
      }

      const save = async (payload) => {
        setSaving(true)
        setNote('')
        try {
          const res = await fetch('/dsh-engineering-team/api/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload ?? draft),
          })
          const data = await res.json()
          if (data.ok === false) {
            setNote(data.message ?? '保存失败')
            return
          }
          setDraft(data.settings)
          setNote('已保存')
        } catch (err) {
          setNote(String(err))
        } finally {
          setSaving(false)
        }
      }

      if (error.length > 0) return h('div', { style: { color: '#d9534f' } }, error)
      if (draft === null) return h('div', { style: { opacity: 0.6 } }, '读取中…')

      const numberField = (label, path, value, options = {}) =>
        h(
          'label',
          { style: fieldStyle },
          h('span', null, label),
          h('input', {
            type: 'number',
            value: value === null ? '' : value,
            onChange: (event) => {
              const raw = event.target.value
              if (options.allowEmpty === true && raw === '') {
                setPath(path, null)
                return
              }
              const parsed = Number(raw)
              if (Number.isFinite(parsed)) setPath(path, parsed)
            },
            style: inputStyle,
          }),
        )

      const textField = (label, path, options = {}) =>
        h(
          'label',
          { style: fieldStyle },
          h('span', null, label),
          h('input', {
            type: 'text',
            value: path.split('.').reduce((node, key) => (node ? node[key] : ''), draft) ?? '',
            onChange: (event) => setPath(path, event.target.value),
            style: { ...inputStyle, width: options.wide ? 220 : 180, textAlign: 'left' },
          }),
        )

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '4px 0' } },
        h(
          'div',
          { style: { opacity: 0.65, fontSize: 12, marginBottom: 4 } },
          '改完点保存；越界或类型不对的数值会回落成默认值。',
        ),
        numberField('同时运行的会话上限', 'maxRunning', draft.maxRunning),
        numberField('审计默认条数', 'auditLimit', draft.auditLimit),
        h('div', { style: { margin: '8px 0 2px', opacity: 0.65, fontSize: 12 } }, '直交配额（留空 = 不限）'),
        numberField('leader', 'submitQuota.leader', draft.submitQuota.leader, { allowEmpty: true }),
        numberField('测试部门 leader', 'submitQuota.test-lead', draft.submitQuota['test-lead']),
        numberField('测试执行者', 'submitQuota.test-executor', draft.submitQuota['test-executor']),
        numberField('部门 leader', 'submitQuota.dept-lead', draft.submitQuota['dept-lead']),
        numberField('执行者', 'submitQuota.executor', draft.submitQuota.executor),
        h('div', { style: { margin: '8px 0 2px', opacity: 0.65, fontSize: 12 } }, '轮换阈值（会话回合数）'),
        numberField('执行者', 'rotation.executorTurns', draft.rotation.executorTurns),
        numberField('部门 leader', 'rotation.deptTurns', draft.rotation.deptTurns),
        numberField('leader', 'rotation.leaderTurns', draft.rotation.leaderTurns),
        h(
          'label',
          { style: fieldStyle },
          h('span', null, '自动轮换'),
          h('input', {
            type: 'checkbox',
            checked: draft.rotation.auto === true,
            onChange: (event) => setPath('rotation.auto', event.target.checked),
          }),
        ),
        h('div', { style: { margin: '8px 0 2px', opacity: 0.65, fontSize: 12 } }, '版本协作（git）'),
        textField('基线分支', 'git.baseBranch'),
        textField('worktree 目录', 'git.worktreeDir'),
        textField('分支前缀', 'git.branchPrefix'),
        textField('验证命令（可空）', 'git.verifyCommand', { wide: true }),
        h(
          'label',
          { style: fieldStyle },
          h('span', null, '合并执行'),
          h(
            'select',
            {
              value: draft.git.mergeExecutor,
              onChange: (event) => setPath('git.mergeExecutor', event.target.value),
              style: { ...inputStyle, width: 120, textAlign: 'left' },
            },
            h('option', { value: 'plugin' }, 'plugin'),
            h('option', { value: 'session' }, 'session'),
          ),
        ),
        h(
          'label',
          { style: fieldStyle },
          h('span', null, '合入需你批准'),
          h('input', {
            type: 'checkbox',
            checked: draft.git.requireUserApproval !== false,
            onChange: (event) => setPath('git.requireUserApproval', event.target.checked),
          }),
        ),
        h(
          'label',
          { style: fieldStyle },
          h('span', null, '待验收前必须有分支'),
          h('input', {
            type: 'checkbox',
            checked: draft.git.requireBranchForReview === true,
            onChange: (event) => setPath('git.requireBranchForReview', event.target.checked),
          }),
        ),
        h('div', { style: { margin: '12px 0 2px', opacity: 0.65, fontSize: 12 } }, 'leader 轮换（临时更换）'),
        companies.length === 0
          ? h('div', { style: { fontSize: 12, opacity: 0.6 } }, '没有已开启的编制')
          : h(
              'div',
              null,
              h(
                'div',
                { style: { fontSize: 12, opacity: 0.75, marginBottom: 4 } },
                `${companies[0].workspace} · 回合 ${companies[0].turns}/${companies[0].limit}${companies[0].due ? ' · 到期' : ''} · leader ${companies[0].live ? '在线' : '离线'}`,
              ),
              h(
                'label',
                { style: fieldStyle },
                h('span', null, '接手会话'),
                h(
                  'select',
                  {
                    value: candidate,
                    onChange: (event) => setCandidate(event.target.value),
                    style: { ...inputStyle, width: 180, textAlign: 'left' },
                  },
                  h('option', { value: '' }, '选择…'),
                  sessions.map((session) => h('option', { key: session.id, value: session.id }, session.id)),
                ),
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 } },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => rotateLeader(false),
                    disabled: saving || candidate.length === 0,
                    style: miniBtn,
                  },
                  '更换 leader',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => rotateLeader(true),
                    disabled: saving || candidate.length === 0,
                    style: miniBtn,
                  },
                  '强制更换',
                ),
                h('span', { style: { fontSize: 12, opacity: 0.7 } }, '需旧 leader 已归档；强制跳过'),
              ),
            ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 } },
          h(
            'button',
            { type: 'button', onClick: () => save(), disabled: saving, style: miniBtn },
            saving ? '保存中…' : '保存',
          ),
          h('button', { type: 'button', onClick: () => save({}), disabled: saving, style: miniBtn }, '恢复默认'),
          note.length > 0 ? h('span', { style: { fontSize: 12, opacity: 0.75 } }, note) : null,
        ),
      )
    }

    CompanySettings.displayName = 'CompanySettings'

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register(
            { name: 'conversation.input.right', id: 'engineering-team-toggle', order: 10 },
            CompanyControl,
          ),
        )
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'engineering-team', order: 30, label: '编制系统' },
            CompanySettings,
          ),
        )
      },
    }
  },
})
