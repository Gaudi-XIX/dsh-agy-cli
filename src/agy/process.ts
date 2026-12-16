import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { buildAgyChildEnv } from './child-env.js'
import { accountIneligibilityLine, safeAgyFailureMessage, spawnStderrDetail } from './errors.js'
import type { IdleControlBinding } from './idle-gate.js'
import { redactText } from './redact.js'
import { buildWindowsNoConsoleLaunch } from './windows-launcher.js'

export type ProcessTermination = 'completed' | 'non-zero' | 'signaled' | 'aborted' | 'timeout' | 'idle-timeout' | 'output-limit'
/**
 * How `runProcess` retires the stdin pipe after writing the request frame.
 *
 * `'close'` ends stdin immediately (the historical behaviour). AGY's print mode
 * reads that EOF as "there is no next turn", shuts its store manager down and
 * cancels the turn still being generated — measured as
 * `Print mode: stream input closed after 1 turn(s)` followed by
 * `CORTEX_STEP_STATUS_CANCELED` on every step, which surfaces to the user as
 * text that appears and is then rolled back.
 *
 * `'hold'` keeps the pipe open and closes it only when the run is over (a
 * `result` line arrived, or the process exited). Nothing in AGY's stream-json
 * contract requires a follow-up frame, so holding costs nothing but the
 * lifetime of one pipe — and `idleTimeoutMs`/`timeoutMs` still kill a run that
 * goes silent, so a turn can never hang forever on an unclosed pipe.
 */
export type AgyStdinMode = 'close' | 'hold'

/**
 * Historical `DEFAULT_WATCHDOG_MS`: the wall clock this module used to impose
 * on every run. It is no longer a fallback — a caller that omits `timeoutMs`
 * gets no wall clock at all, and the idle budget is the only backstop. Kept
 * exported because the literal is anchored by tests and as the record of that
 * ceiling (a hung AGY process must not hold a port forever; the idle budget now
 * carries that guarantee).
 */
export const DEFAULT_WATCHDOG_MS = 180_000

/**
 * Grace period between the watchdog's cancel signal (stdin close + a signal to
 * the direct child) and the escalating tree kill. Injectable per request via
 * `gracefulKillMs` so tests can drive the ladder deterministically.
 */
export const WATCHDOG_GRACEFUL_MS = 3_000

// The cancellation ladder is data, so the platform difference is testable
// without spawning a process: cancel first (pipe EOF, plus SIGTERM on POSIX),
// then a tree kill delayed by the caller's grace period — 0 kills at once.
export type WatchdogActionKind = 'end-stdin' | 'signal-child' | 'tree-kill'

export interface WatchdogAction {
  readonly kind: WatchdogActionKind
  readonly signal?: NodeJS.Signals
  readonly delayMs?: number
}

export function watchdogPlan(platform: NodeJS.Platform, gracefulKillMs: number): readonly WatchdogAction[] {
  const sweep: WatchdogAction = { kind: 'tree-kill', delayMs: gracefulKillMs }
  return platform === 'win32'
    ? [{ kind: 'end-stdin' }, sweep]
    : [{ kind: 'end-stdin' }, { kind: 'signal-child', signal: 'SIGTERM' }, sweep]
}

/** Maps a termination to the code the retry classifier sees, so a silence kill
 * and a wall-clock kill are distinguishable in telemetry without changing the
 * DSH-facing code (`TIMEOUT` either way). */
export function classifyTermination(
  termination: ProcessTermination | undefined,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
): ProcessTermination {
  return termination ?? (exitCode === 0 ? 'completed' : signal === null ? 'non-zero' : 'signaled')
}

export type AgyReasoningEffort = string

export const AGY_EXECUTION_MODES = ['plan', 'accept-edits'] as const
export type AgyExecutionMode = typeof AGY_EXECUTION_MODES[number]

export function isAgyReasoningEffort(value: unknown): value is AgyReasoningEffort {
  return typeof value === 'string' && value.trim().length > 0
}

export function isAgyExecutionMode(value: unknown): value is AgyExecutionMode {
  return typeof value === 'string'
    && (AGY_EXECUTION_MODES as readonly string[]).includes(value)
}

