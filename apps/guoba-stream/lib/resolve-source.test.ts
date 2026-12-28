import { describe, expect, it, vi } from 'vitest'

import fxVideoTweet from './fixtures/fx-video-tweet.json' with { type: 'json' }
import videoTweet from './fixtures/video-tweet.json' with { type: 'json' }
import { resolveTweetSource } from './resolve-source.js'

const TWEET_ID = '1585341984679469056'

function tombstone() {
  return Response.json({ __typename: 'TweetTombstone', tombstone: {} })
}

function mockFetch(): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>()
}

describe('resolveTweetSource', () => {
  it('returns syndication media without calling the fallback', async () => {
    const fetchImpl = mockFetch().mockResolvedValueOnce(Response.json(videoTweet))

    const result = await resolveTweetSource(TWEET_ID, fetchImpl)

    expect(result.ok).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [, init] = fetchImpl.mock.calls[0]
    expect(new Headers(init?.headers).get('origin')).toBe('https://platform.twitter.com')
  })

  it('reads all videos from a unified card when mediaDetails is missing', async () => {
    const video = videoTweet.mediaDetails[0]
    const card = { media_entities: { first: video, second: video } }
    const fetchImpl = mockFetch().mockResolvedValueOnce(
      Response.json({
        __typename: 'Tweet',
        id_str: TWEET_ID,
        card: {
          name: 'unified_card',
          binding_values: { unified_card: { string_value: JSON.stringify(card) } },
        },
      }),
    )

    const result = await resolveTweetSource(TWEET_ID, fetchImpl)
    if (!result.ok) throw new Error(result.reason)
    expect(result.tweet.media.map((media) => media.index)).toEqual([0, 1])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('falls back when syndication reports a restricted tweet', async () => {
    const fetchImpl = mockFetch()
      .mockResolvedValueOnce(Response.json({ __typename: 'TweetTombstone' }))
      .mockResolvedValueOnce(Response.json(fxVideoTweet))

    const result = await resolveTweetSource(TWEET_ID, fetchImpl)

    expect(result.ok).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['network failure', new TypeError('fetch failed')],
    ['forbidden response', Response.json({ error: 'Forbidden.' }, { status: 403 })],
    ['server failure', new Response('down', { status: 503 })],
    [
      'malformed payload',
      Response.json({
        __typename: 'Tweet',
        mediaDetails: [{ type: 'video', media_url_https: 'x', video_info: {} }],
      }),
    ],
    ['malformed media collection', Response.json({ __typename: 'Tweet', mediaDetails: 'invalid' })],
    [
      'malformed video item',
      Response.json({
        __typename: 'Tweet',
        mediaDetails: [{ type: 'video', media_url_https: 'x' }],
      }),
    ],
  ])('falls back after a recoverable syndication %s', async (_label, primaryFailure) => {
    const fetchImpl = mockFetch()
    if (primaryFailure instanceof Error) fetchImpl.mockRejectedValueOnce(primaryFailure)
    else fetchImpl.mockResolvedValueOnce(primaryFailure)
    fetchImpl.mockResolvedValueOnce(Response.json(fxVideoTweet))

    const result = await resolveTweetSource(TWEET_ID, fetchImpl)

    expect(result.ok).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('recovers from a transient FxTwitter NOT_FOUND for the same post', async () => {
    const id = fxVideoTweet.tweet.id
    const fetchImpl = mockFetch()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ code: 404, message: 'NOT_FOUND' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json(fxVideoTweet))

    await expect(resolveTweetSource(id, fetchImpl)).resolves.toMatchObject({
      ok: true,
      tweet: { id },
    })
    expect(fetchImpl.mock.calls.slice(1).map(([url]) => url)).toEqual([
      `https://api.fxtwitter.com/status/${id}`,
      `https://api.fxtwitter.com/status/${id}`,
    ])
  })

  it('reuses successful fallback media briefly without sharing mutable signed URLs', async () => {
    const id = '101'
    const fetchImpl = mockFetch()
      .mockResolvedValueOnce(tombstone())
      .mockResolvedValueOnce(Response.json({ tweet: { ...fxVideoTweet.tweet, id } }))
      .mockResolvedValueOnce(tombstone())
      .mockResolvedValueOnce(tombstone())
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))

    const first = await resolveTweetSource(id, fetchImpl)
    if (!first.ok) throw new Error(first.reason)
    first.tweet.media[0].variants[0].downloadUrl = 'signed-for-first-request'
    const second = await resolveTweetSource(id, fetchImpl)
    if (!second.ok) throw new Error(second.reason)
    expect(second.tweet.media[0].variants[0].downloadUrl).toBe('')
    expect(fetchImpl).toHaveBeenCalledTimes(3)

    vi.useFakeTimers()
    try {
      vi.advanceTimersByTime(301_000)
      await expect(resolveTweetSource(id, fetchImpl)).resolves.toEqual({
        ok: false,
        reason: 'restricted',
      })
      expect(fetchImpl).toHaveBeenCalledTimes(6)
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards cached media if the primary starts returning a notice', async () => {
    const id = '102'
    const notice = { __typename: 'TweetTombstone', tombstone: { text: { text: 'Deleted' } } }
    const fetchImpl = mockFetch()
      .mockResolvedValueOnce(tombstone())
      .mockResolvedValueOnce(Response.json({ tweet: { ...fxVideoTweet.tweet, id } }))
      .mockResolvedValueOnce(Response.json(notice))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))

    await expect(resolveTweetSource(id, fetchImpl)).resolves.toMatchObject({ ok: true })
    await expect(resolveTweetSource(id, fetchImpl)).resolves.toEqual({
      ok: false,
      reason: 'restricted',
    })
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it('uses VXTwitter for an empty tombstone after both FxTwitter attempts fail', async () => {
    const id = '103'
    const src = 'https://video.twimg.com/vid/720x720/one.mp4?tag=29'
    const item = { type: 'video', url: src, duration_millis: 193747 }
    const data = {
      tweetID: id,
      user_screen_name: 'sample',
      media_extended: [
        { type: 'image', url: 'https://pbs.twimg.com/photo.jpg' },
        item,
        { ...item, url: src.replace('one', 'two') },
      ],
    }
    const fetchImpl = mockFetch()
      .mockResolvedValueOnce(tombstone())
      .mockResolvedValueOnce(Response.json({ message: 'NOT_FOUND' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ message: 'NOT_FOUND' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(tombstone())

    const result = await resolveTweetSource(id, fetchImpl)
    expect(result).toMatchObject({
      ok: true,
      tweet: {
        id,
        authorHandle: 'sample',
        media: [
          { index: 0, durationMs: 193747, variants: [{ label: '720p', rawUrl: src }] },
          { index: 1, variants: [{ rawUrl: src.replace('one', 'two') }] },
        ],
      },
    })
    expect(fetchImpl.mock.calls[3][0]).toBe('https://api.vxtwitter.com/i/status/103')
    await expect(resolveTweetSource(id, fetchImpl)).resolves.toEqual(result)
    expect(fetchImpl).toHaveBeenCalledTimes(5)
  })

  it.each([
    ['999', 'https://video.twimg.com/vid/wrong-post.mp4'],
    ['104', 'https://video.twimg.com.example.org/vid/not-trusted.mp4'],
    ['104', 'https://video.twimg.com/vid/playlist.m3u8'],
  ])('rejects mismatched or unusable VXTwitter media %s %s', async (tweetID, url) => {
    const fetchImpl = mockFetch()
      .mockResolvedValueOnce(tombstone())
      .mockRejectedValueOnce(new TypeError('network error'))
      .mockResolvedValueOnce(Response.json({ tweetID, media_extended: [{ type: 'video', url }] }))
    await expect(resolveTweetSource('104', fetchImpl)).resolves.toEqual({
      ok: false,
      reason: 'restricted',
    })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('stops after one NOT_FOUND retry and preserves the primary failure', async () => {
    const fetchImpl = mockFetch()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockImplementation(async () =>
        Response.json({ code: 404, message: 'NOT_FOUND' }, { status: 404 }),
      )

    await expect(resolveTweetSource(TWEET_ID, fetchImpl)).resolves.toEqual({
      ok: false,
      reason: 'upstream',
    })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['400 response', new Response('bad', { status: 400 }), 'invalid_link'],
    ['404 response', new Response('missing', { status: 404 }), 'invalid_link'],
    ['429 response', new Response('slow down', { status: 429 }), 'upstream'],
    ['tweet without video', Response.json({ __typename: 'Tweet', id_str: TWEET_ID }), 'no_video'],
  ] as const)('does not fall back after a terminal %s', async (_label, response, reason) => {
    const fetchImpl = mockFetch().mockResolvedValueOnce(response)

    await expect(resolveTweetSource(TWEET_ID, fetchImpl)).resolves.toEqual({ ok: false, reason })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['restricted', Response.json({ __typename: 'TweetTombstone' }), 'restricted'],
    ['upstream', new Response('down', { status: 503 }), 'upstream'],
    [
      'upstream after malformed payload',
      Response.json({ __typename: 'Tweet', mediaDetails: 'invalid' }),
      'upstream',
    ],
  ] as const)(
    'preserves the primary %s error when the fallback fails',
    async (_label, primaryResponse, reason) => {
      const fetchImpl = mockFetch()
        .mockResolvedValueOnce(primaryResponse)
        .mockResolvedValueOnce(new Response('missing', { status: 404 }))

      await expect(resolveTweetSource(TWEET_ID, fetchImpl)).resolves.toEqual({ ok: false, reason })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    },
  )
})
