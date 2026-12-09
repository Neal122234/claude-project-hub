import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { HubDeadline, HubDone, HubItem, HubProject, HubSession, HubSnapshot, HubUndo } from '../types'

const PANE = 'project-hub'
// 项目登记表固定放在 ~/.claude/project-hub/projects.json（格式见仓库 templates/projects.example.json）。
const REGISTRY_REL = '/.claude/project-hub/projects.json'
const registryPath = async ($: EngineInterface) => ((await $.env.get('HOME')) ?? '') + REGISTRY_REL
const DAY = 86_400_000
const HEAT_DAYS = 14
type Activity = Record<string, Record<string, number>>
// 各项目完成过的任务（主线「下一步」里消失的条目），留 30 天。
type DoneLog = Record<string, HubDone[]>
const UNREADABLE = '（主线文件读不到）'
const dayKey = (t: number) => new Date(t - new Date(t).getTimezoneOffset() * 60_000).toISOString().slice(0, 10)

const EMPTY: HubSnapshot = { at: 0, current: '', projects: [], loose: [], deadlines: [], error: '' }
const snap = atom({ plugin: 'project-hub', key: 'snap' } as const, EMPTY, { shape: 'snap-7' })
const filed = atom({ plugin: 'project-hub', key: 'filed' } as const, false, { shape: 'filed-1' })
const open = atom({ plugin: 'project-hub', key: 'open' } as const, [] as string[], { shape: 'open-2' })
const undo = atom({ plugin: 'project-hub', key: 'undo' } as const, null as HubUndo | null, { shape: 'undo-1' })

type Entry = { name: string; domain: string; prefixes: string[]; main: string | null }
type RawSession = {
  sessionId: string
  title: string
  state?: string
  lastActivityAt?: string
  link?: string
  nestedUnder?: string
  isArchived?: boolean
}

// ---------- 小工具 ----------

function textOf(res: { content: { type: string; text?: string }[] }): string {
  return res.content.map(b => (b.type === 'text' ? b.text ?? '' : '')).join('')
}

function prefixOf(title: string): string {
  const i = title.indexOf('·')
  return i > 0 ? title.slice(0, i).trim() : ''
}

function ago(iso: string, now: number): string {
  const t = Date.parse(iso)
  if (!t) return ''
  const d = Math.floor((now - t) / DAY)
  return d <= 0 ? '今天' : d === 1 ? '昨天' : `${d} 天前`
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

const clean = (s: string) => s.replace(/^(\d+\.|-)\s*/, '').replace(/\*\*|`/g, '').trim()

// 主线文件按「## 标题」切段（表格和引用行不算）。
function sections(md: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  let cur = ''
  for (const raw of md.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('## ')) {
      cur = line.slice(3).replace(/（.*?）/g, '').trim()
      out[cur] = []
    } else if (cur && line && !line.startsWith('>') && !line.startsWith('|')) {
      out[cur]?.push(clean(line))
    }
  }
  return out
}

// 列表项拆成「名字 + 说明」：冒号前是名字（去掉加粗），冒号后是说明；没有冒号就整条当名字。
function itemOf(raw: string): HubItem {
  const s = raw.replace(/^(\d+\.|-)\s*/, '').replace(/`/g, '').trim()
  const m = s.match(/^(.{1,40}?)[：:]\s*(.*)$/)
  if (m) return { name: (m[1] ?? '').replace(/\*\*/g, '').trim(), detail: (m[2] ?? '').replace(/\*\*/g, '').trim() }
  return { name: s.replace(/\*\*/g, ''), detail: '' }
}

function rawItems(md: string, keys: string[]): string[] {
  const out: string[] = []
  let on = false
  for (const raw of md.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('## ')) on = keys.some(k => line.slice(3).startsWith(k))
    else if (on && line.startsWith('-')) out.push(line)
  }
  return out
}

function pick(s: Record<string, string[]>, keys: string[]): string[] {
  for (const k of Object.keys(s)) if (keys.some(w => k.startsWith(w))) return s[k] ?? []
  return []
}

