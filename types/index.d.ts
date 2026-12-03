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
  /** The same step as a person would say it: `click "Save"`. Absent where the title already is that. */
  words?: string
  /** Plumbing — a screenshot, cleanup. Not worth a line unless it failed. */
  quiet?: boolean
  /** Absolute path of the film's frame that shows what this step did, where there is a film: for the viewer. */
  frame?: string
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
  /** The code revision it ran against: see HstackStages.rev. */
  rev?: number
  isRunning?: boolean
}

export type HstackStageName = 'context' | 'map' | 'checks' | 'verify'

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
  /**
   * Counts Claude's edits. A check or a journey is lit while it is about the
   * code as it stands — while no edit has been made since it ran.
   */
  rev: number
  /** Counts turns: the map is lit when it was consulted in the current one. */
  turn: number
  /** Claude is running the checks itself right now. */
  isChecking?: boolean
  /**
   * The stage shown in the card: one the person picked, `null` where they
   * closed the card. Absent, the card follows what is happening.
   */
  selected?: HstackStageName | null
  /** The journey whose steps the Verify card shows, by test id, when the person picked one. */
  test?: string
  /** The instruction file open in the Context card's editor, by absolute path. */
  file?: string
  /** Instruction files heard loading in this session, as absolute paths with a label. */
  instructions: { label: string; path: string }[]
  /** The last use of the code map. */
  map?: { what: string; turn: number }
}

/** An instruction file open for editing in the pane. */
export type HstackDoc = {
  path: string
  label: string
  /** The file as it stands on disk, as far as the pane knows: what was read, or what was last saved. */
  text: string
  /** What `$.fs` calls the file's version: a save lands only while the file still stands at it. */
  version?: number
  /** What happened last: saved, or why not. */
  note?: string
  isProblem?: boolean
  /** Too long to edit in a text field: shown the way out instead. */
  isTooLong?: boolean
}

/** How full the context window is, as the status line has it. */
export type HstackUsage = {
  /** 0 to 100. */
  percent: number
  tokens?: number
  /** The window's size, in tokens. */
  window: number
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
  /** The code revision it ran against: see HstackStages.rev. */
  rev?: number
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
      usage: Shaped<HstackUsage | null>
      doc: Shaped<HstackDoc | null>
      isPaused: boolean
      isDismissed: boolean
    }
  }
}
