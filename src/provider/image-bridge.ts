import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AttachmentStore,
  ImageAttachmentRef,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import { dshHome } from '../dsh-home.js'
import { serializeAgyPrompt, serializeAgyTurnPrompt } from './serialize.js'

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
/** Placeholder media type for a history image of an unsupported kind. */
export const FALLBACK_IMAGE_MEDIA_TYPE: AgyImageMediaType = 'image/png'
export const DEFAULT_IMAGE_MAX_BYTES = 8 * 1024 * 1024
export const DEFAULT_IMAGE_MAX_COUNT = 4
export type AgyImageMediaType = typeof IMAGE_MEDIA_TYPES[number]

/**
 * Images carried by the turn being answered are staged into a per-request temp
 * directory and counted against `DEFAULT_IMAGE_MAX_COUNT`. Images from earlier
 * turns are not: the request only accepts a handful of new ones, and rewriting
 * every historical attachment on every turn is pure cost. They are materialized
 * once into this stable cache instead, so their placeholder can still be opened
 * on demand by AGY's view_file tool (or by the user in Explorer) long after the
 * turn that uploaded them is over.
 */
export function imageHistoryCacheDir(): string {
  return join(dshHome(), 'agy-cli', 'image-cache')
}

/** The cache is a runtime write: without a data root, say so in bridge vocabulary. */
function historyCacheDirOrThrow(): string {
  try {
    return imageHistoryCacheDir()
  } catch (error) {
    throw new AgyImageBridgeError(
      'Cannot cache history images: DSH_HOME is not set. Set DSH_HOME to the DSH data root '
      + '(or start agy-cli from DSH) and retry.',
      'IMAGE_STAGING_FAILED',
      { cause: error },
    )
  }
}

const IMAGE_HISTORY_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

export type AgyImageBridgeErrorCode =
  | 'IMAGE_ATTACHMENT_UNAVAILABLE'
  | 'IMAGE_AGENT_UNSUPPORTED'
  | 'IMAGE_READ_FAILED'
  | 'IMAGE_UNSUPPORTED_MEDIA_TYPE'
  | 'IMAGE_SIZE_LIMIT'
  | 'IMAGE_STAGING_FAILED'

export class AgyImageBridgeError extends Error {
  constructor(message: string, readonly code: AgyImageBridgeErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AgyImageBridgeError'
  }
}

export type AgyImageAttachmentStore = Pick<AttachmentStore, 'readImage'>

export interface PreparedAgyPrompts {
  fullPrompt: string
  /** Precomputed only when image placeholders are present; text-only keeps the old lazy path. */
  turnPrompt: string | undefined
  /** Temp directory holding this turn's images; removed as soon as the turn ends. */
  imageDirectory: string | undefined
  /** Stable cache holding earlier turns' images; never removed by a turn. */
  imageCacheDirectory: string | undefined
  /** Exact staged files used to validate the model's view_file events on this turn's images. */
  imagePaths: readonly string[]
  /** True when this request replaced at least one image block with a placeholder. */
  bridgeActive: boolean
  /** True when the turn being answered itself carries image blocks. */
  turnHasImages: boolean
  cleanup: () => Promise<void>
}

interface StagedImage {
  /** Materialized file, or undefined when an earlier turn's image could not be cached. */
  path: string | undefined
  mediaType: AgyImageMediaType
  width: number
  height: number
  /** 'current' staged this turn, 'history' cached from an earlier turn, 'overflow' this message but past the staging cap. */
  kind: 'current' | 'history' | 'overflow'
}

export interface ImageBridgeOptions {
  enabled: boolean
  /** Whether this route may read staged images with AGY's view_file tool. */
  agentCanViewFile: boolean
  attachmentStore: AgyImageAttachmentStore | undefined
  signal?: AbortSignal
  maxBytes?: number
  maxCount?: number
  /** Drop `role === 'tool'` messages from the incremental turn prompt. */
  skipToolResults?: boolean
}

const EXTENSIONS: Record<AgyImageMediaType, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

function imageRefsOf(content: readonly ContentBlock[], output: ImageAttachmentRef[] = []): ImageAttachmentRef[] {
  for (const block of content) {
    if (block.type === 'image') output.push(block.attachment)
  }
  return output
}

function imageKey(ref: ImageAttachmentRef): string {
  return String(ref.attachmentId)
}

function mediaTypeOf(value: string): value is AgyImageMediaType {
  return (IMAGE_MEDIA_TYPES as readonly string[]).includes(value)
}