// 主线里写着日期的地方（表格行取第一格当名字）→ 倒计时。
function deadlinesOf(md: string, now: number): HubDeadline[] {
  const out: HubDeadline[] = []
  for (const line of md.split('\n')) {
    const lt = line.trim()
    if (lt.startsWith('>') || lt.startsWith('#')) continue
    const cells = line.split('|').map(c => c.trim()).filter(Boolean)
    const head = line.trim().startsWith('|') ? (cells[0] ?? '').split(/\s/)[0] ?? '' : ''
    for (const m of line.matchAll(/([\p{Script=Han}A-Za-z0-9]{1,8})?\s*(\d{4}-\d{2}-\d{2})/gu)) {
      const date = m[2] ?? ''
      const t = Date.parse(date + 'T00:00:00')
      const days = Math.ceil((t - now) / DAY)
      const label = [head, (m[1] ?? '').replace(/\*/g, '')].filter(Boolean).join(' ')
      if (!t || days < 0 || label === '') continue
      out.push({ label, date, days })
    }
  }
  return out
}

// 下一步打勾：从主线的「下一步」段删掉这一条，编号重排。
async function checkOff($: EngineInterface, path: string, item: string): Promise<string | null> {
  const md = await $.fs.read(path)
  const lines = md.split('\n')
  let inNext = false
  let removed = false
  const out: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (t.startsWith('## ')) inNext = t.slice(3).startsWith('下一步')
    if (inNext && !removed && t !== '' && !t.startsWith('## ') && clean(t) === item) {
      removed = true
      continue
    }
    out.push(line)
  }
  if (!removed) return null
  let n = 0
  inNext = false
  const renum = out.map(line => {
    const t = line.trim()
    if (t.startsWith('## ')) inNext = t.slice(3).startsWith('下一步')
    if (inNext && /^\d+\.\s/.test(t)) return line.replace(/^(\s*)\d+\./, `$1${++n}.`)
    return line
  })
  await $.fs.write(path, renum.join('\n'))
  return md
}

// ---------- 读数据 ----------

async function entriesOf($: EngineInterface): Promise<Entry[]> {
  return JSON.parse(await $.fs.read(await registryPath($))).projects as Entry[]
}

function projectOf(title: string, entries: Entry[]): string {
  const pre = prefixOf(title)
  if (!pre) return ''
  return entries.find(e => e.prefixes.includes(pre))?.name ?? pre
}

