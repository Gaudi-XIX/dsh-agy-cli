import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, parse } from 'node:path'
import {
  DSH_APPROVAL_UNAVAILABLE_CODE,
  DSH_CONTEXT_UNAVAILABLE_CODE,
  DSH_PERMISSION_UNAVAILABLE_CODE,
  DSH_SANDBOX_UNAVAILABLE_CODE,
  DSH_SESSION_INVALID_CODE,
  DSH_SESSION_REQUIRED_CODE,
  DSH_SESSION_UNAVAILABLE_CODE,
  DSH_SESSION_UNKNOWN_CODE,
  DSH_WORKSPACE_MISMATCH_CODE,
  DSH_WORKSPACE_UNAVAILABLE_CODE,
} from '../provider/error-codes.js'

import { rootOf } from './root.js'

/** Minimal Cordis reflection seam; no DSH runtime package is required at compile time. */
export interface DshContextLookup {
  get(name: string): unknown
}

/** Read-only shape of the DSH Session surface used by the Provider boundary. */
export interface DshSessionLike {
  readonly id?: string
  readonly header?: {
    readonly id?: string
    readonly cwd?: string
  }
  readonly events?: readonly unknown[]
}

export interface DshSessionStoreLike {
  get(id: string): DshSessionLike | undefined
}

/**
 * DSH 0.4 `workspaceRegistry.environments` reader: the directory a workspace
 * starts its new Sessions in. One workspace owns exactly one environment as
 * its default, and that environment's first resource is the main directory.
 */
export interface DshWorkspaceEnvironmentStoreLike {
  mainDirectory(id: string): string
}

export interface DshWorkspaceLike {
  /** DSH 0.3 workspace entity: the record's own directory and its condition. */
  readonly path?: string
  readonly sessionIds?: readonly string[]
  status?(): Promise<'ok' | 'missing-dir' | string>
  /**
   * DSH 0.4 workspace entity: the record names no directory of its own and
   * carries no status; it names the default environment that holds them.
   */
  readonly defaultEnvironmentId?: string
}

export interface DshWorkspaceRegistryLike {
  resolveByPath(path: string): Promise<DshWorkspaceLike | undefined>
  /** DSH 0.4: the environment records behind each workspace's default environment. */
  readonly environments?: DshWorkspaceEnvironmentStoreLike
}

export interface DshSandboxPolicyLike {
  resolve(request: { session: DshSessionLike }): {
    readonly mode?: string
    readonly workspaceRoot?: string
  }
}

export interface DshPermissionPresetServiceLike {
  /**
   * The host resolves a preset from a session's `permissions` projection
   * (`ctx.sessionProjections.stateOf(session, 'permissions')`); passing the
   * session object is the contract the host itself calls with.
   */
  current(session: DshSessionLike): unknown
}

export interface DshApprovalServiceLike {
  readonly config?: { readonly policy?: unknown }
  overrideOf(session: DshSessionLike): unknown
}

export interface DshContextServices {
  readonly sessions?: DshSessionStoreLike
  readonly workspaceRegistry?: DshWorkspaceRegistryLike
  readonly sandboxPolicy?: DshSandboxPolicyLike
  readonly permissionPresets?: DshPermissionPresetServiceLike
  readonly approval?: DshApprovalServiceLike
}

export type DshContextState = 'text-only' | 'ready'
export type DshSessionState = 'not-required' | 'trusted'
export type DshWorkspaceState = 'not-required' | 'trusted'
export type DshSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type DshApprovalPolicy = 'ask' | 'never'
export type DshPermissionPreset = DshSandboxMode | 'unknown'
export type DshServiceAvailability = 'available' | 'missing'

/** Caller-supplied session id shape, reported without the id itself. */
export type DshSessionIdForm = 'uuid' | 'session-uuid' | 'other' | 'empty'

/** Which normalized candidate matched a registry key. */
export type DshSessionMatchForm = 'raw' | 'trimmed' | 'stripped-prefix' | 'added-prefix'