export class AgyProcessError extends Error {
  constructor(
    message: string,
    readonly code: 'ABORTED' | 'SPAWN_FAILED' | 'AUTH_FAILED' | 'INPUT_FAILED' | 'INPUT_TOO_LARGE' | 'OUTPUT_HANDLER_FAILED' | 'OUTPUT_LIMIT',
    options?: ErrorOptions,
    readonly diagnostic?: AgyProcessDiagnostic,
  ) {
    super(message, options)
    this.name = 'AgyProcessError'
  }
}

export type AgyProcessDiagnosticStage = 'prepare' | 'spawn' | 'stdin' | 'stdout-handler'

/**
 * Safe process-failure metadata; never contains the prompt, the response, or paths.
 *
 * `stderrSummary` is the one deliberate exception on the stderr side. When AGY
 * dies before the first stdin write, the EOF is only a symptom: the cause is a
 * line AGY already printed to stderr (an eligibility failure, a rejected model,
 * a broken upstream connection). Without that line every such failure reads as
 * the same uninformative `(Error:EOF stage=stdin)`. It is therefore carried as a
 * single redacted, capped line, and only on the stdin stage.
 */
export interface AgyProcessDiagnostic {
  readonly stage: AgyProcessDiagnosticStage
  readonly errorName?: string
  readonly errorCode?: string
  readonly lineNumber?: number
  readonly lineLength?: number
  readonly lineHash?: string
  readonly stdoutLineCount?: number
  readonly stdoutBytes?: number
  readonly stderrBytes?: number
  readonly stderrSummary?: string
}

/** Longest stderr excerpt carried on a stdin failure. */
const STDERR_SUMMARY_MAX_LENGTH = 200

/**
 * Pick the most informative stderr line for a failed launch: AGY writes its
 * fatal reason last, after progress chatter, so the last non-empty line wins.
 */
export function stderrSummaryOf(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0)
  const chosen = lines.at(-1)
  if (chosen === undefined) return undefined
  return redactText(chosen, STDERR_SUMMARY_MAX_LENGTH)
}

function errorNameOf(error: unknown): string | undefined {
  return error instanceof Error && error.name.length > 0 ? error.name.slice(0, 128) : undefined
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code.length > 0 ? code.slice(0, 128) : undefined
}

function integerFieldOf(error: unknown, key: 'lineNumber'): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const value = (error as Record<string, unknown>)[key]
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function shortLineHash(line: string): string {
  return createHash('sha256').update(line, 'utf8').digest('hex').slice(0, 16)
}

function processDiagnosticFor(
  error: unknown,
  stage: AgyProcessDiagnosticStage,
  details: {
    line?: string
    stdoutLineCount?: number
    stdoutBytes?: number
    stderrBytes?: number
    stderrSummary?: string
  } = {},
): AgyProcessDiagnostic {
  const line = details.line
  const errorName = errorNameOf(error)
  const errorCode = errorCodeOf(error)
  const lineNumber = integerFieldOf(error, 'lineNumber')
  return {
    stage,
    ...(errorName === undefined ? {} : { errorName }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(lineNumber === undefined ? {} : { lineNumber }),
    ...(line === undefined ? {} : {
      lineLength: line.length,
      lineHash: shortLineHash(line),
    }),
    ...(details.stdoutLineCount === undefined ? {} : { stdoutLineCount: details.stdoutLineCount }),
    ...(details.stdoutBytes === undefined ? {} : { stdoutBytes: details.stdoutBytes }),
    ...(details.stderrBytes === undefined ? {} : { stderrBytes: details.stderrBytes }),
    ...(details.stderrSummary === undefined ? {} : { stderrSummary: details.stderrSummary }),
  }
}

function diagnosticLabel(diagnostic: AgyProcessDiagnostic | undefined): string {
  if (diagnostic === undefined) return ''
  const cause = [diagnostic.errorName, diagnostic.errorCode].filter(Boolean).join(':')
  const line = diagnostic.lineNumber === undefined ? '' : ` line=${diagnostic.lineNumber}`
  const length = diagnostic.lineLength === undefined ? '' : ` length=${diagnostic.lineLength}`
  const stage = `stage=${diagnostic.stage}`
  const stderr = diagnostic.stderrSummary === undefined ? '' : ` stderr=${JSON.stringify(diagnostic.stderrSummary)}`
  return ` (${[cause || undefined, stage, line.trim(), length.trim(), stderr.trim()].filter(Boolean).join(' ')})`
}

/** Find process diagnostics through the LlmError -> cause chain. */
export function agyProcessDiagnosticOf(error: unknown): AgyProcessDiagnostic | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current !== undefined; depth += 1) {
    if (current instanceof AgyProcessError && current.diagnostic !== undefined) return current.diagnostic
    if (!(current instanceof Error)) return undefined
    current = current.cause
  }
  return undefined
}

