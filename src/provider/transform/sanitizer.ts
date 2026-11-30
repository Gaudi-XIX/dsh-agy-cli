/**
 * Incremental cleaner for the AGY text channel.
 *
 * AGY narrates through `step_update.text_delta`, and that narration can carry
 * the harness' own orchestration blocks (`<system_instruction>…</system_instruction>`
 * and the other names in `HARNESS_TAGS`), the preamble
 * "The following is a <SYSTEM_MESSAGE> not actually sent by the user", and — on a
 * cancelled turn — the transport's cancellation string. `src/agy/parser.ts` only
 * turns stdout lines into envelopes, so the transformation belongs here, between
 * the parser and the `text-delta` chunk the host renders.
 *
 * Two layers, each independently testable:
 *
 * - `PhraseFilter` (A) removes fixed strings: the preamble, the cancellation
 *   sentence, and (once `markAborted()` fired) the bare `context canceled`.
 * - `TagScanner` (B) removes whitelisted harness tags. A whitelisted open tag
 *   opens a block whose body is dropped until its close tag; a lone close tag or
 *   a self-closing tag only costs its own token. Anything else — `<div>`, `a < b`,
 *   a bare `<` — is passed through literally, because over-deleting user-visible
 *   text is worse than leaking a fragment.
 *
 * A runs first: the preamble contains `<SYSTEM_MESSAGE>`, so scanning tags first
 * would open a block, swallow the rest of the sentence, and leave "The following
 * is a " behind.
 *
 * State that survives a `push()` boundary is what makes this incremental: a tag
 * name cut in half (`<system_instr` + `uction>`) and a phrase cut in half both
 * resume from the retained tail.
 */

export interface OutputSanitizer {
  /** Feed one raw text delta; returns the slices that may reach the host. */
  push(delta: string): string[]
  /** Drain what is still buffered when the turn ends. */
  flush(): string[]
  /** Enter abort mode: the bare cancellation string becomes droppable. */
  markAborted(): void
}

/**
 * Harness orchestration tags AGY leaks into its narration. The host must not show
 * them: the block they open is AGY's own bookkeeping, not the user's answer.
 */
export const HARNESS_TAGS: readonly string[] = [
  'system_message',
  'system_notification',
  'system_information',
  'system_instruction',
  'task_notification',
  'task_output',
  'context',
  'messaging',
  'user_request',
  'scratchpad',
  'mcp_servers',
  'subagents',
  'artifacts',
  'ask_question',
]

/**
 * Removed in every context. None of these can appear in a legitimate answer: the
 * concatenated cancellation string is AGY's own voice, and the sentence is the
 * harness preamble, not something the model wrote for the user.
 */
export const NOISE_PHRASES_UNCONDITIONAL: readonly string[] = [
  'context canceledThe request was cancelled by the client.',
  'The request was cancelled by the client.',
  'The following is a <SYSTEM_MESSAGE> not actually sent by the user',
]

/**
 * Removed only after `markAborted()`. The bare string is short enough that a
 * legitimate sentence can end with it, so it is dropped only where the
 * cancellation actually happened.
 */
export const NOISE_PHRASES_ABORT_ONLY: readonly string[] = ['context canceled']

/** A tag name longer than this with no terminator is a literal `<`, not a tag. */
const MAX_TAG_LOOKAHEAD = 64

/** A held tail shorter than this is too little evidence to delay output. */
const MIN_HOLD_LENGTH = 4

const TAG_NAME_TERMINATORS = new Set(['>', '/', ' ', '\t', '\n', '\r'])

interface PhraseHit {
  index: number
  length: number
}

function findPhrase(haystack: string, needles: readonly string[], from: number): PhraseHit | undefined {
  let best: PhraseHit | undefined
  for (const needle of needles) {
    const index = haystack.indexOf(needle, from)
    if (index === -1) continue
    if (
      best === undefined
      || index < best.index
      || (index === best.index && needle.length > best.length)
    ) {
      best = { index, length: needle.length }
    }
  }
  return best
}

/**
 * Longest suffix of `text` that some needle starts with. Keeping that tail is
 * what lets a phrase split across two deltas still be recognised; releasing it is
 * what keeps ordinary text flowing.
 */
function heldPhraseTail(text: string, needles: readonly string[]): number {
  const longestNeedle = needles.reduce((longest, needle) => Math.max(longest, needle.length), 0)
  const limit = Math.min(longestNeedle - 1, text.length)
  for (let length = limit; length >= 1; length -= 1) {
    const suffix = text.slice(text.length - length)
    for (const needle of needles) {
      if (needle.startsWith(suffix)) return length
    }
  }
  return 0
}

class PhraseFilter {
  private pending = ''
  private aborted = false
  private readonly unconditional: readonly string[]
  private readonly abortOnly: readonly string[]

  constructor(unconditional: readonly string[], abortOnly: readonly string[]) {
    this.unconditional = unconditional.map(phrase => phrase.toLowerCase())
    this.abortOnly = abortOnly.map(phrase => phrase.toLowerCase())
  }

