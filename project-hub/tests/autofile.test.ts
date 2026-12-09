import { expect, test } from 'claude-code/testing'

test('新会话首轮后按小模型的建议改名并放进分区', async ($, on) => {
  const calls: { tool: string; args: unknown }[] = []
  on('command.register', () => ({ value: { command: 'dashboard' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.read', () => ({ value: JSON.stringify({ projects: [{ name: '读书计划', domain: '阅读', prefixes: ['读书'], main: null }] }) }))
  on('mcp.call', (_, e) => {
    calls.push({ tool: e.tool, args: e.args })
    const text =
      e.tool === 'get_session' ? JSON.stringify({ title: '整理第三章笔记', group: null })
      : e.tool === 'list_sections' ? JSON.stringify([{ id: 'cg-1', kind: 'manual', name: '阅读' }, { id: 'pinned', kind: 'pinned', name: '' }])
      : e.tool === 'list_sessions' ? '[]'
      : 'ok'
    return { value: { content: [{ type: 'text', text }], isError: false } }
  })
  on('session.turns', () => ({ value: 1 }))
  on('session.messages', () => ({ value: [{ role: 'user', text: '帮我整理这本书第三章的读书笔记', toolUses: [] }] }))
  on('model.complete', () => ({ value: { isAnswered: true, text: '{"section":"阅读","title":"读书·第三章笔记"}', usage: {}, model: 'haiku' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  on('clock.every', () => ({ value: {} }))
  on('env.get', () => ({ value: '/home/test' }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  const logs: string[] = []
  on('ui.log', (_, e) => { logs.push(JSON.stringify(e)); return { value: undefined } })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1' } as never)
  await new Promise(r => setTimeout(r, 50))

  expect(logs).toEqual([])
  const rename = calls.find(c => c.tool === 'set_session_title')
  const move = calls.find(c => c.tool === 'move_sessions')
  expect(rename?.args).toEqual({ session_id: 'self', title: '读书·第三章笔记' })
  expect(move?.args).toEqual({ section_id: 'cg-1', session_ids: ['self'] })
})