export interface ProcessRequest {
  executable: string
  args: readonly string[]
  /** Optional stdin payload written once before the stream is closed. */
  stdin?: string
  /**
   * Whether to end stdin right after writing the payload (default) or keep it
   * open until the run finishes. See `AgyStdinMode`.
   */
  stdinMode?: AgyStdinMode
  cwd?: string
  env?: NodeJS.ProcessEnv
  /**
   * Optional hard wall-clock ceiling for the whole run. Only a positive value
   * arms it; omitted, 0 or negative means no wall clock, so the run's upper
   * bound is whatever the idle budget allows.
   */
  timeoutMs?: number
  /**
   * Grace period (ms) after the watchdog's cancel signal before the process
   * tree is force-killed. Omitted means `WATCHDOG_GRACEFUL_MS` (3s); 0 means
   * escalate immediately. Test seam for driving the ladder deterministically.
   */
  gracefulKillMs?: number
  /**
   * Inactivity budget: the run is killed when no stdout/stderr line arrives for
   * this long. Re-armed on every delivered line, so a turn that keeps producing
   * output can run past `timeoutMs` without being cut off. Omitted or 0
   * disables it.
   */
  idleTimeoutMs?: number
  /**
   * Hands this run's idle handles to its owner once the budget is armed, so a
   * tool-activity gate can pause the clock while a host tool is executing and
   * re-arm it when the tool settles. A run without an idle budget never calls
   * it, and the returned release function is invoked when the run settles.
   */
  idleControl?: IdleControlBinding
  /** Maximum captured stdout bytes; omitted means unlimited. */
  maxStdoutBytes?: number
  /** Maximum captured stderr bytes; omitted means unlimited. */
  maxStderrBytes?: number
  signal?: AbortSignal
  /** Called synchronously for each complete stdout line as it arrives. */
  onStdoutLine?: (line: string) => void
  /** Use the Windows no-console bridge for a console-subsystem executable. */
  windowsNoConsole?: boolean
}

export interface ProcessResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  termination: ProcessTermination
  stdoutLines: readonly string[]
  stderr: string
  durationMs: number
  /** Epoch ms of the last stdout/stderr chunk; used to report an idle kill. */
  lastOutputAtMs?: number
}

export interface AgyRequest extends Omit<ProcessRequest, 'executable' | 'args'> {
  executable?: string
  prompt: string
  agent?: string | undefined
  model?: string
  conversation?: string
  reasoningEffort?: AgyReasoningEffort
  /** Explicit AGY directories made available to the selected Agent. */
  addDirs?: readonly string[]
  /** Bounded AGY execution mode selected by an Agent preset. */
  mode?: AgyExecutionMode
  /** Disable slash commands for bundled non-interactive presets. */
  disableSlashCommands?: boolean
  /** Absolute temporary JSON Schema path passed to AGY's final-result validator. */
  jsonSchemaPath?: string
  /** Maximum UTF-8 bytes allowed for one encoded stream-json user frame. */
  maxInputFrameBytes?: number
  /**
   * How long to keep the request pipe open. AGY's print mode treats an
   * immediate EOF as "no next turn" and cancels the turn it is still
   * generating, so the adapter holds the pipe by default; see `AgyStdinMode`.
   */
  stdinMode?: AgyStdinMode
}

export function defaultAgyCommand(): 'agy.exe' | 'agy' {
  return process.platform === 'win32' ? 'agy.exe' : 'agy'
}

function terminateProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) {
    child.kill()
    return
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    })
    killer.once('error', () => child.kill())
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

/**
 * Resolve an explicit AGY path, AGY_PATH/AGY_EXECUTABLE, or an executable on
 * PATH. Returning the bare command in the final fallback lets spawn produce
 * the platform-native diagnostic if PATH changes between discovery and run.
 */
