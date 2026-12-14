import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionMessage } from 'claude-code'

import type { GoalTree, Step, StepStatus } from '../types'

const PANE = 'goalie'
const TOOL = 'goalie'
const TOOL_NAME = 'mcp__goalie__goalie'

// Change the tag when a Step's fields change: it declines what an earlier
// version stored, which outlives a reload.
const EMPTY: GoalTree = { nextId: 1, steps: [] }
const tree = atom({ plugin: 'goalie', key: 'tree' } as const, EMPTY, {
  shape: 'tree-1',
})

// The standing instruction, in the system prompt. It never mentions the goal
// itself so the text stays the same all session and the prompt cache holds; the
// live tree rides on each prompt instead (see prompt.submit).
const INSTRUCTION = `# Session goal

This session keeps one goal, and the tree of steps that block it, with the \`${TOOL_NAME}\` tool. The person sees it in a pane beside the chat. The goal is what the session is for: everything you do serves it, and answering a question along the way doesn't finish it.

- Set the goal (set) as soon as the person's ask makes it clear: the outcome they're after, not the first task toward it ("Ship the varchar→text change in next week's release", not "Write the migration"). Ask what the thing they asked for is for: a to-do written, a link made or a page fixed is usually a step toward something real happening ("the launch announcement is published, with a signup link that works"), and that something is the goal.
- Whenever you set or reword the goal, tell the person in a line, in your own words: the goal you've set, and what will be true when it's met. That's their chance to say you've misread them, so don't skip it, and don't just echo their words back. Then add what blocks it (add, with parent): the steps that have to be done before it can be, siblings in the order they'll be worked.
- The goal is the permission for its steps: once the person has set or agreed a goal, don't ask before each step that makes it up ("want me to push now?" when pushing is the goal). Still ask before anything outside the goal, anything destructive, and any decision that's really theirs to make.
- The tree is worked depth first: the next step is the first open step, down the first open branch, with no open blockers. The tree's summary marks it "← next". When a step is finished, mark it done and go straight on to the next one; don't wait to be asked what's next.
- When the person asks a side question or adds a condition ("push it, but make sure it won't error on the production database"), answer it, then come back to the goal. If the answer clears the condition, carry on with the step it was holding up.
- Keep the tree true: add steps as they turn up, reword them (edit), move them when the shape changes (move), including out from under a step they turn out not to block, drop what's moot. A step that depends on two branches is a sign the tree wants reorganising, or a step of its own that waits for both.
- No goal set: if the person's ask gives one, set it; if it doesn't, tell them the session has no goal, in a line. Two competing goals: tell them, and suggest forking a session for one.
- The person can tick, drop or hand off steps in the pane. The current tree is attached to each of their messages: treat it as the truth over your memory of it.
- Ending a turn while the goal is open: say where it stands, name the next step and what's stopping you doing it now. "Nothing" means do it now instead of ending.`

const describe = (step: Step): string => `#${step.id} ${step.text}`

// A goal set on a misreading gets worked, and closed, on that misreading: a
// session asked to get a launch announcement published set "draft the
// announcement", ticked it off once the draft was written, then went down a
// rabbit hole rebuilding the signup page with no goal above it. Saying the goal back to the person
// is their one chance to catch that, so the tool asks for it each time the goal
// is set, reworded or closed, rather than leaving it to the instruction alone.
export const SAY_GOAL =
  'Now tell the person, in a line of your own words, the goal you\'ve set and what will be true when it\'s met, so they can say if you\'ve misread them. If it\'s a deliverable (a to-do, a link, a fix) rather than the outcome it serves, set the outcome instead.'
export const SAY_MET =
  'Before you report it met, check the outcome is real against what the person asked for (posted, shipped, merged: not just written or ready), and tell them what shows it. If it isn\'t, reopen it.'

const prompts = (input: ToolInput, outcome: Outcome): string[] => {
  const root = rootOf(outcome.value)
  if (root === undefined || outcome.problems.length > 0) {
    return []
  }
  const touchesRoot = (input.ids ?? []).includes(root.id)
  if (input.action === 'set' || (input.action === 'edit' && touchesRoot)) {
    return ['', SAY_GOAL]
  }
  if (input.action === 'done' && touchesRoot && root.status === 'done') {
    return ['', SAY_MET]
  }

  return []
}

const HEADER = 'Session goal:'

