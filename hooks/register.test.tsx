import { expect, test } from 'claude-code/testing'
import { mock } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import { LEGEND, parseSummary, SAY_GOAL, SAY_MET } from './register'

const PANE = {
  plugin: 'goalie',
  component: 'Pane',
  requestId: 'goalie',
  props: {
    title: 'Goalie',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const TOOL = 'mcp__goalie__goalie'

// Nothing sits beneath the plugin: each hook here stands for the engine.
const engine = (on: On) => {
  mock.store(on)
  on('tool.register', () => ({ value: { tool: TOOL } }))
  on('command.register', () => ({ value: { command: 'goalie' } }))
  on('session.id', () => ({ value: 'abc' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
}

const start = ($: Parameters<Parameters<typeof test>[1]>[0]) =>
  $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

// The migration example: the goal, a branch of two steps, then a step after it.
const seed = async ($: Parameters<Parameters<typeof test>[1]>[0]) => {
  await $.tool.call({ tool: TOOL, action: 'set', text: 'Ship the text column in the release' })
  await $.tool.call({ tool: TOOL, action: 'add', items: ['Land the migration PR', 'Land the change PR'] })
  await $.tool.call({ tool: TOOL, action: 'add', parent: 2, items: ['Write the migration', 'Push the migration PR'] })
}

test('the tree is worked depth first, the next step marked', async ($, on) => {
  engine(on)
  await start($)
  await seed($)

  const listed = await $.tool.call({ tool: TOOL, action: 'list' })
  expect(listed.result).toBe(
    [
      'Session goal: 5 open, next #4.',
      LEGEND,
      '- [ ] #1 Ship the text column in the release',
      '  - [ ] #2 Land the migration PR',
      '    - [ ] #4 Write the migration ← next',
      '    - [ ] #5 Push the migration PR',
      '  - [ ] #3 Land the change PR',
    ].join('\n'),
  )

  await $.tool.call({ tool: TOOL, action: 'done', ids: [4] })
  const after = await $.tool.call({ tool: TOOL, action: 'done', ids: [5] })
  expect(after.result).toBe(
    [
      'Session goal: 3 open, next #2.',
      LEGEND,
      '- [ ] #1 Ship the text column in the release',
      '  - [ ] #2 Land the migration PR ← next',
      '    - [x] #4 Write the migration',
      '    - [x] #5 Push the migration PR',
      '  - [ ] #3 Land the change PR',
    ].join('\n'),
  )
})

test('done refuses a step with open steps beneath; drop takes them along; reopen lifts the parents', async ($, on) => {
  engine(on)
  await start($)
  await seed($)

  const refused = await $.tool.call({ tool: TOOL, action: 'done', ids: [2] })
  expect(String(refused.result).split('\n')[0]).toBe(
    '#2 is still blocked by #4, #5: close or drop those first.',
  )

  await $.tool.call({ tool: TOOL, action: 'done', ids: [4] })
  const dropped = await $.tool.call({ tool: TOOL, action: 'drop', ids: [2] })
  expect(dropped.result).toBe(
    [
      'Session goal: 2 open, next #3.',
      LEGEND,
      '- [ ] #1 Ship the text column in the release',
      '  - [-] #2 Land the migration PR',
      '  - [ ] #3 Land the change PR ← next',
    ].join('\n'),
  )

  await $.tool.call({ tool: TOOL, action: 'done', ids: [3] })
  await $.tool.call({ tool: TOOL, action: 'done', ids: [1] })
  const reopened = await $.tool.call({ tool: TOOL, action: 'reopen', ids: [3] })
  expect(String(reopened.result).split('\n')[0]).toBe('Session goal: 2 open, next #3.')
})

test('set keeps an open goal unless told to replace it', async ($, on) => {
  engine(on)
  await start($)
  await seed($)

  const kept = await $.tool.call({ tool: TOOL, action: 'set', text: 'Something else' })
  expect(String(kept.result).split('\n')[0]).toBe(
    'A goal is already open (#1 Ship the text column in the release). Pass replace: true to set a new one in its place, or edit it to reword it.',
  )

  const replaced = await $.tool.call({ tool: TOOL, action: 'set', text: 'Something else', replace: true })
  expect(replaced.result).toBe(
    ['Session goal: 1 open, next #6.', LEGEND, '- [ ] #6 Something else ← next', '', SAY_GOAL].join('\n'),
  )
})

test('setting, rewording or closing the goal asks Claude to say it back; steps do not', async ($, on) => {
  engine(on)
  await start($)
  const set = await $.tool.call({ tool: TOOL, action: 'set', text: 'Get the post up' })
  expect(String(set.result).endsWith(SAY_GOAL)).toBe(true)

  const step = await $.tool.call({ tool: TOOL, action: 'add', items: ['Write the post'] })
  expect(String(step.result)).not.toContain(SAY_GOAL)
  const ticked = await $.tool.call({ tool: TOOL, action: 'done', ids: [2] })
  expect(String(ticked.result)).not.toContain(SAY_MET)

  const reworded = await $.tool.call({ tool: TOOL, action: 'edit', ids: [1], items: ['The post is up'] })
  expect(String(reworded.result).endsWith(SAY_GOAL)).toBe(true)

  const met = await $.tool.call({ tool: TOOL, action: 'done', ids: [1] })
  expect(String(met.result).endsWith(SAY_MET)).toBe(true)
})

test('move reorganises the tree without renumbering', async ($, on) => {
  engine(on)
  await start($)
  await seed($)

  const moved = await $.tool.call({ tool: TOOL, action: 'move', ids: [3], parent: 1, before: 2 })
  expect(String(moved.result).split('\n').slice(2, 4)).toEqual([
    '- [ ] #1 Ship the text column in the release',
    '  - [ ] #3 Land the change PR ← next',
  ])

  const loop = await $.tool.call({ tool: TOOL, action: 'move', ids: [2], parent: 4 })
  expect(String(loop.result).split('\n')[0]).toBe('#2 can\'t move under itself or one of its own blockers.')
})

test('the title shows the goal state, and no goal says so', async ($, on) => {
  engine(on)
  on('classic.UserPromptSubmit', () => ({}))
  await start($)

  const none = await $.classic.UserPromptSubmit({ prompt: 'hi', session_title: 'Fix the login' })
  expect(none.sessionTitle).toBe('(no goal) Fix the login')

  await seed($)
  const open = await $.classic.UserPromptSubmit({ prompt: 'hi', session_title: '(no goal) Fix the login' })
  expect(open.sessionTitle).toBe('(5) Fix the login')

  await $.tool.call({ tool: TOOL, action: 'drop', ids: [2, 3] })
  await $.tool.call({ tool: TOOL, action: 'done', ids: [1] })
  const met = await $.classic.UserPromptSubmit({ prompt: 'hi', session_title: '(5) Fix the login' })
  expect(met.sessionTitle).toBe('(done) Fix the login')

  const untitled = await $.classic.UserPromptSubmit({ prompt: 'hi' })
  expect(untitled.sessionTitle).toBeUndefined()
})

test('stopping with the goal open is sent back once', async ($, on) => {
  engine(on)
  on('classic.Stop', () => ({}))
  await start($)

  const bare = await $.classic.Stop({ stop_hook_active: false })
  expect(bare.block?.startsWith('This session has no goal set.')).toBe(true)

  await seed($)
  const first = await $.classic.Stop({ stop_hook_active: false })
  expect(first.block?.startsWith(
    "The goal isn't met yet: #1 Ship the text column in the release. The next step is #4 Write the migration.",
  )).toBe(true)

  await $.tool.call({ tool: TOOL, action: 'done', ids: [4, 5] })
  await $.tool.call({ tool: TOOL, action: 'drop', ids: [2, 3] })
  const last = await $.classic.Stop({ stop_hook_active: false })
  expect(last.block?.startsWith(
    "The goal isn't met yet: #1 Ship the text column in the release. The next step is the goal itself.",
  )).toBe(true)

  const again = await $.classic.Stop({ stop_hook_active: true })
  expect(again.block).toBeUndefined()

  await $.tool.call({ tool: TOOL, action: 'drop', ids: [2, 3] })
  await $.tool.call({ tool: TOOL, action: 'done', ids: [1] })
  const met = await $.classic.Stop({ stop_hook_active: false })
  expect(met.block).toBeUndefined()
})

test('the open tree rides along with the next prompt', async ($, on) => {
  engine(on)
  await start($)
  const bare = await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' } })
  expect(bare.context).toEqual(['Session goal: none set.'])

  await $.tool.call({ tool: TOOL, action: 'set', text: 'Ship it' })
  const sent = await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' } })
  expect(sent.context).toEqual([`Session goal: 1 open, next #1.\n${LEGEND}\n- [ ] #1 Ship it ← next`])
})

test('the footer button shows the goal state', async ($, on) => {
  engine(on)
  // Stands for the engine's own mode labels beneath the plugin.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text dimColor>focus</Text>
  })
  await start($)
  const mount = (surface: 'terminal' | 'desktop') =>
    $.ui.mount({ plugin: 'goalie', component: 'SessionMode', props: { modes: ['focus'] }, surface })

  const before = await mount('desktop')
  expect((await before.find({ type: 'Button', key: 'goal' }))?.text).toBe('goalie (none)')
  await before.unmount()

  await seed($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await mount(surface)
    expect((await ui.find({ type: 'Button', key: 'goal' }))?.text).toBe('goalie (5)')
    expect((await ui.find({ type: 'Text', text: /focus/ }))?.text).toBe('focus')
    await ui.unmount()
  }
})

test('the pane draws the tree, and ticking a leaf moves next on', async ($, on) => {
  engine(on)
  await start($)
  await seed($)

  for (const surface of ['terminal', 'desktop'] as const) {
    await $.tool.call({ tool: TOOL, action: 'reopen', ids: [4] })
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /open$/ }))?.text).toBe('5 open')

    // #2 has open steps beneath it, so its box does nothing.
    await ui.press({ key: 'tick-2' })
    expect((await ui.find({ type: 'Button', key: 'tick-2' }))?.text).toBe('[ ]')

    await ui.press({ key: 'tick-4' })
    expect((await ui.find({ type: 'Button', key: 'tick-4' }))?.text).toBe('[x]')
    expect((await ui.find({ type: 'Text', text: /open$/ }))?.text).toBe('4 open')
    await ui.unmount()
  }
})