export function resolveAgyExecutable(explicit?: string): string {
  const configured = explicit?.trim()
    || process.env.AGY_PATH?.trim()
    || process.env.AGY_EXECUTABLE?.trim()
  if (configured !== undefined && configured.length > 0) return resolve(configured)

  const command = defaultAgyCommand()
  const pathEntries = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const suffixes = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const directory of pathEntries) {
    const direct = join(directory, command)
    if (existsSync(direct)) return direct
    if (process.platform === 'win32' && !command.includes('.')) {
      for (const suffix of suffixes) {
        const candidate = join(directory, `${command}${suffix.toLowerCase()}`)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return command
}

/** Build AGY's stdin stream-json argv without invoking a shell. */
export function buildAgyArgs(
  request: Pick<
    AgyRequest,
    | 'prompt'
    | 'agent'
    | 'model'
    | 'conversation'
    | 'reasoningEffort'
    | 'addDirs'
    | 'mode'
    | 'disableSlashCommands'
    | 'jsonSchemaPath'
  >,
): string[] {
  if (request.mode !== undefined && !isAgyExecutionMode(request.mode)) {
    throw new TypeError('AGY execution mode must be one of: plan, accept-edits')
  }
  if (request.addDirs?.some(directory => typeof directory !== 'string' || directory.trim().length === 0)) {
    throw new TypeError('AGY add-dir entries must be non-empty paths')
  }
  if (request.jsonSchemaPath !== undefined && request.jsonSchemaPath.trim().length === 0) {
    throw new TypeError('AGY json-schema path must be non-empty')
  }
  return [
    '-p', '',
    ...(request.agent === undefined ? [] : ['--agent', request.agent]),
    ...(request.model === undefined ? [] : ['--model', request.model]),
    ...(request.conversation === undefined ? [] : ['--conversation', request.conversation]),
    ...(request.reasoningEffort === undefined ? [] : ['--effort', request.reasoningEffort]),
    ...(request.addDirs?.flatMap(directory => ['--add-dir', directory]) ?? []),
    ...(request.mode === undefined || request.disableSlashCommands === true ? [] : ['--mode', request.mode]),
    ...(request.disableSlashCommands === true ? ['--disable-slash-commands'] : []),
    ...(request.jsonSchemaPath === undefined ? [] : ['--json-schema', request.jsonSchemaPath]),
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
  ]
}

function splitLines(buffer: string, final: boolean): { lines: string[]; remainder: string } {
  const parts = buffer.split(/\r?\n/)
  const remainder = parts.pop() ?? ''
  if (final && remainder.length > 0) {
    parts.push(remainder.replace(/\r$/, ''))
    return { lines: parts, remainder: '' }
  }
  return { lines: parts, remainder }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/**
 * Run a process with piped output and deterministic lifecycle handling.
 * stdout is delivered line-by-line while the process is running; the result
 * also retains the lines for tests and adapters that do not need live output.
 */
export function runProcess(request: ProcessRequest): Promise<ProcessResult> {
  if (request.signal?.aborted) {
    return Promise.reject(new AgyProcessError('AGY process aborted before start', 'ABORTED'))
  }

  const startedAt = Date.now()
  let launch: { executable: string; args: readonly string[] }
  try {
    launch = request.windowsNoConsole === true
      ? buildWindowsNoConsoleLaunch(request.executable, request.args)
      : { executable: request.executable, args: request.args }
    if (process.platform === 'win32' && request.windowsNoConsole === true && !existsSync(launch.executable)) {
      throw new Error('Bundled Windows AGY launcher is missing')
    }
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error))
    const diagnostic = processDiagnosticFor(cause, 'prepare')
    return Promise.reject(new AgyProcessError(
      `Unable to prepare AGY launcher: ${cause.message}${diagnosticLabel(diagnostic)}`,
      'SPAWN_FAILED',
      { cause },
      diagnostic,
    ))
  }
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn(launch.executable, [...launch.args], {
      cwd: request.cwd,
      // The agy child env is assembled by the single source in child-env.ts:
      // the updater lock and the telemetry kill switches are applied last, so
      // no caller env can re-enable agy's background updater.
      env: buildAgyChildEnv(process.env, request.env),
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error))
    const code = (cause as NodeJS.ErrnoException).code ?? 'unknown'
    const diagnostic = processDiagnosticFor(cause, 'spawn')
    return Promise.reject(new AgyProcessError(
      `Unable to start AGY executable (${code})${diagnosticLabel(diagnostic)}`,
      'SPAWN_FAILED',
      { cause },
      diagnostic,
    ))
  }

  return new Promise<ProcessResult>((resolveResult, rejectResult) => {
    let stdoutBuffer = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutLines: string[] = []
    let termination: ProcessTermination | undefined
    let outputHandlerError: unknown
    let outputHandlerDiagnostic: AgyProcessDiagnostic | undefined
    let inputError: unknown
    let settled = false
    let lastOutputAtMs = startedAt
    let turnClosed = false

    // The grace-period tree kill is armed by the watchdog but must also be
    // reachable from `kill`, so the timer lives in this closure scope. The
    // sweep runs at most once, clears the armed timer and kills the tree.
    let gracefulTimer: ReturnType<typeof setTimeout> | undefined
    let treeSweepStarted = false
    const sweepTree = (): void => {
      if (treeSweepStarted) return
      treeSweepStarted = true
      if (gracefulTimer !== undefined) {
        clearTimeout(gracefulTimer)
        gracefulTimer = undefined
      }
      terminateProcessTree(child)
    }

    const deliver = (line: string): void => {
      stdoutLines.push(line)
      if (!turnClosed && resultSeen(line)) {
        turnClosed = true
        endStdin()
      }
      if (request.onStdoutLine === undefined || outputHandlerError !== undefined) return
      try {
        request.onStdoutLine(line)
      } catch (error) {
        outputHandlerError = error
        outputHandlerDiagnostic = processDiagnosticFor(error, 'stdout-handler', {
          line,
          stdoutLineCount: stdoutLines.length,
          stdoutBytes,
          stderrBytes,
        })
        termination = 'aborted'
        terminateProcessTree(child)
      }
    }

    const flushStdout = (final: boolean): void => {
      const split = splitLines(stdoutBuffer, final)
      stdoutBuffer = split.remainder
      for (const line of split.lines) deliver(line)
    }

    const kill = (reason: Exclude<ProcessTermination, 'completed' | 'non-zero' | 'signaled'>): void => {
      if (termination === undefined) termination = reason
      if (!child.killed) sweepTree()
    }

    // `hold` keeps the request pipe open until the turn is over. Ending it
    // early is read by AGY as "no next turn" and cancels the running one.
    const stdinMode: AgyStdinMode = request.stdinMode ?? 'close'
    let stdinClosed = false
    const endStdin = (): void => {
      if (stdinClosed || request.stdin === undefined) return
      stdinClosed = true
      child.stdin.end()
    }
    const resultSeen = (line: string): boolean => {
      try {
        const parsed: unknown = JSON.parse(line)
        return typeof parsed === 'object'
          && parsed !== null
          && (parsed as { event?: unknown }).event === 'result'
      } catch {
        return false
      }
    }

    const abortListener = (): void => kill('aborted')
    request.signal?.addEventListener('abort', abortListener, { once: true })
    // Wall-clock watchdog. Explicit positive timeoutMs wins; anything else
    // means no wall clock is armed at all — the idle budget is the only bound.
    const watchdogMs = request.timeoutMs !== undefined && request.timeoutMs > 0
      ? request.timeoutMs
      : undefined
    const gracefulKillMs = request.gracefulKillMs !== undefined && request.gracefulKillMs >= 0
      ? request.gracefulKillMs
      : WATCHDOG_GRACEFUL_MS
    let timeout: ReturnType<typeof setTimeout> | undefined
    // Graceful ladder on expiry, spelled out by `watchdogPlan`: cancel first
    // (pipe EOF, plus SIGTERM on POSIX), then escalate to a tree kill once the
    // grace period has passed, leaving no orphan behind. Armed only when the
    // caller opted into a wall clock; without one this branch stays dormant.
    if (watchdogMs !== undefined) {
      timeout = setTimeout(() => {
        if (termination === undefined) termination = 'timeout'
        for (const action of watchdogPlan(process.platform, gracefulKillMs)) {
          if (action.kind === 'end-stdin') {
            endStdin()
            continue
          }
          if (action.kind === 'signal-child') {
            try {
              child.kill(action.signal)
            } catch {
              // already dead — the close handler settles the run
            }
            continue
          }
          gracefulTimer = setTimeout(sweepTree, action.delayMs ?? 0)
        }
      }, watchdogMs)
    }
    // Idle watchdog: re-armed on every stdout/stderr chunk, so long reasoning
    // or a long tool step is not mistaken for a hung process. A turn that keeps
    // producing output outlives `timeoutMs`; only real silence trips it.
    // Omitted and 0 both disable it; a paused clock re-arms only on resume.
    const idleBudgetMs = request.idleTimeoutMs !== undefined && request.idleTimeoutMs > 0
      ? request.idleTimeoutMs
      : undefined
    let idle: ReturnType<typeof setTimeout> | undefined
    let idlePaused = false
    const armIdle = (): void => {
      if (idleBudgetMs === undefined || settled || idlePaused) return
      if (idle !== undefined) clearTimeout(idle)
      idle = setTimeout(() => kill('idle-timeout'), idleBudgetMs)
    }
    armIdle()
    // The run's owner registers this sink with the tool activity gate, so a host
    // tool execution in this session pauses the clock and re-arms it when the
    // tool settles. A run without an idle budget has no clock to lend.
    const releaseIdleControl = idleBudgetMs === undefined || request.idleControl === undefined
      ? undefined
      : request.idleControl({
        pause: () => {
          if (idlePaused) return
          idlePaused = true
          if (idle !== undefined) {
            clearTimeout(idle)
            idle = undefined
          }
        },
        resume: () => {
          if (!idlePaused) return
          idlePaused = false
          armIdle()
        },
      })
    // AGY's own headless default is an unbounded turn, and its `--print-timeout`
    // is passed separately; a fixed wall clock would cut off a healthy turn, so
    // it is opt-in via `timeoutMs` and never implied by the idle budget.

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      armIdle()
      lastOutputAtMs = Date.now()
      stdoutBytes += byteLength(chunk)
      if (request.maxStdoutBytes !== undefined && stdoutBytes > request.maxStdoutBytes) {
        termination = 'output-limit'
        terminateProcessTree(child)
        return
      }
      stdoutBuffer += chunk
      flushStdout(false)
    })
    child.stdout.on('end', () => {
      if (termination !== 'output-limit') flushStdout(true)
      // A final `result` line is the contract's "turn is over" signal; the
      // process is expected to exit on its own, but a held pipe gives it a
      // clean shutdown cue rather than an EOF it may read as a new turn.
      if (stdinMode === 'hold') endStdin()
    })
    child.stderr.on('data', (chunk: string) => {
      armIdle()
      lastOutputAtMs = Date.now()
      stderrBytes += byteLength(chunk)
      if (request.maxStderrBytes !== undefined && stderrBytes > request.maxStderrBytes) {
        termination = 'output-limit'
        terminateProcessTree(child)
        return
      }
      stderr += chunk
    })
    if (request.stdin !== undefined) {
      child.stdin.once('error', error => {
        if (settled || inputError !== undefined) return
        inputError = error
        kill('aborted')
      })
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      if (timeout !== undefined) clearTimeout(timeout)
      // Settle only after the grace-period tree kill has been started: when the
      // watchdog fired, the sweep must run even if the process exited on its
      // own in between — that is what guarantees no orphan grandchild survives.
      if (gracefulTimer !== undefined) sweepTree()
      if (idle !== undefined) clearTimeout(idle)
      releaseIdleControl?.()
      request.signal?.removeEventListener('abort', abortListener)
      // Attach whatever stderr made it out before the failure so the fatal
      // reason AGY printed is visible instead of a bare exit-code black box.
      const stderrDetail = spawnStderrDetail(stderr)
      const diagnostic = processDiagnosticFor(error, 'spawn', {
        stderrBytes,
        ...(stderrDetail === undefined ? {} : { stderrSummary: stderrDetail }),
      })
      rejectResult(new AgyProcessError(
        `Unable to start AGY executable (${error.code ?? 'unknown'})${diagnosticLabel(diagnostic)}`,
        'SPAWN_FAILED',
        { cause: error },
        diagnostic,
      ))
    })
    child.once('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      endStdin()
      if (timeout !== undefined) clearTimeout(timeout)
      // Same orphan guarantee as in the error handler above: settle only after
      // the pending grace-period tree kill has been started.
      if (gracefulTimer !== undefined) sweepTree()
      if (idle !== undefined) clearTimeout(idle)
      releaseIdleControl?.()
      request.signal?.removeEventListener('abort', abortListener)
      if (termination !== 'output-limit') flushStdout(true)
      if (outputHandlerError !== undefined) {
        rejectResult(new AgyProcessError(
          `AGY stdout handler failed${diagnosticLabel(outputHandlerDiagnostic)}`,
          'OUTPUT_HANDLER_FAILED',
          { cause: outputHandlerError },
          outputHandlerDiagnostic,
        ))
        return
      }
      if (inputError !== undefined) {
        const stderrSummary = stderrSummaryOf(stderr)
        const diagnostic = processDiagnosticFor(inputError, 'stdin', {
          stdoutLineCount: stdoutLines.length,
          stdoutBytes,
          stderrBytes,
          ...(stderrSummary === undefined ? {} : { stderrSummary }),
        })
        // A Google-side account ineligibility looks exactly like this stdin flake:
        // agy exits within milliseconds and the write lands on a closed pipe. Only
        // the stderr text tells them apart, and only this path still has all of it.
        const ineligibility = accountIneligibilityLine(stderr)
        if (ineligibility !== undefined) {
          rejectResult(new AgyProcessError(
            safeAgyFailureMessage('AGY account is not eligible', ineligibility),
            'AUTH_FAILED',
            { cause: inputError instanceof Error ? inputError : new Error(String(inputError)) },
            diagnostic,
          ))
          return
        }
        rejectResult(new AgyProcessError(
          `Unable to write AGY stream-json input${diagnosticLabel(diagnostic)}`,
          'INPUT_FAILED',
          { cause: inputError instanceof Error ? inputError : new Error(String(inputError)) },
          diagnostic,
        ))
        return
      }
      const finalTermination = classifyTermination(termination, exitCode, signal)
      resolveResult({
        exitCode,
        signal,
        termination: finalTermination,
        stdoutLines,
        stderr,
        durationMs: Date.now() - startedAt,
        lastOutputAtMs,
      })
    })
    if (request.stdin !== undefined) {
      child.stdin.write(request.stdin)
      // `hold` leaves the pipe open until `deliver` sees AGY's closing `result`
      // line (or the process exits, which closes it anyway). Ending it here is
      // what made AGY cancel a turn it was still generating.
      if (stdinMode === 'close') endStdin()
    }
  })
}

