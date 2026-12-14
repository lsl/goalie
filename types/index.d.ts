// open: still to do. done: finished, by Claude or ticked off by the person.
// dropped: decided not worth doing, or the branch it sat on was dropped.
export type StepStatus = 'open' | 'done' | 'dropped'

// One node of the goal tree. The root, the goal itself, is the one step with
// parent null; every other step blocks its parent: it has to be done before the
// parent can be. Sibling order is the order they're worked in.
//
// isHandedOff: a session was started for it from the pane's session button.
// It stays open, as the work isn't done until that session does it; the mark
// only says it's being worked on elsewhere.
export type Step = {
  id: number
  text: string
  status: StepStatus
  parent: number | null
  isHandedOff?: boolean
}

// nextId is kept apart from the steps so a number is never reused, and "#3" in
// the transcript always means the same step.
export type GoalTree = { nextId: number; steps: Step[] }

declare module 'claude-code' {
  interface PluginState {
    goalie: { tree: Shaped<GoalTree> }
  }
}