function placeholderFor(image: StagedImage): string {
  const meta = `media_type=${image.mediaType} width=${image.width} height=${image.height}`
  const marker = image.kind === 'overflow' ? 'current_turn_overflow' : 'earlier_turn'
  if (image.kind === 'current' && image.path !== undefined) {
    return `[IMAGE_ATTACHMENT file=${image.path} ${meta}]`
  }
  if (image.path === undefined) {
    return `[IMAGE_ATTACHMENT ${meta} ${marker}=unavailable]`
  }
  return `[IMAGE_ATTACHMENT file=${image.path} ${meta} ${marker}=cached]`
}

function replaceImageBlocks(content: readonly ContentBlock[], images: ReadonlyMap<string, StagedImage>): ContentBlock[] {
  return content.map(block => {
    if (block.type === 'image') {
      const image = images.get(imageKey(block.attachment))
      if (image === undefined) {
        throw new AgyImageBridgeError('Image attachment was not staged', 'IMAGE_STAGING_FAILED')
      }
      return { type: 'text', text: placeholderFor(image) }
    }
    return block
  })
}

function replaceMessageImages(messages: readonly RequestMessage[], images: ReadonlyMap<string, StagedImage>): RequestMessage[] {
  return messages.map(message => ({
    ...message,
    content: replaceImageBlocks(message.content, images),
  }))
}

function validateStoredImage(
  requested: ImageAttachmentRef,
  stored: StoredImageAttachment,
): { mediaType: AgyImageMediaType } {
  const ref = stored.ref
  if (String(ref.attachmentId) !== String(requested.attachmentId)) {
    throw new AgyImageBridgeError('Attachment store returned a different image reference', 'IMAGE_READ_FAILED')
  }
  if (!mediaTypeOf(ref.mediaType)) {
    throw new AgyImageBridgeError(
      `Unsupported image media type: ${ref.mediaType}`,
      'IMAGE_UNSUPPORTED_MEDIA_TYPE',
    )
  }
  if (stored.data.byteLength !== ref.bytes || ref.bytes !== requested.bytes) {
    throw new AgyImageBridgeError('Image attachment byte length failed verification', 'IMAGE_READ_FAILED')
  }
  return { mediaType: ref.mediaType }
}

async function stageImages(
  refs: readonly ImageAttachmentRef[],
  options: ImageBridgeOptions,
): Promise<{
  directory: string | undefined
  images: ReadonlyMap<string, StagedImage>
  overflow: readonly ImageAttachmentRef[]
  cleanup: () => Promise<void>
}> {
  const store = options.attachmentStore
  if (store === undefined) {
    throw new AgyImageBridgeError(
      'Image input requires an available DSH AttachmentStore; configure text-only mode or install the attachment service',
      'IMAGE_ATTACHMENT_UNAVAILABLE',
    )
  }
  const maxBytes = options.maxBytes ?? DEFAULT_IMAGE_MAX_BYTES
  const maxCount = options.maxCount ?? DEFAULT_IMAGE_MAX_COUNT
  const uniqueRefs = [...new Map(refs.map(ref => [imageKey(ref), ref])).values()]
  // The byte budget covers every image of the turn being answered, including the
  // ones that will overflow to the stable cache, so slicing cannot dilute it.
  const totalBytes = uniqueRefs.reduce((sum, ref) => sum + ref.bytes, 0)
  if (totalBytes > maxBytes) {
    throw new AgyImageBridgeError(
      `Image attachments exceed the ${maxBytes}-byte staging limit`,
      'IMAGE_SIZE_LIMIT',
    )
  }
  const stagedRefs = uniqueRefs.slice(0, maxCount)
  const overflowRefs = uniqueRefs.slice(maxCount)
  if (stagedRefs.length === 0) {
    return { directory: undefined, images: new Map(), overflow: overflowRefs, cleanup: async () => undefined }
  }

  let directory: string | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), 'dsh-agy-image-'))
    const images = new Map<string, StagedImage>()
    for (const [index, ref] of stagedRefs.entries()) {
      let stored: StoredImageAttachment
      try {
        stored = await store.readImage(ref, options.signal)
      } catch (error) {
        if (error instanceof AgyImageBridgeError) throw error
        throw new AgyImageBridgeError('AttachmentStore could not read the image', 'IMAGE_READ_FAILED', { cause: error })
      }
      const validation = validateStoredImage(ref, stored)
      const path = join(directory, `image-${index}-${randomUUID()}${EXTENSIONS[validation.mediaType]}`)
      await writeFile(path, stored.data, { flag: 'wx', mode: 0o600 })
      images.set(imageKey(ref), {
        path,
        mediaType: validation.mediaType,
        width: stored.ref.width,
        height: stored.ref.height,
        kind: 'current',
      })
    }

    let cleaned = false
    const cleanup = async (): Promise<void> => {
      if (cleaned || directory === undefined) return
      cleaned = true
      await rm(directory, { recursive: true, force: true })
    }
    return { directory, images, overflow: overflowRefs, cleanup }
  } catch (error) {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    if (error instanceof AgyImageBridgeError) throw error
    throw new AgyImageBridgeError(
      `Could not stage image attachments: ${error instanceof Error ? error.message : String(error)}`,
      'IMAGE_STAGING_FAILED',
      { cause: error },
    )
  }
}

