import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'project-hub',
  component: 'Pane',
  requestId: 'project-hub',
  props: { title: '项目', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const REGISTRY = JSON.stringify({
  projects: [
    { name: '个人网站', domain: '作品', prefixes: ['网站'], main: '/x/PROJECT.md' },
    { name: '读书计划', domain: '阅读', prefixes: ['读书'], main: null },
  ],
})
const MAIN = '# t\n\n## 目标\n做网站\n\n## 当前在做\n调首页\n\n## 下一步\n1. 写首页文案\n2. 补配图\n\n## 等你拍板\n- 要不要换框架\n\n| 事项 | 日期 |\n|---|---|\n| 网站 | 上线 2099-02-15 |\n'
const now = new Date().toISOString()
const SESSIONS = JSON.stringify([
  { sessionId: 'local_a', title: '网站·首页动效', state: 'idle', lastActivityAt: now, link: 'claude://claude.ai/epitaxy/local_a' },
  { sessionId: 'local_c', title: '读书·第三章笔记', state: 'idle', lastActivityAt: now, link: 'claude://claude.ai/epitaxy/local_c' },
  { sessionId: 'local_b', title: '没前缀的会话', state: 'needs_input', lastActivityAt: now },
])

function engine(on: any, files: Record<string, string>, ownPanes = false) {
  on('command.register', () => ({ value: { command: 'dashboard' } }))
  if (!ownPanes) {
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('ui.panes', () => ({ value: [] }))
    on('ui.close', () => ({ value: undefined }))
  }
  on('clock.every', () => ({ value: {} }))
  on('env.get', () => ({ value: '/home/test' }))
  const store: Record<string, unknown> = {}
  on('store.get', (_: unknown, e: { key: string }) => ({ value: store[e.key] }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
    store[e.key] = e.value
    return { value: undefined }
  })
  on('fs.read', (_: unknown, e: { path: string }) => ({ value: e.path.endsWith('projects.json') ? REGISTRY : files[e.path] ?? MAIN }))
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    files[e.path] = e.text
    return { value: { version: 1 } }
  })
  on('mcp.call', (_: unknown, e: { tool: string }) => ({
    value: {
      content: [{ type: 'text', text: e.tool === 'get_session' ? JSON.stringify({ title: '网站·首页动效' }) : SESSIONS }],
      isError: false,
    },
  }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
}

test('本项目置顶，其他项目一行，倒计时和未归类', async ($, on) => {
  engine(on, {})
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'dashboard', args: '' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^调首页$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^当前$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^本会话$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^需要处理$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /个会话要处理/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^要不要换框架$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^网站 上线$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^读书计划$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^▸ $/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^未归类$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /没前缀的会话/ }))).toBeTruthy()
  await ui.unmount()
})

test('点下一步打勾，写回主线并重排编号', async ($, on) => {
  const files: Record<string, string> = { '/x/PROJECT.md': MAIN }
  engine(on, files)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'dashboard', args: '' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'next:个人网站:写首页文案' })
  expect(files['/x/PROJECT.md']).not.toContain('写首页文案')
  expect(files['/x/PROJECT.md']).toContain('1. 补配图')
  expect(await ui.find({ type: 'Text', text: /^做完 1 · 剩 1$/ })).toBeTruthy()
  await ui.press({ key: 'done-toggle:个人网站' })
  expect(await ui.find({ type: 'Text', text: '✓ 写首页文案' })).toBeTruthy()
  await ui.press({ key: 'undo' })
  expect(files['/x/PROJECT.md']).toContain('1. 写首页文案')
  expect(await ui.find({ type: 'Text', text: /^做完 0 · 剩 2$/ })).toBeTruthy()
  await ui.unmount()
})

test('输入框上方显示当前项目的当前和下一步', async ($, on) => {
  engine(on, {})
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'dashboard', args: '' })

  const band = await $.ui.mount({ plugin: 'project-hub', component: 'AbovePrompt', requestId: 'band', surface: 'desktop', props: { hasSurvey: false } } as never)
  expect((await band.find({ type: 'Text' }))?.text).toContain('个人网站 · 剩 2 项 · 下一项：写首页文案')
  await band.unmount()
})

test('点「讨论」把待决定的事放进输入框', async ($, on) => {
  engine(on, {})
  let filled = ''
  on('prompt.fill', (_: unknown, e: { text: string }) => {
    filled = e.text
    return { isFilled: true, cursor: 0 }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'dashboard', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'decide:个人网站:要不要换框架' })
  expect(filled).toContain('要不要换框架')
  await ui.unmount()
})

test('点会话标题用 open 跳过去', async ($, on) => {
  engine(on, {})
  let argv: string[] = []
  on('process.run', (_: unknown, e: { argv: string[] }) => {
    argv = e.argv
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'dashboard', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'go:local_a' })
  expect(argv).toEqual(['open', 'claude://claude.ai/epitaxy/local_a'])
  await ui.unmount()
})

test('点输入框上方那行：没开就开，开着就重开切到前面', async ($, on) => {
  engine(on, {}, true)
  let panes: { id: string; title: string; isShown: boolean; isFocused: boolean; isPlaced: boolean }[] = []
  const calls: string[] = []
  on('ui.panes', () => ({ value: panes }))
  on('ui.open', (_: unknown, e: { id: string; focus?: boolean }) => {
    calls.push('open' + (e.focus ? '+focus' : ''))
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    calls.push('close')
    return { value: undefined }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'dashboard', args: '' })
  const band = await $.ui.mount({ plugin: 'project-hub', component: 'AbovePrompt', requestId: 'band', surface: 'desktop', props: { hasSurvey: false } } as never)

  calls.length = 0
  await band.press({ key: 'band-open' })
  expect(calls).toEqual(['open+focus'])

  calls.length = 0
  panes = [{ id: 'project-hub', title: '项目', isShown: false, isFocused: false, isPlaced: true }]
  await band.press({ key: 'band-open' })
  expect(calls).toEqual(['close', 'open+focus'])

  calls.length = 0
  panes = [{ id: 'project-hub', title: '项目', isShown: true, isFocused: false, isPlaced: true }]
  await band.press({ key: 'band-open' })
  expect(calls).toEqual(['close', 'open+focus'])
  await band.unmount()
})