// The one place the blocker rule is stated. An indented list reads as subtasks
// that roll up when done, so this rides beside every tree Claude reads, to
// say it reads the other way.
export const LEGEND =
  'Each step is blocked by the steps indented under that step. Closing every blocking step frees the step above to be worked on; the step above stays open until checked and done.'

const rootOf = (value: GoalTree): Step | undefined =>
  value.steps.find(step => step.parent === null)

const childrenOf = (value: GoalTree, id: number): Step[] =>
  value.steps.filter(step => step.parent === id)

// The step to work on: depth first, down the first open branch to the first
// open step with no open blockers. That's the leaf the person means by
// "go all the way down the first branch, finish it, then ladder up".
export const nextStep = (value: GoalTree): Step | undefined => {
  const walk = (step: Step): Step | undefined => {
    if (step.status !== 'open') {
      return undefined
    }
    for (const child of childrenOf(value, step.id)) {
      const found = walk(child)
      if (found !== undefined) {
        return found
      }
    }

    return step
  }
  const root = rootOf(value)

  return root === undefined ? undefined : walk(root)
}

const openCount = (value: GoalTree): number =>
  value.steps.filter(step => step.status === 'open').length

const MARK: Record<StepStatus, string> = { open: ' ', done: 'x', dropped: '-' }

// What the model reads: the tree as indented checkboxes, the next step marked.
// A closed step's own steps are left out, as they're settled, so a long session
// doesn't grow the attachment without end.
export const summarise = (value: GoalTree): string => {
  const root = rootOf(value)
  if (root === undefined) {
    return `${HEADER} none set.`
  }
  if (root.status !== 'open') {
    return `${HEADER} ${root.status} (${describe(root)}).`
  }
  const next = nextStep(value)
  const lines: string[] = []
  const walk = (step: Step, depth: number) => {
    const marker = step.id === next?.id ? ' ← next' : ''
    lines.push(`${'  '.repeat(depth)}- [${MARK[step.status]}] ${describe(step)}${marker}`)
    if (step.status !== 'open') {
      return
    }
    for (const child of childrenOf(value, step.id)) {
      walk(child, depth + 1)
    }
  }
  walk(root, 0)
  const head = `${HEADER} ${openCount(value)} open, next ${next === undefined ? 'none' : `#${next.id}`}.`

  return [head, LEGEND, ...lines].join('\n')
}

const STATUS_OF: Record<string, StepStatus> = { ' ': 'open', x: 'done', '-': 'dropped' }

// Reads the tree back out of the newest summary in a text, the inverse of
// summarise: null when the text holds none. A fork starts with no state and a
// new session id, so the summaries its copied transcript carries are the only
// record of the goal it forked from. A closed goal's summary names no tree, so
// it reads back as no goal.
export const parseSummary = (text: string): Step[] | null => {
  const at = text.lastIndexOf(HEADER)
  if (at === -1) {
    return null
  }
  // The legend line sits between the header and the tree; older summaries
  // have none.
  const lines = text.slice(at).split('\n').slice(1).filter(line => line !== LEGEND)
  const steps: Step[] = []
  // The step last seen at each depth: a line's parent is the one a level up.
  const atDepth: number[] = []
  for (const line of lines) {
    const match = /^( *)- \[([ x-])\] #(\d+) (.*?)(?: ← next)?$/.exec(line)
    if (match === null) {
      break
    }
    const depth = (match[1] ?? '').length / 2
    const id = Number(match[3])
    const parent = depth === 0 ? null : atDepth[depth - 1]
    if (parent === undefined) {
      break
    }
    atDepth[depth] = id
    atDepth.length = depth + 1
    steps.push({ id, text: match[4] ?? '', status: STATUS_OF[match[2] ?? ' '] ?? 'open', parent })
  }

  return steps
}

// The newest tree in the transcript, from the person's messages (the tree
// prompt.submit attached) and the goal tool's results; Claude's own replies are
// skipped, as they may quote an older tree. nextId clears every number any
// summary used, so a restored tree never reuses one.
export const restoreFromHistory = (
  messages: readonly SessionMessage[],
): GoalTree | null => {
  let latest: Step[] | null = null
  let maxId = 0
  const take = (text: string) => {
    const steps = parseSummary(text)
    if (steps === null) {
      return
    }
    latest = steps
    for (const step of steps) {
      maxId = Math.max(maxId, step.id)
    }
  }
  for (const message of messages) {
    if (message.role === 'user') {
      take(message.text)
    }
    for (const use of message.toolUses) {
      if (use.tool === TOOL_NAME && use.text !== undefined) {
        take(use.text)
      }
    }
  }
  if (latest === null) {
    return null
  }

  return { nextId: maxId + 1, steps: latest }
}

