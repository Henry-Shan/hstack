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

export type HstackStageName = 'context' | 'checks' | 'verify'

/** What the gate concluded about showing the change working in a browser. */
export type HstackProofVerdict = {
  state: 'off' | 'not-needed' | 'none' | 'stale' | 'failed' | 'passed'
  where?: string
}

/** What is known about the project before anything has run. */
export type HstackProject = {
  /**
   * The CLAUDE.md files in force here, outermost first, each a layer: `global`
   * (the person's own), `above` (outside the repository), `repo`, `folder`.
   */
  instructions: { label: string; path: string; layer?: string }[]
  checks: string[]
  journeys: { name: string; cwd: string }[]
  /**
   * Whose call a browser run is: `optional`, the agent's; `required`, the
   * gate's, which then asks for one; `off`, nobody's.
   */
  verify: 'optional' | 'required' | 'off'
  /** What the project says about live context: a budget, where to remind, and the gate. */
  context?: { budget?: number; reminders?: number[]; gate?: 'fit' | 'shrink'; retryOnLimit?: number; finalTurn?: boolean }
}

/** Which stages Claude has actually used, and when. */
export type HstackStages = {
  /**
   * Counts Claude's edits. A check or a journey is lit while it is about the
   * code as it stands — while no edit has been made since it ran.
   */
  rev: number
  /** Claude is running the checks itself right now. */
  isChecking?: boolean
  /**
   * The stage shown in the card: one the person picked, `null` where they
   * closed the card. Absent, the card follows what is happening.
   */
  selected?: HstackStageName | null
  /**
   * Which part of the Context card is shown, where there is more than one:
   * the conversation's turns, the CLAUDE.md layers, or the last request as
   * it was sent. The conversation's own text is another, and is the editor
   * open on its mirror.
   */
  view?: 'turns' | 'layers' | 'sent'
  /** The rows the wheel has asked the open editor to move by, summed: the editor scrolls itself. */
  wheel?: number
  /** How far down its list the card is: the first row shown, of the turns or of the request's items. The card scrolls its lists itself, so that nothing else in the pane moves. */
  at?: number
  /** The journey whose steps the Verify card shows, by test id, when the person picked one. */
  test?: string
  /** The CLAUDE.md layer open in the Context card's editor, by absolute path. */
  file?: string
  /** That file is open in the editor: someone may be typing in it. */
  isEditing?: boolean
  /** Where the editor opens: the start of the first line that begins with this. A turn of the conversation, pressed in the card. */
  seek?: string
  /** Instruction files heard loading in this session, as absolute paths with a label. */
  instructions: { label: string; path: string }[]
}

/** One CLAUDE.md layer as the Context card holds it: read to be read, and to be edited. */
export type HstackDoc = {
  path: string
  label: string
  /** A record of something sent — an item of the last request — and not the thing itself: it is read here, and a save of it is refused. */
  isRecord?: true
  /** The file as it stands on disk, as far as the pane knows: what was read, or what was last saved. */
  text: string
  /** What `$.fs` calls the file's version: a save lands only while the file still stands at it. */
  version?: number
  /** What happened last: saved, or why not. */
  note?: string
  isProblem?: boolean
  /** Too long to edit in a text field: shown the way out instead. */
  isTooLong?: boolean
  /** What the file said before the last save from the pane: what `undo` puts back. */
  before?: string
  /**
   * Counts presses of Enter in the editor. The field is drawn under a new
   * address after each, because a field that has been submitted is emptied by
   * the surface and takes its text again only when it is a new field.
   */
  gen?: number
  /** Counts the times the editor must take the text afresh: a re-read, an undo. */
  loaded?: number
  /** Counts the saves that landed: after one, what the editor holds is what is on disk. */
  saved?: number
}