/** Redacted lookup evidence carried by a DshContextError; never the plaintext id. */
export interface DshSessionLookupDiagnostic {
  readonly requestedFingerprint: string
  readonly requestedIdForm: DshSessionIdForm
  readonly candidateCount: number
  readonly matchedForm: DshSessionMatchForm | null
}

export interface DshContextDiagnostic {
  readonly schemaVersion: 1
  readonly requested: boolean
  readonly toolSchemaCount: number
  readonly services: {
    readonly sessions: DshServiceAvailability
    readonly workspaceRegistry: DshServiceAvailability
    readonly sandboxPolicy: DshServiceAvailability
    readonly permissionPresets: DshServiceAvailability
    readonly approval: DshServiceAvailability
  }
  readonly session: {
    readonly state: 'not-required' | 'required' | 'available' | 'unknown' | 'invalid' | 'unavailable'
    readonly idPresent: boolean
  }
  readonly workspace: {
    readonly state: 'not-required' | 'trusted' | 'mismatch' | 'unavailable' | 'invalid'
  }
  readonly sandbox: {
    readonly state: 'not-required' | 'available' | 'unavailable'
    readonly mode: DshSandboxMode | null
  }
  readonly permission: {
    readonly state: 'not-required' | 'available' | 'unavailable'
    readonly preset: DshPermissionPreset | null
  }
  readonly approval: {
    readonly state: 'not-required' | 'available' | 'unavailable'
    readonly policy: DshApprovalPolicy | null
  }
  readonly issueCodes: readonly string[]
}

/**
 * Request-scoped, immutable capability metadata. Deliberately contains no cwd,
 * workspace path, prompt, tool arguments, or message content.
 */
export interface DshContextSnapshot {
  readonly state: DshContextState
  readonly sessionState: DshSessionState
  readonly workspaceState: DshWorkspaceState
  readonly sandboxMode?: DshSandboxMode
  readonly permissionPreset?: string
  readonly approvalPolicy?: DshApprovalPolicy
  readonly toolSchemaCount: number
}

export type DshContextErrorCode =
  | typeof DSH_APPROVAL_UNAVAILABLE_CODE
  | typeof DSH_CONTEXT_UNAVAILABLE_CODE
  | typeof DSH_PERMISSION_UNAVAILABLE_CODE
  | typeof DSH_SANDBOX_UNAVAILABLE_CODE
  | typeof DSH_SESSION_INVALID_CODE
  | typeof DSH_SESSION_REQUIRED_CODE
  | typeof DSH_SESSION_UNAVAILABLE_CODE
  | typeof DSH_SESSION_UNKNOWN_CODE
  | typeof DSH_WORKSPACE_MISMATCH_CODE
  | typeof DSH_WORKSPACE_UNAVAILABLE_CODE

const ERROR_MESSAGES: Readonly<Record<DshContextErrorCode, string>> = {
  [DSH_APPROVAL_UNAVAILABLE_CODE]: 'DSH approval service is unavailable',
  [DSH_CONTEXT_UNAVAILABLE_CODE]: 'DSH capability context is unavailable',
  [DSH_PERMISSION_UNAVAILABLE_CODE]: 'DSH permission preset service is unavailable',
  [DSH_SANDBOX_UNAVAILABLE_CODE]: 'DSH sandbox policy is unavailable',
  [DSH_SESSION_INVALID_CODE]: 'DSH session metadata is invalid',
  [DSH_SESSION_REQUIRED_CODE]: 'DSH sessionId is required when DSH tools are enabled',
  [DSH_SESSION_UNAVAILABLE_CODE]: 'DSH session service is unavailable',
  [DSH_SESSION_UNKNOWN_CODE]: 'DSH session was not found',
  [DSH_WORKSPACE_MISMATCH_CODE]: 'DSH session workspace is not trusted',
  [DSH_WORKSPACE_UNAVAILABLE_CODE]: 'DSH workspace service is unavailable',
}