async function refresh($: EngineInterface) {
  const now = Date.now()
  let error = ''
  let entries: Entry[] = []
  try {
    entries = await entriesOf($)
  } catch {
    error = '读不到项目登记表 ~' + REGISTRY_REL
  }

  let raw: RawSession[] = []
  let current = ''
  try {
    const text = textOf(await $.mcp.call('ccd_session_mgmt', 'list_sessions', { limit: 200 }))
    raw = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1))
    const self = JSON.parse(textOf(await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' }))) as {
      title?: string
    }
    current = projectOf(self.title ?? '', entries)
    if (self.title) raw.unshift({ sessionId: 'self', title: self.title + '（本会话）', state: 'idle', lastActivityAt: new Date(now).toISOString() })
  } catch (err) {
    error = (error ? error + '；' : '') + '会话列表读取失败：' + String(err).slice(0, 120)
  }

  const projects = new Map<string, HubProject>()
  const loose: HubSession[] = []
  for (const s of raw) {
    if (s.isArchived) continue
    const one: HubSession = {
      id: s.sessionId,
      title: s.title,
      state: s.state ?? 'idle',
      last: s.lastActivityAt ?? '',
      link: s.link ?? '',
      nested: Boolean(s.nestedUnder),
    }
    const name = projectOf(s.title, entries)
    if (!name) {
      loose.push(one)
      continue
    }
    const e = entries.find(x => x.name === name)
    if (!projects.has(name))
      projects.set(name, {
        name,
        domain: e?.domain ?? '',
        main: e?.main ?? '',
        goal: '',
        now: '',
        next: [],
        done: [],
        decide: [],
        sessions: [],
        heat: [],
        have: [],
        deps: [],
        branches: [],
      })
    projects.get(name)!.sessions.push(one)
  }

  let activity: Activity = {}
  try {
    activity = ((await $.store.get('activity')) as Activity | undefined) ?? {}
  } catch {}

  const deadlines: HubDeadline[] = []
  for (const p of projects.values()) {
    p.sessions.sort((a, b) => (Date.parse(b.last) || 0) - (Date.parse(a.last) || 0))
    const days: Record<string, number> = { ...(activity[p.name] ?? {}) }
    for (const x of p.sessions) {
      const t = Date.parse(x.last)
      if (t) days[dayKey(t)] = Math.max(days[dayKey(t)] ?? 0, 1)
    }
    p.heat = Array.from({ length: HEAT_DAYS }, (_, i) => days[dayKey(now - (HEAT_DAYS - 1 - i) * DAY)] ?? 0)
    if (!p.main) continue
    try {
      const md = await $.fs.read(p.main)
      const s = sections(md)
      p.goal = pick(s, ['目标'])[0] ?? ''
      p.now = pick(s, ['当前'])[0] ?? ''
      p.next = pick(s, ['下一步'])
      p.decide = pick(s, ['等你拍板'])
      p.have = rawItems(md, ['现在有什么']).filter(x => !/已于|已删除|删掉/.test(x)).map(itemOf)
      p.deps = rawItems(md, ['依赖']).map(itemOf)
      p.branches = rawItems(md, ['支线']).map(itemOf)
      deadlines.push(...deadlinesOf(md, now))
    } catch {
      p.now = UNREADABLE
    }
  }

  // 任务完成：上次刷新时还在「下一步」、这次没了的条目记为完成；又出现（比如撤销）就去掉。
  const prev = await read($, snap)
  const log = ((await $.store.get('done')) as DoneLog | undefined) ?? {}
  const keep = now - 30 * DAY
  for (const p of projects.values()) {
    const old = prev.projects.find(x => x.name === p.name)
    let list = (log[p.name] ?? []).filter(d => d.at >= keep && !p.next.includes(d.item))
    if (old && p.main && old.now !== UNREADABLE && p.now !== UNREADABLE) {
      for (const item of old.next) if (!p.next.includes(item) && !list.some(d => d.item === item)) list = [{ item, at: now }, ...list]
    }
    log[p.name] = list
    p.done = list
  }
  await $.store.set('done', log)

  const lastOf = (p: HubProject) => Math.max(0, ...p.sessions.map(x => Date.parse(x.last) || 0))
  const list = [...projects.values()].sort((a, b) => lastOf(b) - lastOf(a))
  deadlines.sort((a, b) => a.days - b.days)

  await update($, snap, () => ({ at: now, current, projects: list, loose, deadlines: deadlines.slice(0, 6), error }))
}

// 每轮结束给本会话所在项目记一笔今天的动静，所有会话共用，热力图用。
async function logActivity($: EngineInterface) {
  const s = await read($, snap)
  if (!s.current) return
  const cur = ((await $.store.get('activity')) as Activity | undefined) ?? {}
  const day = dayKey(Date.now())
  const p = { ...(cur[s.current] ?? {}) }
  p[day] = (p[day] ?? 0) + 1
  const cutoff = dayKey(Date.now() - 60 * DAY)
  for (const k of Object.keys(p)) if (k < cutoff) delete p[k]
  await $.store.set('activity', { ...cur, [s.current]: p })
}

// ---------- 新会话自动归类 ----------

async function autoFile($: EngineInterface) {
  if (await read($, filed)) return
  const info = JSON.parse(textOf(await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' }))) as {
    title?: string
    group?: { id: string } | null
  }
  if ((info.title ?? '').includes('·') || info.group) {
    await update($, filed, () => true)
    return
  }
  const msgs = await $.session.messages()
  if (!Array.isArray(msgs)) return
  const first = msgs.find(m => m.role === 'user')?.text ?? ''
  if (first.trim() === '') return

  const sections = (
    JSON.parse(textOf(await $.mcp.call('ccd_sidebar', 'list_sections', {}))) as { id: string; kind: string; name: string }[]
  ).filter(s => s.kind === 'manual')
  let prefixes: string[] = []
  try {
    prefixes = (await entriesOf($)).flatMap(e => e.prefixes)
  } catch {}

  const prompt = [
    '给一个新开的对话归类。只输出一行 JSON：{"section":"分区名","title":"前缀·具体事"}。',
    '分区只能从这些里选：' + sections.map(s => s.name).join('、'),
    '已有的项目前缀（能对上就用，对不上就自己起一个两到六个字的短前缀）：' + prefixes.join('、'),
    '标题不超过 18 个字，前缀和具体事之间用「·」，具体事要让人一眼看出在做什么；一次性的问答用前缀「问答」。',
    '用户的第一句话：',
    first.slice(0, 1500),
  ].join('\n')
  const r = await $.model.complete({ model: 'haiku', prompt, maxTokens: 120 })
  if (!r.isAnswered) return
  const m = r.text.match(/\{[^}]*\}/)
  if (!m) return
  const choice = JSON.parse(m[0]) as { section?: string; title?: string }
  const sec = sections.find(s => s.name === choice.section)
  const title = (choice.title ?? '').trim()
  if (!sec || !title.includes('·') || title.length > 30) return

  await $.mcp.call('ccd_session_mgmt', 'set_session_title', { session_id: 'self', title })
  await $.mcp.call('ccd_sidebar', 'move_sessions', { section_id: sec.id, session_ids: ['self'] })
  await update($, filed, () => true)
}

