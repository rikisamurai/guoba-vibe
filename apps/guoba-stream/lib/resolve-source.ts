import { setTimeout as delay } from 'node:timers/promises'

import { fxTweetUrl, mapFxTweet, type RawFxResponse } from './fxtwitter.js'
import { isRecord } from './is-record.js'
import {
  mapTweetResult,
  type MappedTweet,
  type RawTweetResult,
  syndicationUrl,
} from './syndication.js'
import { resolveVxTweet } from './vxtwitter.js'

export type ResolveSourceResult = MappedTweet | { ok: false; reason: 'invalid_link' | 'upstream' }

interface PrimaryAttempt {
  result: ResolveSourceResult
  shouldFallback: boolean
  emptyTombstone?: boolean
}

const FALLBACK_TTL_MS = 5 * 60_000
const recentFallbacks = new Map<string, { expires: number; result: MappedTweet }>()

function isRawVariant(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.content_type === 'string' &&
    typeof value.url === 'string' &&
    (value.bitrate === undefined || typeof value.bitrate === 'number')
  )
}

function isRawMedia(value: unknown): boolean {
  if (!isRecord(value) || typeof value.type !== 'string') return false
  if (value.type !== 'video' && value.type !== 'animated_gif') return true
  if (typeof value.media_url_https !== 'string') return false
  if (!isRecord(value.video_info) || !Array.isArray(value.video_info.variants)) return false
  if (
    value.video_info.duration_millis !== undefined &&
    typeof value.video_info.duration_millis !== 'number'
  )
    return false
  return value.video_info.variants.every(isRawVariant)
}

// Some multi-video posts store the same media format inside a JSON-encoded card.
function withCardMedia(raw: unknown): unknown {
  if (!isRecord(raw) || raw.mediaDetails !== undefined) return raw
  const card = raw.card
  if (!isRecord(card) || card.name !== 'unified_card' || !isRecord(card.binding_values)) return raw
  const binding = card.binding_values.unified_card
  if (!isRecord(binding) || typeof binding.string_value !== 'string') return raw
  const data: unknown = JSON.parse(binding.string_value)
  if (!isRecord(data) || !isRecord(data.media_entities)) return raw
  return { ...raw, mediaDetails: Object.values(data.media_entities) }
}

function isRawTweetResult(value: unknown): value is RawTweetResult {
  if (!isRecord(value)) return false
  // eslint-disable-next-line no-underscore-dangle
  const typename = value.__typename
  if (typeof typename !== 'string') return false
  if (typename !== 'Tweet') return true
  return (
    value.mediaDetails === undefined ||
    (Array.isArray(value.mediaDetails) && value.mediaDetails.every(isRawMedia))
  )
}

function isRawFxResponse(value: unknown): value is RawFxResponse {
  return isRecord(value)
}

async function resolvePrimary(tweetId: string, fetchImpl: typeof fetch): Promise<PrimaryAttempt> {
  let response: Response
  try {
    response = await fetchImpl(syndicationUrl(tweetId), {
      headers: { 'user-agent': 'Mozilla/5.0', origin: 'https://platform.twitter.com' },
      signal: AbortSignal.timeout(8000),
    })
  } catch {
    return { result: { ok: false, reason: 'upstream' }, shouldFallback: true }
  }

  if (response.status === 400 || response.status === 404) {
    return { result: { ok: false, reason: 'invalid_link' }, shouldFallback: false }
  }
  if (!response.ok) {
    // Syndication can reject the embed request even for a public video.
    const shouldFallback = response.status === 403 || response.status >= 500
    return { result: { ok: false, reason: 'upstream' }, shouldFallback }
  }

  try {
    const raw = withCardMedia(await response.json())
    if (!isRawTweetResult(raw)) {
      return { result: { ok: false, reason: 'upstream' }, shouldFallback: true }
    }
    const result = mapTweetResult(raw)
    const shouldFallback = !result.ok && result.reason === 'restricted'
    const emptyTombstone =
      shouldFallback &&
      'tombstone' in raw &&
      isRecord(raw.tombstone) &&
      Object.keys(raw.tombstone).length === 0
    return { result, shouldFallback, emptyTombstone }
  } catch {
    return { result: { ok: false, reason: 'upstream' }, shouldFallback: true }
  }
}

async function resolveFxTweet(
  tweetId: string,
  fetchImpl: typeof fetch,
): Promise<MappedTweet | null> {
  try {
    const request = () =>
      fetchImpl(fxTweetUrl(tweetId), {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(8000),
      })
    let response = await request()
    if (response.status === 404) {
      // FxTwitter sometimes returns NOT_FOUND transiently for available videos.
      const error: unknown = await response.json()
      if (!isRecord(error) || error.message !== 'NOT_FOUND') return null
      await delay(500)
      response = await request()
    }
    if (!response.ok) return null
    const raw = await response.json()
    if (!isRawFxResponse(raw)) return null
    const result = mapFxTweet(raw)
    return result.ok ? result : null
  } catch {
    return null
  }
}

export async function resolveTweetSource(
  tweetId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolveSourceResult> {
  const primary = await resolvePrimary(tweetId, fetchImpl)
  // Always check X first. Never reuse old media after a deletion notice.
  const cached = recentFallbacks.get(tweetId)
  if (cached && primary.emptyTombstone && cached.expires > Date.now()) {
    return structuredClone(cached.result)
  }
  recentFallbacks.delete(tweetId)
  if (!primary.shouldFallback) return primary.result
  let fallback = await resolveFxTweet(tweetId, fetchImpl)
  if (!fallback && primary.emptyTombstone) {
    fallback = await resolveVxTweet(tweetId, fetchImpl)
  }
  if (primary.emptyTombstone && fallback?.ok && fallback.tweet.id === tweetId) {
    const oldest = recentFallbacks.keys().next().value
    if (recentFallbacks.size >= 32 && oldest) recentFallbacks.delete(oldest)
    // The API signs each response in place, so keep an unsigned copy.
    recentFallbacks.set(tweetId, {
      expires: Date.now() + FALLBACK_TTL_MS,
      result: structuredClone(fallback),
    })
  }
  return fallback ?? primary.result
}