test('chat adds the step after the draft and never sends it', async ($, on) => {
  engine(on)
  const filled: string[] = []
  let draft = 'look at'
  on('prompt.read', () => ({ value: { text: draft, cursor: draft.length } }))
  on('prompt.fill', (_, e) => {
    filled.push(e.text)
    draft += e.text

    return { isFilled: true }
  })
  await start($)
  await seed($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'chat-4' })
  expect(filled).toEqual([' step #4 Write the migration'])
  await ui.unmount()
})

test('session forks a session titled with the step and marks it handed off', async ($, on) => {
  engine(on)
  const calls: Record<string, unknown>[] = []
  on('tool.call', { tool: 'mcp__ccd_session__start_session' }, (_, e) => {
    calls.push(e as unknown as Record<string, unknown>)

    return { result: 'started' }
  })
  await start($)
  await seed($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'session-4' })
  expect(calls[0]?.title).toBe('#4 Write the migration')
  expect(calls[0]?.context).toBe('fork')
  expect((await ui.find({ type: 'Text', text: /→ session/ }))?.text).toBe('→ session')
  await ui.unmount()
})

test('a fork rebuilds its tree from the transcript it copied', async ($, on) => {
  engine(on)
  const rows: SessionMessage[] = [
    {
      role: 'assistant',
      text: '',
      toolUses: [
        {
          tool_use_id: 'u1',
          tool: TOOL,
          input: { action: 'add' },
          text: 'Session goal: 1 open, next #1.\n- [ ] #1 Old',
        },
      ],
    },
    {
      role: 'user',
      text: [
        'carry on',
        '',
        'Session goal: 2 open, next #3.',
        '- [ ] #1 Ship it',
        '  - [x] #2 Migrate',
        '  - [ ] #3 Push ← next',
      ].join('\n'),
      toolUses: [],
    },
  ]
  on('session.messages', () => ({ value: rows }))
  await start($)

  const added = await $.tool.call({ tool: TOOL, action: 'add', parent: 3, items: ['Wait for CI'] })
  expect(added.result).toBe(
    [
      'Session goal: 3 open, next #4.',
      LEGEND,
      '- [ ] #1 Ship it',
      '  - [x] #2 Migrate',
      '  - [ ] #3 Push',
      '    - [ ] #4 Wait for CI ← next',
    ].join('\n'),
  )
})

test('a summary with the legend reads back to the same tree', async ($, on) => {
  engine(on)
  await start($)
  await seed($)
  const listed = await $.tool.call({ tool: TOOL, action: 'list' })
  const steps = parseSummary(String(listed.result))
  expect(steps?.map(step => [step.id, step.parent])).toEqual([[1, null], [2, 1], [4, 2], [5, 2], [3, 1]])
})

test('/goalie prints the tree', async ($, on) => {
  engine(on)
  await start($)
  await seed($)
  const listed = await $.tool.call({ tool: TOOL, action: 'list' })
  const ran = await $.command.run({
    command: 'goalie',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(ran.text).toBe(listed.result)
})