/** Same formula as src/agy/log.ts fingerprint(): sha256 hex, first 16 chars. */
export function fingerprintSessionId(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)
}

const SESSION_ID_FORM = /^[0-9a-f-]{36}$/
const SESSION_PREFIX_FORM = /^session-[0-9a-f-]{36}$/

export function sessionIdForm(value: string): DshSessionIdForm {
  if (value.length === 0) return 'empty'
  if (SESSION_PREFIX_FORM.test(value)) return 'session-uuid'
  if (SESSION_ID_FORM.test(value)) return 'uuid'
  return 'other'
}

export interface DshSessionCandidate {
  readonly id: string
  readonly form: DshSessionMatchForm
}

/** Deterministic, deduplicated candidate ids: raw, trimmed, prefix-stripped, prefix-added. */
export function sessionIdCandidates(requestedId: string): readonly DshSessionCandidate[] {
  const candidates: DshSessionCandidate[] = []
  const seen = new Set<string>()
  const push = (id: string, form: DshSessionMatchForm): void => {
    if (id.length === 0 || seen.has(id)) return
    seen.add(id)
    candidates.push({ id, form })
  }
  push(requestedId, 'raw')
  push(requestedId.trim(), 'trimmed')
  if (requestedId.startsWith('session-')) push(requestedId.slice('session-'.length), 'stripped-prefix')
  push('session-' + requestedId, 'added-prefix')
  return candidates
}

export interface DshSessionResolution {
  readonly session: DshSessionLike | undefined
  readonly matchedId: string | undefined
  readonly matchedForm: DshSessionMatchForm | null
  readonly candidates: readonly DshSessionCandidate[]
  /** Distinct session objects found: 1 is unambiguous, 0 is a miss, >1 is an ambiguous id. */
  readonly hitCount: number
}

export function resolveSessionCandidate(
  sessions: DshSessionStoreLike,
  requestedId: string,
): DshSessionResolution {
  const candidates = sessionIdCandidates(requestedId)
  const direct = candidates[0]
  if (direct !== undefined) {
    // Normalization only rescues a miss: when the caller's own id is a
    // registry key, that key is the answer and no other spelling is probed.
    const found = sessions.get(direct.id)
    if (found !== undefined) {
      return { session: found, matchedId: direct.id, matchedForm: direct.form, candidates, hitCount: 1 }
    }
  }
  const hits: Array<{ id: string; form: DshSessionMatchForm; session: DshSessionLike }> = []
  for (const candidate of candidates.slice(1)) {
    const found = sessions.get(candidate.id)
    if (found === undefined) continue
    // Two spellings of the same session are not an ambiguity; two different
    // session objects are, and the caller must fail closed on those.
    if (hits.some(hit => hit.session === found)) continue
    hits.push({ id: candidate.id, form: candidate.form, session: found })
  }
  const hit = hits[0]
  return {
    session: hit?.session,
    matchedId: hit?.id,
    matchedForm: hit?.form ?? null,
    candidates,
    hitCount: hits.length,
  }
}

/** Stable, path-redacted error at the DSH capability boundary. */
export class DshContextError extends Error {
  readonly code: DshContextErrorCode
  readonly lookup?: DshSessionLookupDiagnostic

  constructor(code: DshContextErrorCode, lookup?: DshSessionLookupDiagnostic) {
    super(ERROR_MESSAGES[code])
    this.name = 'DshContextError'
    this.code = code
    if (lookup !== undefined) this.lookup = lookup
  }
}

function service<T>(context: DshContextLookup | undefined, name: string): T | undefined {
  if (context === undefined) return undefined
  try {
    const direct = context.get(name) as T | undefined
    if (direct !== undefined) return direct
    // The host mounts harness services on the root context while a plugin sees
    // its own loader scope; fall through to the root before giving up. Cordis
    // 4.2 dropped the `ctx.root` property (undeclared reads throw), so resolve
    // the root through the symbol-first helper instead of reading it directly.
    const root = rootOf(context as object) as DshContextLookup | undefined
    const viaRoot = root?.get?.(name) as T | undefined
    if (viaRoot !== undefined) return viaRoot
    return undefined
  } catch {
    // A host that throws on an unknown service is reported as "absent" so the
    // fail-closed checks downstream decide; never leak service names upward.
    return undefined
  }
}

