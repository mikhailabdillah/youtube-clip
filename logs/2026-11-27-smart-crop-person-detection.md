# Smart 9:16: keep the person in frame (face detection)

**Type:** feature (render, UI)

## What changed and why
The user reported that cropping live-stream games and podcasts to 9:16 loses the person: `center` cuts out a corner facecam or an off-center host, and `blur_bg` shrinks a 16:9 frame to a 1080x608 strip where the facecam is tiny.

New crop mode **`smart`** ("Smart 9:16 (Auto-detect)"), now the default in the UI, the DTO fallback and `CROP_MODE`:
- **Detector:** OpenCV Zoo's YuNet face model (`backend/models/face_detection_yunet_2023mar.onnx`, Apache-2.0, ~230 KB, committed) on `onnxruntime-node` (new dependency; prebuilt CPU binaries ship in the package, so its CUDA-download install script stays off in `allowBuilds`). Local, no API key, works in Docker (bookworm/glibc). Chosen by the user over Gemini vision.
- **Sampling:** ffmpeg streams 2 frames/s of the downloaded slice as raw BGR (`streamRecords`, backpressured: a 60s clip never sits in memory). ~0.4–5s per clip on an M-series Mac.
- **Layouts per frame:** a small face near a side = facecam → split screen (facecam on top, middle of the game below); one face → 9:16 crop centered on it; two similar faces → one crop on both if they fit, else stacked.
- **Timeline, not one crop:** the first version picked one static crop per clip. On real footage that failed: a multi-camera podcast landed the crop on an empty corner, and a montage alternated talking head and gameplay. Now samples are grouped into segments (a change must hold for 2 samples; faceless frames keep the previous layout). ffmpeg gets a per-frame `x` expression for the follow crop, and the stacked layout is overlaid with `enable=between(t,...)` only during its segments.
- **Score threshold 0.8** (OpenCV's demo uses 0.9): a Christmas tree in a podcast scored 0.72–0.75 as a "face" and pulled the crop off the host; a 50px facecam face scored 0.84–0.86.
- **Never fails a render:** detection errors (or a missing native binary) log a warning and render `blur_bg`. Portrait sources and slices with no face also use `blur_bg`.

## Files touched
- `backend/src/modules/render/`: new `smart-crop.util.ts` (pure), `face-detector.service.ts`; `video-processor.util.ts` (`Layout` type, `smartGraph`, hook time shift), `video-processor.service.ts` (resolves `smart` before the encode, logs the choice), `render.module.ts`, `dto/render.dto.ts`
- `backend/src/common/config/config.ts` (`CropMode` + default), `common/utils/exec.util.ts` (`streamRecords`)
- `backend/models/face_detection_yunet_2023mar.onnx`, `backend/package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `Dockerfile` (copies `backend/models`)
- `frontend/index.html`, `frontend/src/main.js` (new default chip)
- `backend/test/smart-crop.test.ts`

## Docs updated
README (layouts, `CROP_MODE`), AGENTS.md layout, PRD FR-4.2, AC-4.2/AC-4.3, technical spec (`CropMode`, module table, `smart` filter section), runbook `CROP_MODE`, TC-30.

## Verification
- `pnpm test` (58 pass), `pnpm typecheck`, `pnpm build`.
- Direct runs on 15s slices: solo podcast (`3-9AnfJUBWs`) → crop on the host; multi-cam podcast (`i9spp6iSp3Y`) → host centered in every frame (after the threshold fix); Valorant montages (`7WxrFfDzJq0`, `eHyfdrZNOGk`) → talking-head shots follow the face, gameplay shots show facecam over game.
- Browser (`OUTPUT_DIR`=scratch, port 3001): analyzed `eHyfdrZNOGk`, rendered clip #7 (48s + hook) with the default Smart chip. Log: `facecam over gameplay (9 shots)`. Output H.264 High `yuv420p` 1080x1920 + AAC, 51.3s; `<video>` plays (`error === null`, `videoWidth` 1080).

## Known leftovers
- Crop changes land up to ~0.25s off a camera cut (2 samples/s, switch at the midpoint); no scene-cut snapping.
- Faceless shots (keyboard close-ups, gameplay with no facecam) keep the previous crop instead of switching to a blur fit.
- A clip with both follow and stack segments runs both chains every frame: encoding is ~2x slower than `blur_bg` (40s vs 21s for 15s of 60 fps 720p here). Follow-only and stack-only clips cost about the same as `blur_bg`.
- One stack layout per clip: a facecam that moves mid-clip, or a duo and a facecam in the same clip, keeps the first-chosen stack rects.
- Realistic game characters or photos on stream can be detected as faces (seen once in the montage).
- Not checked in Docker (onnxruntime on linux/arm64 or x64), and captions were not burned in this run (local Homebrew ffmpeg has no libass).