function cacheFileName(ref: ImageAttachmentRef, mediaType: AgyImageMediaType): string {
  return `${String(ref.attachmentId).replace(/[^A-Za-z0-9._-]/g, '_')}${EXTENSIONS[mediaType]}`
}

let cachePruned = false

/** Best-effort age-based pruning; a stale cache file costs disk, never correctness. */
async function pruneImageHistoryCache(cacheDir: string): Promise<void> {
  if (cachePruned) return
  cachePruned = true
  try {
    const entries = await readdir(cacheDir)
    const now = Date.now()
    for (const entry of entries) {
      const path = join(cacheDir, entry)
      const info = await stat(path).catch(() => undefined)
      if (info !== undefined && info.isFile() && now - info.mtimeMs > IMAGE_HISTORY_CACHE_MAX_AGE_MS) {
        await rm(path, { force: true }).catch(() => undefined)
      }
    }
  } catch {
    // No cache directory yet, or it is unreadable: the bridge still works, it
    // just has nothing to reuse.
  }
}

/**
 * Materialize earlier turns' images into the stable cache. A failure here is not
 * fatal on purpose: one unreadable attachment must not resurrect the very
 * problem this path exists to fix, so it degrades to a placeholder that says
 * `earlier_turn=unavailable` instead of failing the whole request. Current-turn
 * overflow images share this stable cache; only their placeholder marker differs.
 */
async function cacheImages(
  refs: readonly ImageAttachmentRef[],
  options: ImageBridgeOptions,
  cacheDir: string,
  kind: 'history' | 'overflow',
): Promise<Map<string, StagedImage>> {
  const images = new Map<string, StagedImage>()
  const store = options.attachmentStore
  await pruneImageHistoryCache(cacheDir)
  for (const ref of refs) {
    const key = imageKey(ref)
    if (!mediaTypeOf(ref.mediaType)) {
      // An unsupported media type degrades to the same unavailable placeholder
      // as an unreadable attachment: omitting the entry would make
      // replaceImageBlocks throw IMAGE_STAGING_FAILED for every later turn of
      // this conversation ("one unreadable attachment must not be fatal").
      images.set(key, { path: undefined, mediaType: FALLBACK_IMAGE_MEDIA_TYPE, width: ref.width ?? 0, height: ref.height ?? 0, kind })
      continue
    }
    const mediaType = ref.mediaType
    const width = ref.width ?? 0
    const height = ref.height ?? 0
    if (store === undefined) {
      images.set(key, { path: undefined, mediaType, width, height, kind })
      continue
    }
    const path = join(cacheDir, cacheFileName(ref, mediaType))
    try {
      await mkdir(cacheDir, { recursive: true })
      if ((await stat(path).catch(() => undefined)) === undefined) {
        const stored = await store.readImage(ref, options.signal)
        await writeFile(path, stored.data, { flag: 'w', mode: 0o600 })
      }
      images.set(key, { path, mediaType, width, height, kind })
    } catch {
      images.set(key, { path: undefined, mediaType, width, height, kind })
    }
  }
  return images
}

function lastAssistantIndex(messages: readonly RequestMessage[]): number {
  let index = -1
  messages.forEach((message, at) => {
    if (message.role === 'assistant') index = at
  })
  return index
}

function lastUserIndex(messages: readonly RequestMessage[]): number {
  let index = -1
  messages.forEach((message, at) => {
    if (message.role === 'user') index = at
  })
  return index
}