// ---------- 图 ----------

// 紧急程度配色：7 天内红、3 周内黄、再远蓝。
const URGENT = (days: number) => (days <= 7 ? '#e5484d' : days <= 21 ? '#f5a524' : '#4f7ef7')
const HEAT = (n: number) => (n === 0 ? '#80808026' : n === 1 ? '#a9c4ff' : n <= 3 ? '#6b95fa' : '#3563e9')
const WEEK = '日一二三四五六'

// ---------- 画面 ----------

const ACTIVE_DAYS = 7
const DOT: Record<string, { color: string; tip: string }> = {
  needs_input: { color: 'warning', tip: '等你' },
  working: { color: 'suggestion', tip: '在跑' },
  failed: { color: 'error', tip: '出错' },
  unread: { color: 'claude', tip: '新回复' },
}

function short(iso: string, now: number): string {
  const t = Date.parse(iso)
  if (!t) return ''
  const d = Math.floor((now - t) / DAY)
  return d <= 0 ? '今天' : d === 1 ? '昨天' : `${d} 天`
}

function md(date: string): string {
  const [, m, d] = date.split('-')
  return `${Number(m)}/${Number(d)}`
}

// 打开面板：开着就先关再开，保证它切到前面、侧栏被收起过也会重新展开。
// 不做「再点收起」：插件关不掉 app 的侧栏，收起只会留下空侧栏。
async function openPane($: EngineInterface) {
  const mine = (await $.ui.panes()).find(x => x.id === PANE)
  if (mine) await $.ui.close({ id: PANE })
  await $.ui.open({ id: PANE, title: '项目', focus: true })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'dashboard', description: '打开项目面板' })
    void refresh($)
    $.clock.every(5 * 60_000, () => refresh($))
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    void (async () => {
      if ((await $.session.turns()) <= 3) await autoFile($)
      await refresh($)
      await logActivity($)
    })().catch(err => $.ui.log('project-hub：' + String(err).slice(0, 160)))
    return done
  })

  on('command.run', { command: 'dashboard' }, async $ => {
    try {
      await openPane($)
      await refresh($)
      return { text: '项目面板已打开。' }
    } catch (err) {
      return { text: '项目面板打开失败：' + String(err) }
    }
  })

  // 输入框上方一行：本会话所在项目的当前一步和下一步。
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, snap)
    const p = s.projects.find(x => x.name === s.current)
    if (e.props.hasSurvey || !p) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    // 一行小字，整行可点开面板：项目名 · 剩几项 · 下一项任务。
    const tail = p.next[0] ? `剩 ${p.next.length} 项 · 下一项：${p.next[0]}` : p.now
    return (
      <Box key="band">
        <Button key="band-open" plain hover={{ underline: true }} onPress={() => openPane($)}>
          <Text size="footnote" color="inactive" wrap="truncate-end">
            {[p.name, tail].filter(Boolean).join(' · ') + '  ›'}
          </Text>
        </Button>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const s = await read($, snap)
    const toggled = await read($, open)
    const last = await read($, undo)
    const now = Date.now()

    const cur = s.projects.find(p => p.name === s.current)
    const latest = (p: HubProject) => Math.max(0, ...p.sessions.map(x => Date.parse(x.last) || 0))
    const isOpen = (p: HubProject) => toggled.includes(p.name)
    const toggle = (name: string) => update($, open, l => (l.includes(name) ? l.filter(x => x !== name) : [...l, name]))
    const others = s.projects.filter(p => p !== cur)
    const active = others.filter(p => now - latest(p) <= ACTIVE_DAYS * DAY)
    const idle = others.filter(p => !active.includes(p))
    const todos = others.flatMap(p => p.next.map(item => ({ p, item })))
    const decide = s.projects.flatMap(p => p.decide.map(d => ({ p, d })))
    const attention = [...s.projects.flatMap(p => p.sessions.map(x => ({ x, p: p.name }))), ...s.loose.map(x => ({ x, p: '未归类' }))]
      .filter(({ x }) => x.id !== 'self' && DOT[x.state])
    const summary = [
      `${active.length + (cur ? 1 : 0)} 个项目在推进`,
      attention.length ? `${attention.length} 个会话要处理` : '',
      s.deadlines[0] ? `最近截止还有 ${s.deadlines[0].days} 天` : '',
    ]
      .filter(Boolean)
      .join(' · ')

    const section = (title: string, count?: number, note?: string) => (
      <Box flexDirection="row" justifyContent="space-between" marginTop={2} marginBottom={1}>
        <Box flexDirection="row" gap={1}>
          <Text size="footnote" weight="semibold" color="inactive">
            {title}
          </Text>
          {count !== undefined && count > 0 && (
            <Text size="footnote" color="inactive" tabular>
              {count}
            </Text>
          )}
        </Box>
        {note ? (
          <Text size="footnote" color="inactive">
            {note}
          </Text>
        ) : null}
      </Box>
    )

    const line = (left: JSX.Element, right?: JSX.Element, key?: string) => (
      <Box key={key} flexDirection="row" justifyContent="space-between" gap={2}>
        <Box flexShrink={1}>{left}</Box>
        {right ?? null}
      </Box>
    )

    const meta = (text: string) => (
      <Text size="footnote" color="inactive" tabular>
        {text}
      </Text>
    )

    // 卡片分块：每块上面一行蓝色小标题，内容在下面，块与块之间留空。
    const block = (label: string, body: JSX.Element, note?: string) => (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text size="footnote" weight="semibold" color="suggestion">
            {label}
          </Text>
          {note ? meta(note) : null}
        </Box>
        {body}
      </Box>
    )

    const items = (list: HubItem[]) => (
      <Box flexDirection="column" gap={1}>
        {list.map(x => (
          <Text>
            <Text color="inactive">• </Text>
            <Text weight="semibold">{x.name}</Text>
            {x.detail !== '' ? <Text color="inactive">　{x.detail}</Text> : ''}
          </Text>
        ))}
      </Box>
    )

    const todoRow = (p: HubProject, item: string, showProject: boolean) =>
      line(
        <Button
          key={'next:' + p.name + ':' + item}
          plain
          hover={{ strikethrough: true, dimColor: true }}
          onPress={async () => {
            const before = await checkOff($, p.main, item)
            if (before !== null) await update($, undo, () => ({ path: p.main, before, item }))
            await refresh($)
          }}
        >
          <Text color="inactive">○ </Text>
          <Text>{item}</Text>
        </Button>,
        showProject ? meta(p.name) : undefined,
        'row:n:' + p.name + ':' + item,
      )

    const sessionRow = (x: HubSession, stripPrefix: boolean) => {
      const dot = DOT[x.state]
      const name = x.title.replace(/（本会话）$/, '')
      const label = stripPrefix && prefixOf(name) ? name.slice(name.indexOf('·') + 1) : name
      const parts = [
        <Text color="inactive">{x.nested ? '  ↳ ' : ''}</Text>,
        <Text>{label}</Text>,
        dot ? <Text color={dot.color}> ● {dot.tip}</Text> : '',
      ]
      const left =
        x.id === 'self' || x.link === '' ? (
          <Text wrap="truncate-end">{parts}</Text>
        ) : (
          <Button key={'go:' + x.id} plain hover={{ underline: true }} onPress={() => $.process.run(['open', x.link])}>
            {parts}
          </Button>
        )
      return line(left, meta(x.id === 'self' ? '这里' : short(x.last, now)), 'row:s:' + x.id)
    }

    const projectRow = (p: HubProject) => (
      <Box flexDirection="column">
        {line(
          <Button key={'proj:' + p.name} plain hover={{ underline: true }} onPress={() => toggle(p.name)}>
            <Text color="inactive">{isOpen(p) ? '▾ ' : '▸ '}</Text>
            <Text weight="medium">{p.name}</Text>
          </Button>,
          meta(
            [p.sessions.length ? `${p.sessions.length} 个会话` : '', short(new Date(latest(p)).toISOString(), now)]
              .filter(Boolean)
              .join('   '),
          ),
          'row:proj:' + p.name,
        )}
        {isOpen(p) && (
          <Box flexDirection="column" paddingLeft={2} marginBottom={1}>
            {p.now !== '' && (
              <Text size="footnote" color="inactive" wrap="truncate-end">
                {p.now}
              </Text>
            )}
            {p.sessions.slice(0, 5).map(x => sessionRow(x, p.name !== '杂项'))}
            {p.sessions.length > 5 && meta(`还有 ${p.sessions.length - 5} 个`)}
          </Box>
        )}
      </Box>
    )

    const heatProjects = [...(cur ? [cur] : []), ...active]

    return (
      <Box flexDirection="column">
        {line(
          <Text size="title" weight="semibold">
            项目
          </Text>,
          <Button key="hub-refresh" plain hover={{ color: 'text' }} onPress={() => refresh($)}>
            <Text color="inactive">↻</Text>
          </Button>,
          'row:top',
        )}
        {s.at !== 0 && (
          <Text size="footnote" color="inactive">
            {summary}
          </Text>
        )}
        {s.error !== '' && <Text color="error">{s.error}</Text>}
        {s.at === 0 && meta('读取中…')}

        {last &&
          line(
            <Text size="footnote" color="success" wrap="truncate-end">
              ✓ {last.item}
            </Text>,
            <Button
              key="undo"
              plain
              hover={{ underline: true }}
              onPress={async () => {
                await $.fs.write(last.path, last.before)
                await update($, undo, () => null)
                await refresh($)
              }}
            >
              <Text size="footnote" color="suggestion">
                撤销
              </Text>
            </Button>,
            'row:undo',
          )}

        {cur && (
          <Box flexDirection="column" borderStyle="round" borderColor="suggestion" paddingX={2} paddingY={1} marginTop={1} gap={2}>
            <Box flexDirection="column">
              <Text size="footnote" color="suggestion" weight="semibold">
                本会话
              </Text>
              <Text size="heading" weight="semibold">
                {cur.name}
              </Text>
            </Box>
            {cur.goal !== '' && block('目标', <Text>{cur.goal}</Text>)}
            {cur.now !== '' && block('当前', <Text>{cur.now}</Text>)}
            {(cur.next.length > 0 || cur.done.length > 0) &&
              block(
                '任务',
                <Box flexDirection="column">
                  {cur.next.map(item => todoRow(cur, item, false))}
                  {cur.next.length === 0 && <Text color="inactive">都做完了</Text>}
                  {cur.done.length > 0 &&
                    line(
                      <Button key={'done-toggle:' + cur.name} plain hover={{ underline: true }} onPress={() => toggle('__done__' + cur.name)}>
                        <Text color="inactive">{toggled.includes('__done__' + cur.name) ? '▾ ' : '▸ '}</Text>
                        <Text color="inactive">近 30 天做完 {String(cur.done.length)} 项</Text>
                      </Button>,
                      undefined,
                      'row:done-toggle:' + cur.name,
                    )}
                  {toggled.includes('__done__' + cur.name) &&
                    cur.done.map(d =>
                      line(
                        <Text color="inactive" strikethrough>
                          {'✓ ' + d.item}
                        </Text>,
                        meta(md(new Date(d.at).toISOString().slice(0, 10))),
                        'row:d:' + cur.name + d.item,
                      ),
                    )}
                </Box>,
                `做完 ${cur.done.length} · 剩 ${cur.next.length}`,
              )}
            {cur.decide.length > 0 &&
              block(
                '待决定',
                <Box flexDirection="column">
                  {cur.decide.map(d => (
                    <Text>
                      <Text color="warning">◆ </Text>
                      {d}
                    </Text>
                  ))}
                </Box>,
              )}
            {cur.have.length > 0 && block('现有', items(cur.have))}
            {cur.deps.length > 0 && block('依赖', items(cur.deps))}
            {cur.branches.length > 0 && block('支线', items(cur.branches))}
            {block('会话', <Box flexDirection="column">{cur.sessions.slice(0, 5).map(x => sessionRow(x, true))}</Box>)}
          </Box>
        )}

        {attention.length > 0 && section('需要处理', attention.length)}
        {attention.map(({ x, p }) => {
          const dot = DOT[x.state]!
          return line(
            <Button key={'att:' + x.id} plain hover={{ underline: true }} onPress={() => $.process.run(['open', x.link])}>
              <Text color={dot.color}>● </Text>
              <Text>{x.title}</Text>
            </Button>,
            <Text size="footnote" color={dot.color}>
              {dot.tip}
            </Text>,
            'row:att:' + x.id,
          )
        })}

        {section('待办', todos.length + decide.length, todos.length + decide.length === 0 ? '暂无' : undefined)}
        {decide.map(({ p, d }) =>
          line(
            <Button
              key={'decide:' + p.name + ':' + d}
              plain
              hover={{ underline: true }}
              onPress={() =>
                $.prompt.fill({
                  text: `「${p.name}」有件事等我决定：${d}\n请列出选项、各自的代价和你的建议。决定后更新主线的「等你拍板」。`,
                })
              }
            >
              <Text color="warning">◆ </Text>
              <Text>{clip(d, 56)}</Text>
            </Button>,
            meta(p.name),
            'row:d:' + p.name + ':' + d,
          ),
        )}
        {todos.map(({ p, item }) => todoRow(p, item, true))}

        {s.deadlines.length > 0 && section('截止')}
        {s.deadlines.length > 0 && (
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {s.deadlines.map(d => (
              <Box
                key={'dl:' + d.label + d.date}
                width="31%"
                flexDirection="column"
                borderStyle="round"
                borderColor={URGENT(d.days)}
                paddingX={1}
              >
                <Text size="title" weight="bold" color={URGENT(d.days)} tabular>
                  {d.days}
                  <Text size="footnote" color={URGENT(d.days)}>
                    {' '}天
                  </Text>
                </Text>
                <Text weight="semibold" wrap="truncate-end">
                  {d.label}
                </Text>
                <Text size="footnote" color="inactive">
                  {md(d.date)} 周{WEEK[new Date(d.date + 'T00:00:00').getDay()]}
                </Text>
              </Box>
            ))}
          </Box>
        )}

        {heatProjects.length > 0 && section('近 14 天')}
        {heatProjects.length > 0 && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="row" gap="xs">
              {Array.from({ length: HEAT_DAYS }, (_, i) => {
                const dt = new Date(now - (HEAT_DAYS - 1 - i) * DAY)
                const label = i === HEAT_DAYS - 1 ? '今天' : dt.getDay() === 1 ? `${dt.getMonth() + 1}/${dt.getDate()}` : ''
                return (
                  <Box key={'ax:' + i} flexGrow={1} width={0}>
                    <Text size="caption" color="inactive" wrap="truncate-end">
                      {label}
                    </Text>
                  </Box>
                )
              })}
            </Box>
            {heatProjects.map(p => {
              const n = p.heat.filter(x => x > 0).length
              return (
                <Box key={'heat:' + p.name} flexDirection="column">
                  {line(
                    <Text size="footnote" weight={p.name === s.current ? 'semibold' : 'regular'}>
                      {p.name}
                    </Text>,
                    meta(n ? `${n} 天有动静` : '没动'),
                  )}
                  <Box flexDirection="row" gap="xs">
                    {p.heat.map((v, i) => (
                      <Box key={'c:' + p.name + i} flexGrow={1} width={0} height={1} backgroundColor={HEAT(v)} />
                    ))}
                  </Box>
                </Box>
              )
            })}
          </Box>
        )}
        {section('全部项目', s.projects.length)}
        {active.map(projectRow)}
        {idle.length > 0 && (
          <Box flexDirection="column">
            {line(
              <Button key="idle-toggle" plain hover={{ underline: true }} onPress={() => toggle('__idle__')}>
                <Text color="inactive">{toggled.includes('__idle__') ? '▾ ' : '▸ '}</Text>
                <Text color="inactive">搁置</Text>
              </Button>,
              meta(`${idle.length} 个 · 超过 ${ACTIVE_DAYS} 天没动`),
              'row:idle',
            )}
            {toggled.includes('__idle__') && idle.map(projectRow)}
          </Box>
        )}

        {s.loose.length > 0 && section('未归类', s.loose.length)}
        {s.loose.map(x => sessionRow(x, false))}
      </Box>
    )
  })
}