/** Read optional DSH services through Cordis reflection, never direct properties. */
export function readDshContextServices(context: DshContextLookup | undefined): DshContextServices {
  const sessions = service<DshSessionStoreLike>(context, 'sessions')
  const workspaceRegistry = service<DshWorkspaceRegistryLike>(context, 'workspaceRegistry')
  const sandboxPolicy = service<DshSandboxPolicyLike>(context, 'sandboxPolicy')
  const permissionPresets = service<DshPermissionPresetServiceLike>(context, 'permissionPresets')
  const approval = service<DshApprovalServiceLike>(context, 'approval')
  return {
    ...(sessions === undefined ? {} : { sessions }),
    ...(workspaceRegistry === undefined ? {} : { workspaceRegistry }),
    ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
    ...(permissionPresets === undefined ? {} : { permissionPresets }),
    ...(approval === undefined ? {} : { approval }),
  }
}

function snapshot(
  values: Omit<DshContextSnapshot, 'sandboxMode' | 'permissionPreset' | 'approvalPolicy'> & {
    sandboxMode?: DshSandboxMode
    permissionPreset?: string
    approvalPolicy?: DshApprovalPolicy
  },
): DshContextSnapshot {
  return Object.freeze({
    state: values.state,
    sessionState: values.sessionState,
    workspaceState: values.workspaceState,
    ...(values.sandboxMode === undefined ? {} : { sandboxMode: values.sandboxMode }),
    ...(values.permissionPreset === undefined ? {} : { permissionPreset: values.permissionPreset }),
    ...(values.approvalPolicy === undefined ? {} : { approvalPolicy: values.approvalPolicy }),
    toolSchemaCount: values.toolSchemaCount,
  })
}

async function canonicalDirectory(value: string): Promise<string> {
  if (!isAbsolute(value)) throw new Error('not absolute')
  const canonical = await realpath(value)
  const info = await stat(canonical)
  if (!info.isDirectory() || canonical === parse(canonical).root) throw new Error('not a usable directory')
  return canonical
}

/**
 * Read the directory a resolved workspace record stands for. DSH 0.4 moved
 * the directory out of the workspace record: the record names its default
 * environment and `environments.mainDirectory` reads the physical directory.
 * DSH 0.3 kept the directory on the record and reported its condition through
 * `status()`. Which shape the Host provides is detected from the seam itself,
 * never from a version string, so either API binds to the same trust check.
 * @param registry - the registry that resolved the workspace.
 * @param workspace - the resolved workspace entity.
 * @returns the directory, or undefined when the Host exposes neither shape.
 */
function workspaceDirectoryOf(
  registry: DshWorkspaceRegistryLike,
  workspace: DshWorkspaceLike,
): string | undefined {
  if (typeof workspace.path === 'string') return workspace.path
  const environmentId = workspace.defaultEnvironmentId
  const environments = registry.environments
  if (typeof environmentId !== 'string' || typeof environments?.mainDirectory !== 'function') {
    return undefined
  }
  let directory: unknown
  try {
    // The workspace owns this environment and deletes it with itself; a
    // missing record means the workspace no longer describes a trusted
    // directory and must fail closed like a mismatched one.
    directory = environments.mainDirectory(environmentId)
  } catch {
    throw new DshContextError(DSH_WORKSPACE_MISMATCH_CODE)
  }
  return typeof directory === 'string' ? directory : undefined
}

function toolCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}

function validSandboxMode(value: unknown): value is DshSandboxMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

function validApprovalPolicy(value: unknown): value is DshApprovalPolicy {
  return value === 'ask' || value === 'never'
}