// An edit to the tree and what it refused, so the tool can say why a step
// didn't change instead of answering as if it had.
type Outcome = { value: GoalTree; problems: string[] }
type Op = (value: GoalTree) => Outcome

// Every write goes through here so the store copy follows the session's state:
// $.state is the session's alone, and the store copy is what a resumed session
// starts again from.
const change = async ($: EngineInterface, op: Op): Promise<Outcome> => {
  let problems: string[] = []
  const next = await update($, tree, value => {
    const outcome = op(value ?? EMPTY)
    problems = outcome.problems

    return outcome.value
  })
  await $.store.set(`tree:${await $.session.id()}`, next)

  return { value: next, problems }
}

// Setting a goal while one is open would throw its tree away, which Claude
// could do by mistake when the conversation drifts; so it takes replace to say
// that's meant. Numbers carry on from the old tree, never reused.
export const setGoal =
  (text: string, replace: boolean): Op =>
  value => {
    const trimmed = text.trim()
    const root = rootOf(value)
    if (trimmed === '') {
      return { value, problems: ['set needs the goal as text.'] }
    }
    if (root !== undefined && root.status === 'open' && !replace) {
      return {
        value,
        problems: [
          `A goal is already open (${describe(root)}). Pass replace: true to set a new one in its place, or edit it to reword it.`,
        ],
      }
    }

    return {
      value: {
        nextId: value.nextId + 1,
        steps: [{ id: value.nextId, text: trimmed, status: 'open', parent: null }],
      },
      problems: [],
    }
  }

export const addSteps =
  (texts: readonly string[], parent: number | undefined): Op =>
  value => {
    const root = rootOf(value)
    if (root === undefined) {
      return { value, problems: ['There is no goal yet: set one before adding steps.'] }
    }
    const under = parent ?? root.id
    if (!value.steps.some(step => step.id === under)) {
      return { value, problems: [`No step #${under} to add under.`] }
    }
    const fresh = texts
      .map(text => text.trim())
      .filter(text => text !== '')
      .map((text, i) => ({
        id: value.nextId + i,
        text,
        status: 'open' as const,
        parent: under,
      }))

    return {
      value: { nextId: value.nextId + fresh.length, steps: [...value.steps, ...fresh] },
      problems: [],
    }
  }

// Edit rewrites steps in place: ids[i] takes texts[i], keeping its number,
// status and place, so a reworded step isn't dropped and added again under a
// new number. An id with no text, a blank text or an unknown id changes nothing.
export const editSteps =
  (ids: readonly number[], texts: readonly string[]): Op =>
  value => ({
    value: {
      ...value,
      steps: value.steps.map(step => {
        const at = ids.indexOf(step.id)
        const text = at === -1 ? undefined : texts[at]?.trim()
        if (text === undefined || text === '') {
          return step
        }

        return { ...step, text }
      }),
    },
    problems: [],
  })

const descendantsOf = (value: GoalTree, id: number): number[] =>
  childrenOf(value, id).flatMap(child => [child.id, ...descendantsOf(value, child.id)])

const ancestorsOf = (value: GoalTree, id: number): number[] => {
  const step = value.steps.find(each => each.id === id)
  if (step === undefined || step.parent === null) {
    return []
  }

  return [step.parent, ...ancestorsOf(value, step.parent)]
}

// done refuses a step with open blockers. drop takes its open blockers with it,
// as they only served it. reopen reopens the steps above too, since a step
// isn't done while one of its blockers is open.
export const setStatus =
  (ids: readonly number[], status: StepStatus): Op =>
  value => {
    const problems: string[] = []
    const targets = new Set<number>()
    for (const id of ids) {
      if (!value.steps.some(step => step.id === id)) {
        problems.push(`No step #${id}.`)
        continue
      }
      if (status === 'done') {
        const open = descendantsOf(value, id).filter(each =>
          value.steps.some(step => step.id === each && step.status === 'open'),
        )
        if (open.length > 0) {
          problems.push(
            `#${id} is still blocked by ${open.map(each => `#${each}`).join(', ')}: close or drop those first.`,
          )
          continue
        }
        targets.add(id)
      } else if (status === 'dropped') {
        targets.add(id)
        for (const each of descendantsOf(value, id)) {
          targets.add(each)
        }
      } else {
        targets.add(id)
        for (const each of ancestorsOf(value, id)) {
          targets.add(each)
        }
      }
    }

    return {
      value: {
        ...value,
        steps: value.steps.map(step => {
          if (!targets.has(step.id)) {
            return step
          }
          // A drop only closes what's still open: a finished step stays done.
          if (status === 'dropped' && step.status === 'done') {
            return step
          }

          return { ...step, status }
        }),
      },
      problems,
    }
  }

