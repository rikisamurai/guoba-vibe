# guoba-stream

Private, invite-only downloader for X/Twitter videos and GIFs. Paste a post link,
pick quality, save — including batch download for multi-video posts. Mobile-first.

## How it works

- The browser removes the query string and fragment from the pasted link before
  sending it to `api/resolve`. The original text stays in the input.
- `api/resolve` — validates the `X-Access-Key` header, extracts the post ID from
  the path (x.com / twitter.com / mobile / `/i/status/` / t.co), tries X's syndication
  API first and FxTwitter after restricted or recoverable upstream failures (including
  HTTP 403). It retries a transient FxTwitter `NOT_FOUND` once. If X returned
  an empty tombstone and FxTwitter failed, the server sends only the post ID to
  [VXTwitter](https://github.com/dylanpdx/BetterTwitFix/blob/main/api.md).
  For empty tombstones each instance can reuse up to 32 successful fallback
  results for five minutes. Download links are signed per request (1h TTL).
- `api/download` — verifies the signature (no key needed; the signature is the
  authorization, because `<a>` navigation can't send headers), then streams the
  mp4 from `video.twimg.com` with `Content-Disposition: attachment`. A host
  allowlist plus filename sanitization prevent open-proxy abuse and header
  injection; range requests preserve the upstream `206` response and headers.
- Inline previews and raw-link fallbacks hit X's CDN directly — only actual
  downloads consume our bandwidth.

## Env vars (Vercel project settings; `.env.local` for dev, see `.env.example`)

| Var                       | Meaning                                                        |
| ------------------------- | -------------------------------------------------------------- |
| `ACCESS_KEYS`             | Comma-separated access codes; one per person, delete to revoke |
| `DOWNLOAD_SIGNING_SECRET` | HMAC secret for download links (32+ random chars)              |

## Commands

- `pnpm dev` — Vite + local `/api` bridge (`dev-api-plugin.ts`, dev-only)
- `pnpm test` / `pnpm test:e2e` — Vitest unit suite / Playwright (Desktop Chrome + iPhone 13)
- `pnpm test:e2e:live` — Chromium through the local `/api` bridge with real
  upstream requests; intended for manual or scheduled checks
- `pnpm lint` / `pnpm build`

## Verify video resolution and downloads

The [video recovery fix](https://github.com/rikisamurai/guoba-vibe/commit/abf7c212f6a93103a07d009e814f7111d362ec80)
addressed two independent 403s. Syndication rejected the old embed request,
and the video CDN rejected browser previews carrying the site's referrer.
A successful Fetch can still be followed by a broken preview or a partial file.

1. Run `pnpm test:e2e:live` for the public and fallback samples. To check
   Syndication independently, confirm the public sample returns MP4 variants
   without a request to FxTwitter. A warm instance can reuse fallback media
   for five minutes, so use a fresh server for a cold check.
2. For a multi-video post, check each card and save each file separately.
   Some posts store videos in `unified_card` instead of `mediaDetails`.
3. On the deployed site, verify that **Play preview** advances, then click
   **Save**. For a transfer lasting over 60 seconds, check that the saved
   size matches the full response length and that the file plays to the end.
   The local dev server does not enforce Vercel's function timeout.

Pull requests targeting `main` that touch this app run Lint and Guoba Stream
E2E with mocked responses. Guoba Stream Live E2E runs separately on a
schedule or by manual dispatch against the selected branch.

## Watch the Live E2E

The default `pnpm test:e2e:live` command runs headless. The following modes show
the same Live E2E against real Syndication and FxTwitter responses, using only the
temporary access code and signing secret from `playwright.live.config.ts`.

Install Chromium once if it is not already available:

```bash
pnpm --filter guoba-stream exec playwright install chromium
```

### 1. Step through with Playwright Inspector

```bash
pnpm --filter guoba-stream exec playwright test \
  --config playwright.live.config.ts \
  --debug
```

This opens a headed browser plus Playwright Inspector. Use Resume (F8), Pause
(F8), and Step over (F10) to move through access-code entry, the real resolve
request, and the result assertions. The Inspector highlights the currently
paused source line and call log:

![Live E2E paused in Playwright Inspector](docs/live-e2e/debug-inspector.png)

### 2. Watch the test run in a browser

```bash
pnpm --filter guoba-stream exec playwright test \
  --config playwright.live.config.ts \
  --headed
```

This runs both live scenarios at normal speed while keeping Chromium visible.
The resolved tweet, video card, quality selector, preview, and signed Save link
appear in the real application UI:

![Live E2E showing a resolved tweet](docs/live-e2e/headed-resolved-tweet.png)

### 3. Explore and rerun with UI Mode

```bash
pnpm --filter guoba-stream exec playwright test \
  --config playwright.live.config.ts \
  --ui
```

UI Mode lets you run one scenario at a time and inspect its action timeline,
browser snapshots, source, console, and network requests:

![Live E2E result in Playwright UI Mode](docs/live-e2e/ui-mode-run.png)

These commands call external services and can fail because of X rate limits,
upstream outages, or deleted test posts. They do not use production credentials
and the public sample checks preview playback and downloads the MP4 to verify its size.

## Known limits

- VXTwitter supplies one MP4 rendition per video. If all available sources fail,
  the resolver preserves the original Syndication error.
- Batch download fires N separate downloads; browsers may ask once for
  multi-download permission (iOS Safari confirms each file).
