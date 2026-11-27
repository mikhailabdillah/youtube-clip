# Delete clips: one clip, a whole video, or the whole Saved Library

**Type:** feature (library, UI)

## What changed and why
The user asked for buttons to delete a clip, delete a video's clip group, and clean up the whole saved library. The API could already delete one video's folder (`DELETE /api/clips/:videoId`), but the UI never called it and nothing deleted a single clip or everything.
- **API:** `DELETE /api/clips/:videoId/:fileName` (`LibraryService.removeClip`): only a bare `*.mp4` name that is listed in that video's `meta.json` (no paths, no `..`, not `meta.json`); removes the file and the entry; the last clip removes the folder. `DELETE /api/clips` (`removeAll`): removes every folder in `OUTPUT_DIR` named like a video ID, leaves anything else.
- **UI:** "Delete clip" on each clip card, "Delete all clips" in the open video's header, a trash button on each Saved Library card (does not open the video), "Delete all" in the Saved Library header (hidden when empty). Every delete confirms first with what will go and that it cannot be recovered; the library refreshes after each delete; failures show an alert.
- Danger color tokens (`--danger-color`, `--danger-on`) for both themes.

## Files touched
- `backend/src/modules/library/library.service.ts`, `library.controller.ts`
- `backend/test/library.test.ts` (new; temp `OUTPUT_DIR`, asserts it before deleting), `backend/test/app.http.test.ts`
- `frontend/index.html`, `frontend/src/main.js`, `frontend/src/style.css`

## Docs updated
Technical spec (API table, validation), PRD FR-7.10, AC-7.12, TC-34.

## Verification
- `pnpm test`, `pnpm typecheck`, `pnpm build` (see commit).
- Localhost with a scratch `OUTPUT_DIR` (5 test videos): real clicks on Delete clip (4 → 3, badge and `/api/clips` agree), Delete all clips on the open video, the trash on a library card, Cancel on Delete all (nothing removed), Delete all (library empty, empty state shown, button hidden). Found and fixed: after deleting a clip, the group confirmation still counted the old number of clips. The real `clips/` still has all 8 videos.

## Known leftovers
- Deleting while that video is rendering can race with the render's `meta.json` write.
- Confirmation uses the browser's `confirm()` dialog.