function safePermissionPreset(value: string | undefined): DshPermissionPreset | null {
  if (value === undefined) return null
  if (validSandboxMode(value)) return value
  return 'unknown'
}

function serviceAvailability(value: unknown): DshServiceAvailability {
  return value === undefined ? 'missing' : 'available'
}

function emptyContextDiagnostic(
  services: DshContextServices,
  count: number,
): DshContextDiagnostic {
  const requested = count > 0
  return {
    schemaVersion: 1,
    requested,
    toolSchemaCount: count,
    services: {
      sessions: serviceAvailability(services.sessions),
      workspaceRegistry: serviceAvailability(services.workspaceRegistry),
      sandboxPolicy: serviceAvailability(services.sandboxPolicy),
      permissionPresets: serviceAvailability(services.permissionPresets),
      approval: serviceAvailability(services.approval),
    },
    session: { state: requested ? 'unavailable' : 'not-required', idPresent: false },
    workspace: { state: requested ? 'unavailable' : 'not-required' },
    sandbox: { state: requested ? 'unavailable' : 'not-required', mode: null },
    permission: { state: requested ? 'unavailable' : 'not-required', preset: null },
    approval: { state: requested ? 'unavailable' : 'not-required', policy: null },
    issueCodes: [],
  }
}

function diagnosticForContextError(
  base: DshContextDiagnostic,
  code: DshContextErrorCode,
  idPresent: boolean,
): DshContextDiagnostic {
  const next = {
    ...base,
    session: { ...base.session, idPresent },
    issueCodes: [code],
  }
  switch (code) {
    case DSH_SESSION_REQUIRED_CODE:
      return { ...next, session: { state: 'required', idPresent: false } }
    case DSH_SESSION_UNKNOWN_CODE:
      return { ...next, session: { state: 'unknown', idPresent } }
    case DSH_SESSION_INVALID_CODE:
      return { ...next, session: { state: 'invalid', idPresent } }
    case DSH_SESSION_UNAVAILABLE_CODE:
      return { ...next, session: { state: 'unavailable', idPresent } }
    case DSH_WORKSPACE_MISMATCH_CODE:
      return { ...next, session: { state: 'available', idPresent }, workspace: { state: 'mismatch' } }
    case DSH_WORKSPACE_UNAVAILABLE_CODE:
      return { ...next, session: { state: 'available', idPresent }, workspace: { state: 'unavailable' } }
    case DSH_SANDBOX_UNAVAILABLE_CODE:
      return {
        ...next,
        session: { state: 'available', idPresent },
        workspace: { state: 'trusted' },
        sandbox: { state: 'unavailable', mode: null },
      }
    case DSH_PERMISSION_UNAVAILABLE_CODE:
      return {
        ...next,
        session: { state: 'available', idPresent },
        workspace: { state: 'trusted' },
        sandbox: { state: 'available', mode: null },
        permission: { state: 'unavailable', preset: null },
      }
    case DSH_APPROVAL_UNAVAILABLE_CODE:
      return {
        ...next,
        session: { state: 'available', idPresent },
        workspace: { state: 'trusted' },
        sandbox: { state: 'available', mode: null },
        permission: { state: 'available', preset: null },
        approval: { state: 'unavailable', policy: null },
      }
    default:
      return next
  }
}

/**
 * Probe only the DSH capability services needed by a tool request. The report
 * contains labels and allowlisted modes only; it never includes session IDs,
 * cwd/workspace paths, events, prompts, arguments, or service error text.
 */
