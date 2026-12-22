import { readFile } from 'node:fs/promises'

import { expect, test, type Page } from '@playwright/test'

import type { ResolvedTweet } from '../lib/types'
import { LIVE_ACCESS_KEY } from './environment'

const SAMPLES = [
  {
    name: 'public video post',
    url: 'https://x.com/elonmusk/status/1585341984679469056',
    tweetId: '1585341984679469056',
    authorHandle: 'elonmusk',
  },
  {
    name: 'sensitive video post',
    // Also used by yt-dlp's Twitter tests; syndication returns a tombstone, so FxTwitter is required.
    url: 'https://x.com/s2FAKER/status/1621117700482416640',
    tweetId: '1621117700482416640',
    authorHandle: 's2FAKER',
  },
] as const

function hasTweet(value: unknown): value is { tweet: ResolvedTweet } {
  return typeof value === 'object' && value !== null && 'tweet' in value
}

async function unlock(page: Page): Promise<void> {
  await page.goto('/')
  const pingResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname === '/api/resolve' && url.searchParams.get('ping') === '1'
  })
  await page.getByPlaceholder('Access code').fill(LIVE_ACCESS_KEY)
  await page.getByRole('button', { name: 'Unlock' }).click()
  expect((await pingResponse).status()).toBe(204)
  await expect(page.getByPlaceholder('https://x.com/…/status/…')).toBeVisible()
}

for (const sample of SAMPLES) {
  test(`resolves a live ${sample.name}`, async ({ page }) => {
    await unlock(page)
    const resolveResponse = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === '/api/resolve' && url.searchParams.has('url')
    })

    await page.getByPlaceholder('https://x.com/…/status/…').fill(sample.url)
    await page.getByRole('button', { name: 'Fetch' }).click()

    const response = await resolveResponse
    expect(response.status(), `${sample.url}: ${await response.text()}`).toBe(200)
    const body = await response.json()
    if (!hasTweet(body)) throw new Error('expected tweet in live resolve response')
    expect(body.tweet.id).toBe(sample.tweetId)
    expect(body.tweet.authorHandle).toBe(sample.authorHandle)
    expect(body.tweet.media.length).toBeGreaterThan(0)
    expect(body.tweet.media[0].variants.length).toBeGreaterThan(0)
    expect(body.tweet.media[0].variants[0].label).not.toBe('')
    expect(body.tweet.media[0].variants[0].rawUrl).toMatch(/^https:\/\/video\.twimg\.com\//)
    expect(body.tweet.media[0].variants[0].downloadUrl).toContain('/api/download?')

    await expect(page.getByText(`@${sample.authorHandle}`)).toBeVisible()
    await expect(page.getByRole('article')).toHaveCount(body.tweet.media.length)
    await expect(page.getByRole('button', { name: 'Play preview' }).first()).toBeVisible()
    const resultImages = page.locator('section img, article img')
    await expect(resultImages).toHaveCount(body.tweet.media.length + 1)
    await expect
      .poll(() =>
        resultImages.evaluateAll((images) =>
          images.every((image) => image.complete && image.naturalWidth > 0),
        ),
      )
      .toBe(true)
    await expect(page.getByRole('link', { name: 'Save' }).first()).toHaveAttribute(
      'href',
      /\/api\/download\?/,
    )
    if (sample.name === 'public video post') {
      const preview = page.waitForResponse(body.tweet.media[0].variants[0].rawUrl)
      await page.getByRole('button', { name: 'Play preview' }).click()
      const mediaResponse = await preview
      expect(mediaResponse.ok(), String(mediaResponse.status())).toBe(true)
      await expect
        .poll(() => page.locator('video').evaluate((video) => video.currentTime))
        .toBeGreaterThan(0)

      const download = page.waitForEvent('download')
      await page.getByRole('link', { name: 'Save' }).click()
      const file = await download
      expect(file.suggestedFilename()).toBe(`${sample.authorHandle}_${sample.tweetId}.mp4`)
      const bytes = await readFile(await file.path())
      expect(bytes.toString('ascii', 4, 8)).toBe('ftyp')
      const headers = mediaResponse.headers()
      const total = headers['content-range']?.split('/')[1] ?? headers['content-length']
      expect(bytes.length).toBe(Number(total))
    }
  })
}
