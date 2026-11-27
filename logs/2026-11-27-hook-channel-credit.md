# Channel credit pill on the hook

**Type:** feature

## What changed and why
The user wants every clip to credit the source YouTube channel, like their reference (a yellow pill with "@Suliselalu" under the headline). The hook headline now ends with that pill:
- `fetchVideoMeta` keeps `channelTag` = `channelTagText(uploader_id, channel ?? uploader)`: the `@handle` when yt-dlp gives one, else the channel's display name as is. No invented handle, since a wrong `@` would credit someone else.
- `DetectionService.getChannelTag(videoUrl)` reads it from the metadata cache, else does one yt-dlp call; failures return `""`. `RenderService.renderSelectedClips` asks once per batch (web and poller) and passes it to `buildHookTitleAss`.
- `buildHookTitleAss(..., channelTag)` draws a rounded yellow pill (ASS bezier drawing; width from a per-character estimate) with the name in black bold, below the headline. Headline + pill are centered together in the band and kept 40px off the bottom. The text is YouTube-supplied, so it goes through `escapeAssText`.

Follow-up (same day, user asked): clips without a hook headline get the credit too. `buildClipAssFile(..., credit)` adds a smaller pill (shared `channelPillEvents` helper) centered at the top of the whole clip, just below the Shorts/TikTok top bar, on layers above the captions. `renderClip` now writes the clip's `.ass` after the headline decision, so it can carry the credit; with no captions, the file holds only the credit.

The channel comes from server-side metadata, not the browser, so the render DTO is unchanged.

## Files
- `backend/src/modules/captions/caption-builder.util.ts`
- `backend/src/modules/detection/detection.service.ts`
- `backend/src/modules/render/render.service.ts`, `video-processor.service.ts`
- `backend/test/captions-analysis.test.ts` (TC-35, TC-23 fake)

## Docs
- `docs/technical_architecture_data_specification.md`, `docs/test_cases_specification.md` (TC-35), `docs/product_requirements_document_prd.md` (FR-7.9)

## Verification
- `pnpm test` (67 pass), `pnpm typecheck`, `pnpm build`.
- Still frame through libass with the reference's headline and `@Suliselalu`.
- Real render of `7tsAnroKzrM` (smart crop, blackout hook) into a temp OUTPUT_DIR: frame 1 shows the 5-line headline and `@suliantoindriaputra` in the pill, inside the frame; ffprobe h264 High yuv420p 1080x1920 + aac; plays in the browser (`video.error === null`, `videoWidth` 1080).

- Real render of a 12s clip with no hook and captions on: the small pill at the top, captions at the bottom, no overlap; ffprobe h264 High yuv420p 1080x1920 + aac; plays in the browser (`video.error === null`).

## Known leftovers
- No libass (Homebrew's plain `ffmpeg`) → no credit at all, like captions and the headline.
- The pill width is estimated, not measured: long or wide names get a bit more padding than needed.