// Print-mode (stream-json) child process: retired from the provider path, kept
// only for scripts/ and the process-level tests. The frame below is the same
// `{"type":"user","text":…}` NDJSON line the old transport wrote to stdin.
class AgyInputFrameError extends Error {
  readonly code = 'FRAME_TOO_LARGE' as const

  constructor(readonly actualBytes: number, readonly maxBytes: number) {
    super(`AGY input frame ${actualBytes} bytes exceeds the ${maxBytes} byte limit`)
  }
}

function encodeAgyUserMessage(text: string, maxFrameBytes?: number): string {
  const frame = JSON.stringify({ type: 'user', text }) + '\n'
  const bytes = Buffer.byteLength(frame, 'utf8')
  if (maxFrameBytes !== undefined && bytes > maxFrameBytes) {
    throw new AgyInputFrameError(bytes, maxFrameBytes)
  }
  return frame
}

export function runAgyProcess(request: AgyRequest): Promise<ProcessResult> {
  const executable = resolveAgyExecutable(request.executable)
  let stdin: string
  try {
    stdin = encodeAgyUserMessage(request.prompt, request.maxInputFrameBytes)
  } catch (error) {
    const tooLarge = error instanceof AgyInputFrameError && error.code === 'FRAME_TOO_LARGE'
    return Promise.reject(new AgyProcessError(
      error instanceof Error ? error.message : 'Unable to encode AGY stream-json input',
      tooLarge ? 'INPUT_TOO_LARGE' : 'INPUT_FAILED',
      { cause: error instanceof Error ? error : new Error(String(error)) },
    ))
  }
  return runProcess({
    ...request,
    executable,
    args: buildAgyArgs(request),
    stdin,
    windowsNoConsole: true,
  })
}