// Move puts steps under a new parent, last among its steps, or just before the
// step named by before when that's one of them: how the tree is reorganised
// when its shape turns out wrong, without renumbering anything.
export const moveSteps =
  (ids: readonly number[], parent: number | undefined, before: number | undefined): Op =>
  value => {
    const problems: string[] = []
    const root = rootOf(value)
    const under = parent ?? root?.id
    if (under === undefined || !value.steps.some(step => step.id === under)) {
      return { value, problems: [`No step #${parent ?? '?'} to move under.`] }
    }
    let steps = value.steps
    for (const id of ids) {
      const step = steps.find(each => each.id === id)
      if (step === undefined) {
        problems.push(`No step #${id}.`)
        continue
      }
      if (step.parent === null) {
        problems.push(`#${id} is the goal itself and can't move.`)
        continue
      }
      if (id === under || descendantsOf({ ...value, steps }, id).includes(under)) {
        problems.push(`#${id} can't move under itself or one of its own blockers.`)
        continue
      }
      const moved = { ...step, parent: under }
      const rest = steps.filter(each => each.id !== id)
      const at = before === undefined
        ? -1
        : rest.findIndex(each => each.id === before && each.parent === under)
      steps = at === -1 ? [...rest, moved] : [...rest.slice(0, at), moved, ...rest.slice(at)]
    }

    return { value: { ...value, steps }, problems }
  }

// A mark this mod put at the head of the title, so it is replaced rather than
// stacked: "(2) (3) Fix it", "(done) (2) Fix it".
const COUNT_PREFIX = /^\((\d+|done|no goal)\) /

// The title with the goal's state in front: the open step count while it's
// open, "(done)" once it's met, "(no goal)" when there's none (or it was
// dropped), so the sidebar shows at a glance a session with nothing to steer by.
export const withCount = (title: string, value: GoalTree): string => {
  const bare = title.replace(COUNT_PREFIX, '')
  const root = rootOf(value)
  if (root === undefined || root.status === 'dropped') {
    return `(no goal) ${bare}`
  }

  return root.status === 'done' ? `(done) ${bare}` : `(${openCount(value)}) ${bare}`
}

// The footer button's count: open steps, "done" once the goal's met, "none"
// when there isn't one.
const footerLabel = (value: GoalTree): string => {
  const root = rootOf(value)
  if (root === undefined || root.status === 'dropped') {
    return 'none'
  }

  return root.status === 'done' ? 'done' : String(openCount(value))
}

// The box cycles to do, done, punted, and back to to do.
const NEXT_STATUS: Record<StepStatus, StepStatus> = {
  open: 'done',
  done: 'dropped',
  dropped: 'open',
}

// Whether the main loop has a turn running, kept by turn.start and
// turn.complete. A reload mid-turn starts it false, which only means one press
// sends straight away instead of filling the prompt.
let isWorking = false

// $.prompt.submit resolves once its turn starts: at once while idle, but pressed
// mid-turn it waits out the press's 10s budget and the press is skipped. So
// mid-turn the text goes into the prompt box instead, for the person to send.
const send = async ($: EngineInterface, text: string) => {
  if (isWorking) {
    await $.prompt.fill({ text, mode: 'replace' })

    return
  }
  await $.prompt.submit({ text, asUser: true })
}

const carryOn = ($: EngineInterface) =>
  send($, 'Carry on toward the goal: pick up the next step.')

// The chat button puts the step in the prompt box for the person to word around
// or send, never sending it: after any draft already there, so nothing typed is
// lost.
const toChat = async ($: EngineInterface, step: Step) => {
  const box = await $.prompt.read()
  const gap = box.text === '' || /\s$/.test(box.text) ? '' : ' '
  await $.prompt.fill({ text: `${gap}step ${describe(step)}`, mode: 'append' })
}