  private active(): readonly string[] {
    return this.aborted ? [...this.unconditional, ...this.abortOnly] : this.unconditional
  }

  markAborted(): void {
    this.aborted = true
  }

  push(delta: string): string[] {
    this.pending += delta
    const needles = this.active()
    const out: string[] = []
    for (;;) {
      const hit = findPhrase(this.pending.toLowerCase(), needles, 0)
      if (hit === undefined) break
      if (hit.index > 0) out.push(this.pending.slice(0, hit.index))
      this.pending = this.pending.slice(hit.index + hit.length)
    }
    let hold = heldPhraseTail(this.pending.toLowerCase(), needles)
    if (hold > 0 && hold < MIN_HOLD_LENGTH && this.pending.length > hold) hold = 0
    if (hold > 0) {
      const emitLength = this.pending.length - hold
      if (emitLength > 0) out.push(this.pending.slice(0, emitLength))
      this.pending = this.pending.slice(emitLength)
    } else if (this.pending.length > 0) {
      out.push(this.pending)
      this.pending = ''
    }
    return out.filter(part => part.length > 0)
  }

  flush(): string[] {
    const pending = this.pending
    this.pending = ''
    return pending.length === 0 ? [] : [pending]
  }
}

class TagScanner {
  private mode: 'text' | 'inTag' = 'text'
  private openTag: string | null = null
  private pending = ''
  /**
   * Body of the open harness block, kept until its close tag arrives. One
   * accumulating string rather than a list of deltas: the close tag itself can be
   * split across two pushes, so the search must span the boundary.
   */
  private held = ''

  push(delta: string): string[] {
    return this.scan(delta, false)
  }

  flush(): string[] {
    const out: string[] = []
    if (this.mode === 'inTag') {
      // The block never closed. Emit what was held rather than swallowing the
      // remainder of the answer: a truncated harness tag costs the whole answer,
      // a literal one only costs the tag.
      this.pending = this.held
      this.held = ''
      this.mode = 'text'
      this.openTag = null
      out.push(...this.scan('', true))
    } else {
      out.push(...this.scan('', true))
    }
    return out.filter(part => part.length > 0)
  }

  private scan(delta: string, final: boolean): string[] {
    this.pending += delta
    const out: string[] = []
    for (;;) {
      if (this.mode === 'inTag') {
        this.held += this.pending
        this.pending = ''
        const close = `</${this.openTag}>`
        const k = this.held.toLowerCase().indexOf(close)
        if (k === -1) return out
        this.pending = this.held.slice(k + close.length)
        this.held = ''
        this.mode = 'text'
        this.openTag = null
        continue
      }
      const i = this.pending.indexOf('<')
      if (i === -1) {
        if (this.pending.length > 0) out.push(this.pending)
        this.pending = ''
        return out
      }
      if (i > 0) {
        out.push(this.pending.slice(0, i))
        this.pending = this.pending.slice(i)
        continue
      }
      const isClose = this.pending.charAt(1) === '/'
      const nameStart = isClose ? 2 : 1
      let j = nameStart
      while (j < this.pending.length && !TAG_NAME_TERMINATORS.has(this.pending.charAt(j))) j += 1
      if (j >= this.pending.length) {
        // The tag name is still incomplete: wait for the next delta.
        if (this.pending.length <= MAX_TAG_LOOKAHEAD && !final) return out
        out.push('<')
        this.pending = this.pending.slice(1)
        continue
      }
      const name = this.pending.slice(nameStart, j).toLowerCase()
      if (!HARNESS_TAGS.includes(name)) {
        out.push('<')
        this.pending = this.pending.slice(1)
        continue
      }
      const gt = this.pending.indexOf('>')
      if (gt === -1) {
        if (this.pending.length <= MAX_TAG_LOOKAHEAD && !final) return out
        out.push('<')
        this.pending = this.pending.slice(1)
        continue
      }
      const token = this.pending.slice(0, gt + 1)
      this.pending = this.pending.slice(gt + 1)
      if (isClose || token.endsWith('/>')) continue
      this.mode = 'inTag'
      this.openTag = name
    }
  }
}

export function createOutputSanitizer(): OutputSanitizer {
  const phrases = new PhraseFilter(NOISE_PHRASES_UNCONDITIONAL, NOISE_PHRASES_ABORT_ONLY)
  const tags = new TagScanner()
  return {
    push(delta: string): string[] {
      const out: string[] = []
      for (const part of phrases.push(delta)) {
        for (const clean of tags.push(part)) out.push(clean)
      }
      return out
    },
    flush(): string[] {
      const out: string[] = []
      for (const part of phrases.flush()) {
        for (const clean of tags.push(part)) out.push(clean)
      }
      for (const clean of tags.flush()) out.push(clean)
      return out
    },
    markAborted(): void {
      phrases.markAborted()
    },
  }
}
