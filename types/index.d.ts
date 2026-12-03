export type HstackCheck = {
  name: string
  state: 'pending' | 'running' | 'passed' | 'failed' | 'known'
  ms?: number
  /** The few lines that say what is wrong; the pane is too narrow for more. */
  problems?: string[]
  /** How many problems were already there before the turn, and are not shown. */
  old?: number
}

export type HstackRun = {
  phase: 'idle' | 'running' | 'done'
  /** `gate` when the end of a turn started it, `manual` when a person did. */
  trigger: 'gate' | 'manual'
  checks: HstackCheck[]
  unavailable: { name: string; why: string }[]
  /** How many files the run was scoped to. */
  changed: number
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
    hstack: { run: Shaped<HstackRun>; isPaused: boolean; isDismissed: boolean }
  }
}
