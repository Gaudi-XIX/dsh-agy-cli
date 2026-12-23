/**
 * Project the live DSH tool registry into MCP tool descriptors.
 *
 * This is the replacement for the old DSH-owned prompt contract: instead of
 * serializing every tool schema into the prompt (58 KB on a stock profile with
 * 18 bundles, which the 56 KiB prompt budget could not hold), the same schemas
 * travel over MCP and cost zero prompt bytes.
 *
 * The schemas are sanitized by `sanitizeSchema` from the structured tool
 * protocol, so MCP exposure and the legacy envelope agree on exactly which
 * JSON Schema keywords are allowed to leave the host.
 */
import { sanitizeSchema, TOOL_PROTOCOL_LIMITS } from '../provider/tool-protocol.js'
import { fitTools } from '../provider/tool-budget.js'
import type { McpToolDescriptor } from './protocol.js'
import { BATCH_TOOL_DESCRIPTORS } from './batch-tools.js'

/** The subset of `ctx.tools` this module needs. */
export interface DshToolRegistryLike {
  /**
   * 0.3.0 and later: the entries the viewing scope declares, as
   * `ToolDefinition`s (`name`/`description`/`parameters` are what the
   * projection reads, so the two shapes agree).
   */
  getAll?(scope?: unknown): readonly unknown[]
  /** 0.2.x and earlier: the schema view of the same registry. */
  schemas?(scope?: unknown): readonly unknown[]
}

/**
 * `ctx.tools.schemas()` was retired in 0.3.0; `getAll()` returns the same
 * entries. Reading only the old name turned every bridge dormant on the
 * upgraded host, so both are accepted and `getAll` wins.
 */
function registryReader(
  registry: DshToolRegistryLike,
): ((scope?: unknown) => readonly unknown[]) | undefined {
  if (typeof registry.getAll === 'function') {
    return (scope) => registry.getAll!(scope)
  }
  if (typeof registry.schemas === 'function') {
    return (scope) => registry.schemas!(scope)
  }
  return undefined
}

/** True when the registry can still list the entries the projection reads. */
export function hasDshToolReader(registry: DshToolRegistryLike | undefined): boolean {
  if (registry === undefined) return false
  return typeof registry.getAll === 'function' || typeof registry.schemas === 'function'
}

export interface DshToolSchemaLike {
  readonly name?: unknown
  readonly description?: unknown
  readonly parameters?: unknown
}

export interface ToolProjectionOptions {
  /** Restrict the projection to these tool names (empty/absent = every tool). */
  readonly allowlist?: readonly string[]
  /** Upper bound on projected tools; guards a pathological registry. */
  readonly maxTools?: number
  /**
   * The viewing scope, i.e. the live agent of the DSH session the bridge serves.
   * This is load-bearing: `ctx.tools.schemas()` with no scope answers with the
   * GLOBAL view, and `read`/`write`/`grep`/`pwsh` are no longer in the global
   * layer — the official presets moved them onto the agent plane, so they reach
   * a scope only as ancestor contributions. A scope-less projection therefore
   * hands AGY the UI/memory tools and silently drops every file and shell tool.
   */
  readonly scope?: unknown
  /**
   * When true (and allowlist is not provided), projects only base tools plus any explicitly mounted tools,
   * along with the discovery tool descriptor, keeping prompt schemas lean.
   */
  readonly adaptiveBaseOnly?: boolean
  /** Tool names explicitly mounted in the current session. */
  readonly mountedTools?: ReadonlySet<string>
}

export interface ToolProjectionResult {
  readonly tools: readonly McpToolDescriptor[]
  /**
   * Names dropped by the allowlist, the built-in exclusions, or the cap. The
   * caller cannot tell those three apart from this list alone, which is why the
   * bridge filters the built-ins out before it reports what the model is
   * missing: a cap overflow has to be visible in the log, and for two rounds it
   * was not.
   */
  readonly excluded: readonly string[]
}

/**
 * Tools that must never be projected to AGY. These are either DSH-internal
 * controls that would let AGY steer its own host, or tools whose execution
 * requires a DSH agent identity that an MCP-originated call does not carry.
 *
 * Exported so the bridge can tell "dropped on purpose" apart from "dropped by
 * the cap" when it reports what the model is missing.
 */
export const NEVER_PROJECTED_TOOLS: ReadonlySet<string> = new Set([
  'compress',
  'decompress',
  'search_context',
  'acp_status',
  'acp_cache',
])