// The session title: "#3 Write the migration", Markdown marks taken out as the
// sidebar shows it plain, cut to the app's 60-character limit.
export const sessionTitle = (step: Step): string => {
  const title = describe({ ...step, text: step.text.replace(/[`*_~]/g, '') })

  return title.length < 60 ? title : `${title.slice(0, 58)}…`
}

const BRIEF = (step: Step) =>
  `Work on step ${describe(step)} of this conversation's goal. This session was started from the goal pane to take that one step: make it this session's goal (set), with its own blockers beneath it. The rest of the tree stays with the session it was forked from.`

// The session button forks this conversation into a new desktop session for
// one step. A mod has no call of its own that starts one, so it calls the
// app's start_session tool directly, as Claude would; the press is the person's
// ask, carried as consent. Where that tool is missing or refuses (outside the
// desktop app, or the app declines a call not made in a turn) it asks Claude
// in the chat to start it instead. It runs unawaited by the press, whose 10s
// budget a session's start can outlast.
const toSession = async ($: EngineInterface, step: Step) => {
  const title = sessionTitle(step)
  try {
    const ran = await $.tool.call({
      tool: 'mcp__ccd_session__start_session',
      initiation: 'user_asked',
      context: 'fork',
      title,
      prompt: BRIEF(step),
      consent: `The user pressed "session" on step ${describe(step)} to start a session for it`,
    } as never)
    if ('deny' in ran && ran.deny !== undefined) {
      throw new Error(ran.deny)
    }
    if (ran.isError) {
      throw new Error(ran.text ?? 'start_session failed')
    }
  } catch {
    await send($, `Start a session for step ${describe(step)}: fork this conversation and title it "${title}".`)
  }
  await change($, value => ({
    value: {
      ...value,
      steps: value.steps.map(each =>
        each.id === step.id ? { ...each, isHandedOff: true } : each,
      ),
    },
    problems: [],
  }))
}

// What Claude is told when it stops with the goal still open. The rule and the
// instruction already say to carry on, and it still stops after answering the
// last question as though that was the job; this catches it at the moment it
// does, once per turn. It's a check, not a gate: when it really does need the
// person, it says so and stops.
export const nudge = (value: GoalTree): string | undefined => {
  const root = rootOf(value)
  if (root === undefined || root.status === 'dropped') {
    return "This session has no goal set. If the person's ask gives one, set it with the goal tool and work toward it; if it doesn't, tell them in a line that there's no goal, then stop."
  }
  if (root.status !== 'open') {
    return undefined
  }
  const next = nextStep(value)
  const step = next === undefined
    ? ''
    : next.id === root.id
      ? ' The next step is the goal itself.'
      : ` The next step is ${describe(next)}.`

  return `The goal isn't met yet: ${describe(root)}.${step} Finishing what you were just doing, or answering the person's last question, doesn't finish the goal. If you can take the next step now, take it: a condition the person set that you've now cleared is their go-ahead. Stop only if you need the person: a decision only they can make, something outside the goal that needs their OK, or a block you can't get past. Then end by saying where the goal stands, the next step, and what you need from them.`
}

// The footer button and /goalie both show the pane if it's closed and close it if
// it's showing. Open but behind another pane's tab (other mods share the
// side panel) it is brought to the front instead: opening an open id only
// retitles it, so it is closed and opened again, which seats it as the front tab.
const toggle = async ($: EngineInterface) => {
  const panes = await $.ui.panes()
  const pane = panes.find(each => each.id === PANE)
  if (pane && pane.isShown) {
    await $.ui.close({ id: PANE })

    return false
  }
  if (pane) {
    await $.ui.close({ id: PANE })
  }
  await $.ui.open({ id: PANE, title: 'Goalie' })

  return true
}

type ToolInput = {
  action: 'set' | 'add' | 'edit' | 'done' | 'drop' | 'reopen' | 'move' | 'list'
  text?: string
  replace?: boolean
  items?: string[]
  ids?: number[]
  parent?: number
  before?: number
}

const DESCRIPTION =
  "Keep this session's goal and the tree of steps that block it: each step's children are its blockers, steps that have to be done before it can be. set: the goal (text; replace: true to swap out an open one). add: blockers (items) of a step (parent, default the goal). edit: reword steps by number (ids, with items holding each one's new text in the same order). done / drop / reopen: change steps by number (ids); done refuses a step with open blockers, drop closes its blockers too, reopen reopens the steps it blocks. move: put steps (ids) under parent, before a sibling (before) or last. list: show it. Every call answers with the whole tree, the next step marked."

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: TOOL,
      // Not deferred: the instruction tells Claude to reach for it unprompted,
      // which it won't do for a tool hidden behind ToolSearch.
      isDeferred: false,
      description: DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['set', 'add', 'edit', 'done', 'drop', 'reopen', 'move', 'list'],
          },
          text: { type: 'string', description: 'For set: the goal, as the outcome the person is after.' },
          replace: { type: 'boolean', description: 'For set: true to replace a goal that is still open.' },
          items: {
            type: 'array',
            items: { type: 'string' },
            description: 'For add: one entry per step. For edit: the new text of each step in ids, in the same order.',
          },
          ids: {
            type: 'array',
            items: { type: 'number' },
            description: 'For edit, done, drop, reopen and move: the step numbers.',
          },
          parent: {
            type: 'number',
            description: 'For add and move: the step the new or moved steps block. Default: the goal.',
          },
          before: {
            type: 'number',
            description: 'For move: a step under parent to put them just before. Default: last.',
          },
        },
        required: ['action'],
      },
    })
    // Claude Code's own /goal takes that name, so the mod's is /goalie.
    await $.command.register({
      name: 'goalie',
      description: "Show this session's goal tree",
    })

    // A resumed session starts with empty state: pick the tree up from the
    // store. A fork has a new id and so no store copy either: rebuild its tree
    // from the summaries in the transcript it copied.
    const current = await read($, tree)
    if (current.steps.length === 0) {
      const saved = (await $.store.get(`tree:${await $.session.id()}`)) as
        | GoalTree
        | undefined
      if (saved && Array.isArray(saved.steps) && typeof saved.nextId === 'number') {
        await update($, tree, () => saved)
      } else {
        const restored = restoreFromHistory(await $.session.messages())
        if (restored !== null && restored.steps.length > 0) {
          await change($, () => ({ value: restored, problems: [] }))
        }
      }
    }

    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      isWorking = true
    }

    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      isWorking = false
    }

    return next(e)
  })

  on('command.run', { command: 'goalie' }, async $ => ({
    text: summarise(await read($, tree)),
  }))

  on('tool.call', { tool: TOOL_NAME }, async ($, e) => {
    const input = e as unknown as ToolInput
    const ids = input.ids ?? []
    let outcome: Outcome
    if (input.action === 'set') {
      outcome = await change($, setGoal(input.text ?? '', input.replace === true))
    } else if (input.action === 'add') {
      outcome = await change($, addSteps(input.items ?? [], input.parent))
    } else if (input.action === 'edit') {
      outcome = await change($, editSteps(ids, input.items ?? []))
    } else if (input.action === 'done') {
      outcome = await change($, setStatus(ids, 'done'))
    } else if (input.action === 'drop') {
      outcome = await change($, setStatus(ids, 'dropped'))
    } else if (input.action === 'reopen') {
      outcome = await change($, setStatus(ids, 'open'))
    } else if (input.action === 'move') {
      outcome = await change($, moveSteps(ids, input.parent, input.before))
    } else {
      outcome = { value: await read($, tree), problems: [] }
    }
    return { result: [...outcome.problems, summarise(outcome.value), ...prompts(input, outcome)].join('\n') }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)

    return {
      ...composed,
      sections: [
        ...composed.sections,
        { id: 'goalie:instruction', text: INSTRUCTION, scope: 'session' },
      ],
    }
  })

  // The live tree goes beside each prompt the person sends, so Claude sees the
  // pane's ticks and drops and still knows the goal after a compaction. With no
  // goal it says so, as that's the thing the person most needs Claude to notice.
  on('prompt.submit', async ($, e, next) => {
    if (e.command) {
      return next(e)
    }
    const value = await read($, tree)

    return next({ ...e, context: [...(e.context ?? []), summarise(value)] })
  })

  // The session's title leads with the goal's state, "(3) Fix the login flow",
  // so the sidebar shows at a glance which sessions have work left, and which
  // have no goal at all, without opening each. The title can only be set where
  // a prompt is submitted (the settings hooks' UserPromptSubmit), so it lags by
  // a turn. A session with no title yet is left alone, as a title of the count
  // alone would stand in for its real one.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const result = await next(e)
    const title = e.session_title
    if (title === undefined || title.trim() === '') {
      return result
    }
    const counted = withCount(title, await read($, tree))
    if (counted === title) {
      return result
    }

    return { ...result, sessionTitle: counted }
  })

  // Claude stopping with the goal open is sent back once to check itself
  // against the goal (see nudge). stop_hook_active says this stop already
  // follows a block, so the second stop always goes through and the check can't
  // loop. Work running in the background will wake the session itself, so a
  // stop to wait for it is left alone.
  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    if (result.block !== undefined || e.stop_hook_active) {
      return result
    }
    if ((e.background_tasks?.length ?? 0) > 0) {
      return result
    }
    const reason = nudge(await read($, tree))
    if (reason === undefined) {
      return result
    }

    return { ...result, block: reason }
  })

  // Nothing is drawn above the prompt: that vertical space is precious. The one
  // way in is a dim button among the mode labels at the right of the prompt
  // footer, a row the screen has anyway. The left-hand hint line (PromptHint)
  // would suit better, but the desktop app never draws it. Other mods put
  // buttons in this slot too, so this hands the slot on (next) and adds to
  // what comes back rather than replacing it.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const { Box, Button } = $.ui.resolve(e)
    const value = await read($, tree)
    const below = await next(e)

    return (
      <Box key="goal-mode" flexDirection="row" gap={1}>
        {below}
        <Button key="goal" plain dimColor onPress={() => toggle($)}>
          goalie ({footerLabel(value)})
        </Button>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    const value = await read($, tree)
    const root = rootOf(value)
    const next = nextStep(value)

    // The tree drawn as it's worked: each step indented under the one it
    // blocks. The box cycles [ ] to do, [x] done (greyed), [-] punted (greyed
    // and struck through); a step with open blockers can't be ticked done,
    // so its box does nothing until they're closed. The text is Markdown, as
    // Claude words steps with `code` and **bold** in them.
    const row = (step: Step, depth: number): unknown[] => {
      const isOpen = step.status === 'open'
      const isGoal = step.parent === null
      const mark = `[${MARK[step.status]}]`
      const text = step.status === 'dropped' ? `~~${step.text}~~` : step.text

      return [
        <Box key={`row-${step.id}`} flexDirection="row" gap={1} marginBottom={1} marginLeft={depth * 2}>
          <Button
            key={`tick-${step.id}`}
            plain
            label={mark}
            onPress={() => change($, setStatus([step.id], NEXT_STATUS[step.status]))}
          />
          <Text dimColor>#{step.id}</Text>
          <Box flexGrow={1} flexShrink={1}>
            <Markdown key={`text-${step.id}`} text={isGoal ? `**${text}**` : text} dimColor={!isOpen} />
          </Box>
          {step.id === next?.id && <Text bold>← next</Text>}
          {isOpen && step.isHandedOff && <Text dimColor>→ session</Text>}
          {isOpen && !isGoal && (
            <Button key={`chat-${step.id}`} plain label="chat" onPress={() => toChat($, step)} />
          )}
          {isOpen && !isGoal && (
            <Button key={`session-${step.id}`} plain label="session" onPress={() => {
              void toSession($, step)
            }} />
          )}
          {isOpen && !isGoal && (
            <Button key={`drop-${step.id}`} plain dimColor label="drop" onPress={() =>
              change($, setStatus([step.id], 'dropped'))
            } />
          )}
        </Box>,
        ...childrenOf(value, step.id).flatMap(child => row(child, depth + 1)),
      ]
    }

    if (root === undefined) {
      return (
        <Box flexDirection="column">
          <Text dimColor>No goal yet. Claude sets one from what you're after; until then the session has nothing to steer by.</Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between" marginBottom={1}>
          <Text bold>
            {root.status === 'open'
              ? `${openCount(value)} open`
              : root.status === 'done'
                ? 'Goal met'
                : 'Goal dropped'}
          </Text>
          {/* A press to carry on, so a finished turn doesn't strand the rest of the tree. */}
          {root.status === 'open' && (
            <Button key="carry-on" variant="primary" label="Carry on" onPress={() => carryOn($)} />
          )}
        </Box>
        {row(root, 0)}
      </Box>
    )
  })
}