/**
 * Prepare text prompts for the experimental file bridge.
 *
 * Only the turn being answered is staged: the place budget belongs to one
 * message, and a conversation accumulates images forever, so counting the whole
 * replayed history used to kill every later turn once a fifth image existed.
 * Earlier turns keep a placeholder that still points at a real file under
 * `imageHistoryCacheDir()`, so nothing is thrown away — the model's view_file
 * call can open it the moment it actually needs it, one turn or fifty turns
 * later, and the user can open the same path in Explorer.
 */
export async function prepareAgyPrompts(
  options: Pick<GenerateOptions, 'messages' | 'system'>,
  bridgeOptions: ImageBridgeOptions,
): Promise<PreparedAgyPrompts> {
  const anyImage = imageRefsOf(options.messages.flatMap(message => message.content))
  if (anyImage.length === 0 || !bridgeOptions.enabled) {
    return {
      fullPrompt: serializeAgyPrompt(options),
      turnPrompt: undefined,
      imageDirectory: undefined,
      imageCacheDirectory: undefined,
      imagePaths: [],
      bridgeActive: false,
      turnHasImages: false,
      cleanup: async () => undefined,
    }
  }
  // The turn being answered is what follows the last assistant message, bounded
  // by the last user message: a user message that never got a reply must not keep
  // occupying this turn's staging budget. `serializeAgyTurnPrompt` slices at the
  // same assistant boundary.
  const turnStart = lastAssistantIndex(options.messages) + 1
  const currentStart = Math.max(turnStart, lastUserIndex(options.messages))
  const currentRefs: ImageAttachmentRef[] = []
  const historyRefs: ImageAttachmentRef[] = []
  options.messages.forEach((message, index) => {
    const bucket = index >= currentStart ? currentRefs : historyRefs
    for (const ref of imageRefsOf(message.content)) bucket.push(ref)
  })

  // Only a turn that itself carries images needs staged pixels; a history-only
  // turn keeps its cached placeholders and must not be rejected.
  if (currentRefs.length > 0 && !bridgeOptions.agentCanViewFile) {
    throw new AgyImageBridgeError(
      'Experimental image input requires a route whose policy allows view_file on staged images',
      'IMAGE_AGENT_UNSUPPORTED',
    )
  }

  const staged = currentRefs.length === 0
    ? {
        directory: undefined as string | undefined,
        images: new Map<string, StagedImage>(),
        overflow: [] as readonly ImageAttachmentRef[],
        cleanup: async (): Promise<void> => undefined,
      }
    : await stageImages(currentRefs, bridgeOptions)
  let historyCacheDir: string | undefined
  let history: Map<string, StagedImage>
  if (historyRefs.length === 0) {
    history = new Map()
  } else {
    historyCacheDir = historyCacheDirOrThrow()
    history = await cacheImages(historyRefs, bridgeOptions, historyCacheDir, 'history')
  }
  let overflowCacheDir: string | undefined
  let overflowImages = new Map<string, StagedImage>()
  if (staged.overflow.length > 0) {
    // Best effort, unlike the earlier-turn cache: the images that did not fit the
    // turn's place budget must never turn a working turn into a hard failure, so a
    // missing cache root degrades them to an unavailable placeholder instead.
    try {
      overflowCacheDir = imageHistoryCacheDir()
    } catch {
      overflowCacheDir = undefined
    }
    overflowImages = overflowCacheDir === undefined
      ? new Map(staged.overflow.map(ref => [
          imageKey(ref),
          {
            path: undefined,
            mediaType: mediaTypeOf(ref.mediaType) ? ref.mediaType : FALLBACK_IMAGE_MEDIA_TYPE,
            width: ref.width ?? 0,
            height: ref.height ?? 0,
            kind: 'overflow' as const,
          },
        ]))
      : await cacheImages(staged.overflow, bridgeOptions, overflowCacheDir, 'overflow')
  }
  const images = new Map<string, StagedImage>([...history, ...overflowImages, ...staged.images])
  try {
    const messages = replaceMessageImages(options.messages, images)
    return {
      fullPrompt: serializeAgyPrompt({
        ...(options.system === undefined ? {} : { system: options.system }),
        messages,
      }),
      turnPrompt: serializeAgyTurnPrompt({ messages }, { skipToolResults: bridgeOptions.skipToolResults === true }),
      imageDirectory: staged.directory,
      imageCacheDirectory: historyCacheDir ?? overflowCacheDir,
      imagePaths: [...images.values()].flatMap(image => (image.path === undefined ? [] : [image.path])),
      bridgeActive: true,
      turnHasImages: currentRefs.length > 0,
      cleanup: staged.cleanup,
    }
  } catch (error) {
    await staged.cleanup()
    throw error
  }
}