/**
 * Test whether a tool name represents an essential base execution or file operation tool.
 * Evaluates dynamically across arbitrary host environments without tying to specific plugins.
 */
export function isBaseDshTool(name: string): boolean {
  if (NEVER_PROJECTED_TOOLS.has(name)) return false
  const lower = name.toLowerCase()
  if (/^(ops_bash|pwsh|bash|cmd|exec|terminal|command|run_command|run_code|execute)$/.test(lower)) return true
  if (/^(ops_inspect_local_file|ops_read_files|ops_grep|read|cat|grep|glob|find|search_files)$/.test(lower)) return true
  if (/^(ops_write_file|ops_edit_file|write|edit|replace|patch)$/.test(lower)) return true
  return false
}

export const DISCOVER_TOOLS_DESCRIPTOR: McpToolDescriptor = Object.freeze({
  name: 'dsh_discover_tools',
  description: 'This tool list is intentionally incomplete: only base execution, file, and search actions are projected to keep every turn cheap, and that is by design, not a failure. If a capability you need is not listed, call dsh_discover_tools with keywords to search the full host registry and mount the matching tool by name. A newly mounted tool joins the top-level tool list on the next turn; it is not a new top-level function on this turn, so do not call mcp_dsh_<tool> for it yet. Call it in this same turn through dsh_call_tool with {"name":"<tool name>","arguments":{...}}. Only after a keyword search returns nothing may you tell the user the host does not provide that capability, so search first whenever you are unsure.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Optional keyword to search across available tool names and descriptions.',
      },
      mount: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional array of specific tool names to mount into the session immediately.',
      },
    },
    additionalProperties: false,
  },
})

export const CALL_TOOL_DESCRIPTOR: McpToolDescriptor = Object.freeze({
  name: 'dsh_call_tool',
  description: 'Call a DSH host tool by its exact registry name with its arguments object. Use this to call a tool that dsh_discover_tools just mounted in the same turn: the client caches the tool list per turn, so the new tool appears as its own top-level function only on the next turn. The call runs through the full DSH host pipeline and returns the tool result.',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Exact DSH tool name, as returned by dsh_discover_tools.',
      },
      arguments: {
        type: 'object',
        additionalProperties: true,
        description: 'Arguments object for the named tool; omit when it takes none.',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
})

