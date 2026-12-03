export type HstackCheck = {
  name: string
  state: 'pending' | 'running' | 'passed' | 'failed' | 'known'
  /** `e2e` for a Playwright suite, whose tests are drawn as a journey. */
  kind?: string
  /** The command behind the check, as a person would type it. */
  command?: string
  /** Where it runs, when that is not the repository's top level. */
  cwd?: string
  ms?: number
  /** The line of its output that says how it went: "1324 passed (1327)". */
  summary?: string
  /** The few lines that say what is wrong; the pane is too narrow for more. */
  problems?: string[]
  /** How many problems were already there before the turn, and are not shown. */
  old?: number
}

export type HstackStep = {
  n: number
  /** The test's own line where there is one, else Playwright's name for it. */
  title: string
  depth: number
  status: 'running' | 'passed' | 'failed'
  error?: string
}

/** What the three-channel fixture recorded about one journey. */
export type HstackProof = {
  api?: {
    calls: number
    serverErrors: number
    asserted: { method: string; expected: number; actual: number | null; url?: string; pattern?: string; ok: boolean }[]
  }
  data?: {
    reads: { method: string; path: string; status: number }[]
    stored: { path: string; status: number; ok: boolean }[]
  }
}

export type HstackTest = {
  id: string
  title: string
  status: 'running' | 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted'
  ms?: number
  error?: string
  /** Absolute path of the screenshot taken as the test ended. */
  screen?: string
  steps: HstackStep[]
  proof?: HstackProof
}

export type HstackJourney = {
  /** The check it belongs to, or `claude` for a run Claude started itself. */
  name: string
  total: number
  done: number
  tests: HstackTest[]
}

export type HstackLive = HstackJourney & {
  at: string
  /** The turn it ran in, so the pane knows whether it is this turn's. */
  turn?: number
  isRunning?: boolean
}

/** What the gate concluded about showing the change working in a browser. */
export type HstackProofVerdict = {
  state: 'off' | 'not-needed' | 'none' | 'stale' | 'failed' | 'passed'
  where?: string
}

/** What is known about the project before anything has run. */
export type HstackProject = {
  /** Instruction files in force here: the person's own, and each one from the disk's top down. */
  instructions: { label: string; path: string }[]
  checks: string[]
  journeys: { name: string; cwd: string }[]
  map: { installed: boolean; exists: boolean; commitsSince?: number | null }
}

/** Which stages Claude has actually used, and when. */
export type HstackStages = {
  /** Counts prompts: a stage is lit when it was used in the current one. */
  turn: number
  /** Instruction files heard loading in this session, as absolute paths with a label. */
  briefing: { label: string; path: string }[]
  /** The last use of the code map. */
  map?: { what: string; turn: number }
}

export type HstackRun = {
  phase: 'idle' | 'running' | 'done'
  /** `gate` when the end of a turn started it, `manual` when a person did. */
  trigger: 'gate' | 'manual'
  checks: HstackCheck[]
  journeys: HstackJourney[]
  unavailable: { name: string; why: string }[]
  /** Checks CI runs that hstack does not mirror, and the like. */
  notes: string[]
  /** How many files the run was scoped to. */
  changed: number
  /** When it started, ISO. */
  at?: string
  /** The turn it ran in. */
  turn?: number
  proof?: HstackProofVerdict
  /** `proof` when the turn was sent back for a browser run, not a failing check. */
  why?: string
  ok?: boolean
  action?: 'pass' | 'block' | 'release' | 'fail'
  attempt?: number
  maxAttempts?: number
  /** Why nothing ran, when nothing did. */
  reason?: string
  note?: string
  ms?: number
  /** Set when the engine itself could not be started. */
  error?: string
}

declare module 'claude-code' {
  interface PluginState {
    hstack: {
      run: Shaped<HstackRun>
      /** The last Playwright run Claude made itself, outside the engine. */
      live: Shaped<HstackLive | null>
      project: Shaped<HstackProject | null>
      stages: Shaped<HstackStages>
      isPaused: boolean
      isDismissed: boolean
    }
  }
}