export async function diagnoseDshContext(
  context: DshContextLookup | undefined,
  options: { readonly sessionId?: string; readonly toolSchemaCount?: number },
): Promise<DshContextDiagnostic> {
  const count = toolCount(options.toolSchemaCount)
  const services = readDshContextServices(context)
  const base = emptyContextDiagnostic(services, count)
  if (count === 0) return base

  const sessionId = options.sessionId?.trim()
  if (sessionId === undefined || sessionId.length === 0) {
    return diagnosticForContextError(base, DSH_SESSION_REQUIRED_CODE, false)
  }

  try {
    const snapshotValue = await resolveDshContext(context, {
      sessionId,
      toolSchemaCount: count,
    })
    return {
      ...base,
      session: { state: 'available', idPresent: true },
      workspace: { state: 'trusted' },
      sandbox: { state: 'available', mode: snapshotValue.sandboxMode ?? null },
      permission: {
        state: 'available',
        preset: safePermissionPreset(snapshotValue.permissionPreset),
      },
      approval: { state: 'available', policy: snapshotValue.approvalPolicy ?? null },
      issueCodes: [],
    }
  } catch (error) {
    const code = error instanceof DshContextError ? error.code : DSH_CONTEXT_UNAVAILABLE_CODE
    return diagnosticForContextError(base, code, true)
  }
}

function sessionIdOf(session: DshSessionLike, requested: string): string | undefined {
  const sessionId = session.id ?? session.header?.id
  return sessionId === undefined || sessionId === requested ? requested : undefined
}

/**
 * Resolve the DSH-owned capability context without changing any DSH state.
 * Text-only calls intentionally remain usable without the optional services;
 * calls carrying tool schemas require every trust boundary and fail closed.
 */