const FALLBACK_SCHEMA: Record<string, unknown> = Object.freeze({
  type: 'object',
  properties: {},
  additionalProperties: false,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readSchemaName(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const name = value.name
  return typeof name === 'string' && name.length > 0 ? name : undefined
}

/**
 * Project the registry. `listChanged: false` is advertised to AGY and the
 * endpoint has no server-to-client stream, so AGY caches this list for the
 * turn. A tool mounted after that snapshot is therefore reachable in the same
 * turn through the always-projected `dsh_call_tool` forwarder; it joins the
 * top-level list on the next turn.
 */
/**
 * Check a call's arguments against the projected schema, mechanically.
 *
 * AGY does not honour `required` and sometimes sends the wrong primitive
 * (`{"query":123}` for a string field, `{}` for a call that needs one). Left
 * unchecked, every such call still walks the host guard chain and the approval
 * service before the schema layer rejects it — so the bridge answers first, with
 * the same wording the host uses. Anything this function cannot decide
 * (unknown property, no declared type) is left to DSH: a bridge that guesses
 * would be a second, weaker validator pretending to be the real one.
 */
export function validateToolArguments(schema: unknown, args: unknown): string[] {
  if (!isRecord(schema) || schema.type !== 'object') return []
  const problems: string[] = []
  const given = isRecord(args) ? args : undefined
  if (given === undefined) {
    return [`arguments must be an object, got ${Array.isArray(args) ? 'array' : typeof args}`]
  }
  const required = Array.isArray(schema.required) ? schema.required : []
  for (const key of required) {
    if (typeof key !== 'string') continue
    if (given[key] === undefined) problems.push(`missing required property "${key}"`)
  }
  const properties = isRecord(schema.properties) ? schema.properties : undefined
  if (properties !== undefined) {
    for (const [key, value] of Object.entries(given)) {
      const declared = properties[key]
      if (!isRecord(declared) || value === undefined || value === null) continue
      const expected = declared.type
      if (typeof expected !== 'string') continue
      if (!matchesJsonType(value, expected)) {
        problems.push(`"${key}" must be ${expectedDescriptionOf(expected)}, got ${typeof value}`)
      }
    }
  }
  return problems
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'array': return Array.isArray(value)
    case 'object': return isRecord(value)
    default: return true
  }
}

function expectedDescriptionOf(expected: string): string {
  switch (expected) {
    case 'integer': return 'an integer'
    case 'array': return 'an array'
    default: return `a ${expected}`
  }
}

export function projectDshTools(
  registry: DshToolRegistryLike | undefined,
  options: ToolProjectionOptions = {},
): ToolProjectionResult {
  const excluded: string[] = []
  const maxTools = options.maxTools ?? Number.POSITIVE_INFINITY
  const read = registry === undefined ? undefined : registryReader(registry)
  if (read === undefined) {
    return { tools: [], excluded }
  }
  let raw: readonly unknown[]
  try {
    raw = read(options.scope) ?? []
  } catch {
    return { tools: [], excluded }
  }
  const allow = options.allowlist === undefined || options.allowlist.length === 0
    ? undefined
    : new Set(options.allowlist)

  const seen = new Set<string>()
  const tools: McpToolDescriptor[] = []
  for (const entry of raw) {
    const name = readSchemaName(entry)
    if (name === undefined) continue
    if (seen.has(name)) continue
    seen.add(name)
    if (NEVER_PROJECTED_TOOLS.has(name)) {
      excluded.push(name)
      continue
    }
    if (allow !== undefined && !allow.has(name)) {
      excluded.push(name)
      continue
    }
    if (options.adaptiveBaseOnly === true && allow === undefined) {
      const isBase = isBaseDshTool(name)
      const isMounted = options.mountedTools?.has(name) === true
      if (!isBase && !isMounted) {
        excluded.push(name)
        continue
      }
    }
    if (tools.length >= maxTools) {
      excluded.push(name)
      continue
    }
    const source = entry as DshToolSchemaLike
    let parameters: Record<string, unknown>
    try {
      const sanitized = sanitizeSchema(source.parameters, 0, `tool ${name}.parameters`)
      parameters = isRecord(sanitized) && sanitized.type === 'object' ? sanitized : { ...FALLBACK_SCHEMA }
    } catch {
      // An unsupported keyword must not remove a working tool from the model's
      // view; fall back to an open object and let DSH validate the arguments.
      parameters = { ...FALLBACK_SCHEMA }
    }
    const description = typeof source.description === 'string' ? source.description : ''
    tools.push({
      name,
      description: description.length > TOOL_PROTOCOL_LIMITS.maxDescriptionLength
        ? description.slice(0, TOOL_PROTOCOL_LIMITS.maxDescriptionLength)
        : description,
      inputSchema: parameters,
    })
  }
  if (options.adaptiveBaseOnly === true && allow === undefined) {
    for (const bridgeTool of [DISCOVER_TOOLS_DESCRIPTOR, CALL_TOOL_DESCRIPTOR]) {
      if (seen.has(bridgeTool.name)) continue
      if (tools.length >= maxTools) break
      seen.add(bridgeTool.name)
      tools.push(bridgeTool)
    }
  }
  // Composite batch tools (apply_edits / read_slices): projected like the
  // discovery descriptor — exempt from the base-tool gate, but still subject
  // to the allowlist and the cap. A name the registry already provides wins:
  // dedupe runs before the cap so a registry tool is never reported as both
  // projected and excluded. The literal descriptors go through the same
  // sanitizer as registry schemas, so MCP exposure cannot carry a keyword the
  // structured tool protocol drops.
  for (const descriptor of BATCH_TOOL_DESCRIPTORS) {
    if (seen.has(descriptor.name)) continue
    if (allow !== undefined && !allow.has(descriptor.name)) {
      excluded.push(descriptor.name)
      continue
    }
    if (tools.length >= maxTools) {
      excluded.push(descriptor.name)
      continue
    }
    seen.add(descriptor.name)
    // Same fail-open rule as the registry path above: an unsupported keyword
    // must not take down projection (and with it every tool listed from this
    // call), so the batch schema falls back to an open object.
    let batchParameters: Record<string, unknown>
    try {
      const sanitized = sanitizeSchema(descriptor.inputSchema, 0, `tool ${descriptor.name}.parameters`)
      batchParameters = isRecord(sanitized) && sanitized.type === 'object' ? sanitized : { ...FALLBACK_SCHEMA }
    } catch {
      batchParameters = { ...FALLBACK_SCHEMA }
    }
    tools.push({ ...descriptor, inputSchema: batchParameters })
  }
  const fitted = fitTools(tools)
  fitted.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return { tools: fitted, excluded }
}
