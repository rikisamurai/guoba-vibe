import { isRecord } from './is-record.js'
import { mapVariants, type MappedTweet } from './syndication.js'
import type { MediaItem } from './types.js'

function imageUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  return URL.parse(value)?.origin === 'https://pbs.twimg.com' ? value : ''
}

// https://github.com/dylanpdx/BetterTwitFix/blob/main/api.md
export async function resolveVxTweet(
  tweetId: string,
  fetchImpl: typeof fetch,
): Promise<MappedTweet | null> {
  try {
    const response = await fetchImpl(`https://api.vxtwitter.com/i/status/${tweetId}`, {
      headers: { 'user-agent': 'guoba-stream/0.1', accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return null
    const raw = await response.json()
    if (!isRecord(raw) || raw.tweetID !== tweetId || !Array.isArray(raw.media_extended)) return null

    const media: MediaItem[] = []
    for (const item of raw.media_extended) {
      if (!isRecord(item) || item.type !== 'video' || typeof item.url !== 'string') continue
      const url = URL.parse(item.url)
      if (
        url?.protocol !== 'https:' ||
        url.host !== 'video.twimg.com' ||
        !url.pathname.endsWith('.mp4')
      )
        continue
      const duration = item.duration_millis
      // VX returns a single rendition. The reported source size can differ from the MP4.
      media.push({
        index: media.length,
        kind: 'video',
        thumbnailUrl: imageUrl(item.thumbnail_url),
        durationMs: typeof duration === 'number' && duration > 0 ? duration : null,
        variants: mapVariants([{ content_type: 'video/mp4', url: url.href }], 'video'),
      })
    }
    if (!media.length) return null
    return {
      ok: true,
      tweet: {
        id: tweetId,
        authorName: typeof raw.user_name === 'string' ? raw.user_name : '',
        authorHandle: typeof raw.user_screen_name === 'string' ? raw.user_screen_name : '',
        avatarUrl: imageUrl(raw.user_profile_image_url),
        text: typeof raw.text === 'string' ? raw.text : '',
        media,
      },
    }
  } catch {
    return null
  }
}