export async function resolveDshContext(
  context: DshContextLookup | undefined,
  options: { readonly sessionId?: string; readonly toolSchemaCount?: number },
): Promise<DshContextSnapshot> {
  const count = toolCount(options.toolSchemaCount)
  if (count === 0) {
    return snapshot({
      state: 'text-only',
      sessionState: 'not-required',
      workspaceState: 'not-required',
      toolSchemaCount: 0,
    })
  }

  const requestedSessionId = options.sessionId?.trim()
  if (requestedSessionId === undefined || requestedSessionId.length === 0) {
    throw new DshContextError(DSH_SESSION_REQUIRED_CODE)
  }

  const services = readDshContextServices(context)
  if (services.sessions === undefined) throw new DshContextError(DSH_SESSION_UNAVAILABLE_CODE)

  let resolution: DshSessionResolution
  try {
    resolution = resolveSessionCandidate(services.sessions, requestedSessionId)
  } catch {
    throw new DshContextError(DSH_SESSION_UNAVAILABLE_CODE)
  }
  // The host may hand over a session-<uuid> id while the registry is keyed by
  // <uuid> (and the reverse). One resolved session is the same trust binding;
  // an ambiguous id is not — guessing could lend one session another's
  // workspace, sandbox mode and permission preset.
  const lookup: DshSessionLookupDiagnostic = {
    requestedFingerprint: fingerprintSessionId(requestedSessionId),
    requestedIdForm: sessionIdForm(requestedSessionId),
    candidateCount: resolution.candidates.length,
    matchedForm: resolution.hitCount === 1 ? resolution.matchedForm : null,
  }
  if (resolution.hitCount > 1) throw new DshContextError(DSH_SESSION_INVALID_CODE, lookup)
  if (resolution.session === undefined || resolution.matchedId === undefined) {
    throw new DshContextError(DSH_SESSION_UNKNOWN_CODE, lookup)
  }
  const session = resolution.session
  if (sessionIdOf(session, resolution.matchedId) === undefined) {
    throw new DshContextError(DSH_SESSION_INVALID_CODE, lookup)
  }

  const cwd = session.header?.cwd
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    throw new DshContextError(DSH_SESSION_INVALID_CODE)
  }
  let canonicalCwd: string
  try {
    canonicalCwd = await canonicalDirectory(cwd)
  } catch {
    throw new DshContextError(DSH_SESSION_INVALID_CODE)
  }

  const workspaceRegistry = services.workspaceRegistry
  if (workspaceRegistry === undefined) throw new DshContextError(DSH_WORKSPACE_UNAVAILABLE_CODE)
  let workspace: DshWorkspaceLike | undefined
  try {
    workspace = await workspaceRegistry.resolveByPath(canonicalCwd)
  } catch {
    throw new DshContextError(DSH_WORKSPACE_UNAVAILABLE_CODE)
  }
  if (workspace === undefined) throw new DshContextError(DSH_WORKSPACE_MISMATCH_CODE)
  const workspaceDirectory = workspaceDirectoryOf(workspaceRegistry, workspace)
  if (workspaceDirectory === undefined) throw new DshContextError(DSH_WORKSPACE_MISMATCH_CODE)
  let canonicalWorkspacePath: string
  try {
    canonicalWorkspacePath = await canonicalDirectory(workspaceDirectory)
  } catch {
    throw new DshContextError(DSH_WORKSPACE_MISMATCH_CODE)
  }
  if (canonicalWorkspacePath !== canonicalCwd) {
    throw new DshContextError(DSH_WORKSPACE_MISMATCH_CODE)
  }
  // The canonical session cwd is the trust binding. workspace.sessionIds is
  // eventually consistent for a newly-created session and must not turn an
  // otherwise matching workspace into a transient mismatch. A DSH 0.4 record
  // carries no status at all: the trust check there is the environment's main
  // directory resolving to the canonical cwd, which the registry itself also
  // compares when it resolves the path.
  if (workspace.status !== undefined) {
    let status: string
    try {
      status = await workspace.status()
    } catch {
      throw new DshContextError(DSH_WORKSPACE_MISMATCH_CODE)
    }
    if (status !== 'ok') throw new DshContextError(DSH_WORKSPACE_MISMATCH_CODE)
  }

  const sandboxPolicy = services.sandboxPolicy
  if (sandboxPolicy === undefined) throw new DshContextError(DSH_SANDBOX_UNAVAILABLE_CODE)
  let policy: { readonly mode?: string; readonly workspaceRoot?: string }
  try {
    policy = sandboxPolicy.resolve({ session })
  } catch {
    throw new DshContextError(DSH_SANDBOX_UNAVAILABLE_CODE)
  }
  if (!validSandboxMode(policy.mode) || typeof policy.workspaceRoot !== 'string') {
    throw new DshContextError(DSH_SANDBOX_UNAVAILABLE_CODE)
  }
  let canonicalPolicyRoot: string
  try {
    canonicalPolicyRoot = await canonicalDirectory(policy.workspaceRoot)
  } catch {
    throw new DshContextError(DSH_SANDBOX_UNAVAILABLE_CODE)
  }
  if (canonicalPolicyRoot !== canonicalCwd) throw new DshContextError(DSH_WORKSPACE_MISMATCH_CODE)

  const permissionPresets = services.permissionPresets
  if (permissionPresets === undefined) throw new DshContextError(DSH_PERMISSION_UNAVAILABLE_CODE)
  let permissionPreset: unknown
  try {
    permissionPreset = permissionPresets.current(session)
  } catch {
    throw new DshContextError(DSH_PERMISSION_UNAVAILABLE_CODE)
  }
  if (typeof permissionPreset !== 'string' || permissionPreset.trim().length === 0) {
    throw new DshContextError(DSH_PERMISSION_UNAVAILABLE_CODE)
  }

  const approval = services.approval
  if (approval === undefined) throw new DshContextError(DSH_APPROVAL_UNAVAILABLE_CODE)
  let approvalPolicy: unknown
  try {
    const override = approval.overrideOf(session)
    approvalPolicy = override ?? approval.config?.policy ?? 'ask'
  } catch {
    throw new DshContextError(DSH_APPROVAL_UNAVAILABLE_CODE)
  }
  if (!validApprovalPolicy(approvalPolicy)) throw new DshContextError(DSH_APPROVAL_UNAVAILABLE_CODE)

  return snapshot({
    state: 'ready',
    sessionState: 'trusted',
    workspaceState: 'trusted',
    sandboxMode: policy.mode,
    permissionPreset,
    approvalPolicy,
    toolSchemaCount: count,
  })
}