/** How full the context window is, as the status line has it. */
/** Live context: where the mirror is, what is waiting to become the transcript, and what was last done. */
export type HstackContext = {
  /** Counts the times the mirror's text has been written anew: what is shown of it is out of date when this has moved on. */
  rev?: number
  /** What the last response read from the prompt cache, and what it had to read anew (written to the cache, or not cached at all). */
  cache?: { read: number; written: number; at: number }
  /** The person switched it on in this session. */
  isOn: boolean
  /** The mirror file. */
  path?: string
  /**
   * An accepted edit the engine has not yet been handed: the context it
   * makes, how many of the transcript's messages it stands in for, and a
   * print of them — an edit is not laid over a transcript that changed.
   */
  pending?: { items: ({ row: number } | { role: 'user' | 'assistant'; text: string })[]; count: number; digest: string }
  /** What became of the last edit: made by whom, how big before and after, and where it stands. */
  last?: {
    /** The first response after this edit became the conversation has not come back yet: its cache figures are this edit's cost. */
    isCostDue?: true
    /** What that response read from the cache and what it read anew. */
    cost?: { read: number; written: number }
    at: number
    by: 'claude' | 'you'
    /** `accepted`: waiting for the turn to end. `applied`: it is the transcript. `void`: the transcript changed under it. `undone`: taken back — dropped while it waited, or its messages handed back to the engine. */
    state: 'accepted' | 'applied' | 'rejected' | 'void' | 'undone'
    /** How many edits an undo took back; `added` is then the messages that came back. */
    undid?: number
    /** How an applied edit became the transcript: handed over as the turn ended, or stood in for the engine's own summary when the window filled mid-turn. */
    via?: 'turn' | 'window'
    before: number
    after: number
    kept: number
    edited: number
    removed: number
    added: number
    why?: string
  }
  /** How many edits have become the transcript. */
  applied: number
  /** The edits that can be undone, oldest first: when, by whom, the size before and after, and how many messages each took away. The messages themselves are files beside the mirror. */
  versions?: { n: number; at: number; by: 'claude' | 'you'; before: number; after: number; back: number }[]
  /** An undo that waits for the turn to end: of how many edits, asked by whom. */
  undo?: { count: number; by: 'claude' | 'you' }
  /** What the ported budget controller remembers: the tiers it has nudged at, and its count of nudges. */
  budget?: { nudged: number[]; isFinalized: boolean; tokRatio: number; nNudges: number; nRetryOnLimit?: number; nTurnsRolledBack?: number; consecRollbacks?: number }
  /** The commands whose turns were rolled back at the limit, newest last: the original's ledger. */
  rolledBack?: string[]
  /** The last time the limit was reached with nothing of Claude's waiting, and a roll-back was the answer. */
  limit?: { at: number; dropped: number; retry: number; of: number; isFinal?: true }
  /** What the ported context environment has counted: edits applied, real ones, ones that grew, ones refused. */
  env?: { tokensAtLastEdit: number; turnsSinceEdit: number; nCtxSyncs: number; nCtxSyncsReal: number; nCtxGrew: number; nCtxRejected: number }
  /** The original's status line, as last written for `hstack ctx status`. */
  status?: string
  /** The mirrored context's size, estimated. */
  tokens?: number
  /** How many turns the mirror holds; `turns` lists the newest of them. */
  count?: number
  turns?: { n: number; role: string; tokens: number; says: string; isNote?: true }[]
}

/** The session record's last seven days, a line's worth: `hstack stats --all --since 7d --brief`. */
export type HstackMetrics = {
  tasks: number
  finished: number
  verified: number
  verifiedRate: number | null
  falseDone: number
  claims: number
  interventions: number
  tokens: number
  sessions: number
}

export type HstackUsage = {
  /** 0 to 100. */
  percent: number
  tokens?: number
  /** The window's size, in tokens. */
  window: number
  /** What fills it, largest first, as /context names the parts: an estimate. */
  parts?: { name: string; tokens: number }[]
  /** The instruction and memory files that are in the window, and how much of it each takes. */
  files?: { path: string; tokens: number; type?: string }[]
  /** Where the engine compacts by itself, in tokens; absent where it does not. */
  threshold?: number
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

/**
 * The voice: a local text-to-speech server reading Claude's replies aloud,
 * as its own status reports it. hstack only draws and steers it.
 */
export type HstackVoice = {
  /** The server answered the last time it was asked. */
  isUp: boolean
  state: 'idle' | 'speaking'
  /** The paragraph being read, 0-based, among `total`. */
  para: number
  total: number
  /** Playback speed, 0.5 to 3. */
  rate: number
  /** The first words of the paragraph being read. */
  preview: string
  /** Whose reading it is: a block's id (`session:hash`) when hstack started it. */
  id: string
}

/**
 * What this session last handed the voice: the reply's id and its pieces, and
 * the paragraph it was paused on, so play carries on there — whatever has
 * been said since.
 */
export type HstackTrack = {
  id: string
  pieces: string[]
  pausedAt?: number
}

/** This session in a claude-relay room, as hstack's client of it. */
export type HstackTeam = {
  isOn: boolean
  /** The hub's address. */
  url: string
  room: string
  /** How this session signs its messages. */
  name: string
  /** The others connected to the room, as last asked. */
  peers: string[]
  /** The newest message seen, so a reconnect does not deliver it again. */
  lastId: number
}

/** A sleep armed for when this session's turn ends. */
export type HstackSleep = {
  /** The command that does it, found on PATH; absent where there is none. */
  command?: string
  isArmed: boolean
  /** When it was armed, ms since the epoch. */
  at?: number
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
      metrics: Shaped<HstackMetrics | null>
      /** Every layer read so far, by absolute path. */
      docs: Shaped<Record<string, HstackDoc>>
      isPaused: boolean
      isDismissed: boolean
      /** Live context was switched off by the person in this session: `/hstack` does not switch it back on. */
      isContextOff: boolean
      /** hstack is switched on in this session: the person ran `/hstack` here. */
      isOn: boolean
      /** Asked for while a turn ran, by the word above the prompt: switched on when that turn ends. */
      isWaiting: boolean
      /** Live context: the conversation as a file its reader may edit. */
      context: Shaped<HstackContext>
      /** The voice reading replies aloud, as last seen. */
      voice: Shaped<HstackVoice>
      /** hstack is on here, as the voice's module knows it. */
      isVoiceOn: boolean
      /** The theme's light or dark, for the reader's highlight. */
      isLight: boolean
      /** A sleep armed for when the turn ends. */
      sleep: Shaped<HstackSleep>
      /** This session's id, kept for drawing, where asking the engine is not allowed. */
      sessionId: string
      /** What was last read here, and where it was paused. */
      track: Shaped<HstackTrack | null>
      /** The team room this session is in, if any. */
      team: Shaped<HstackTeam>
    }
  }
}
