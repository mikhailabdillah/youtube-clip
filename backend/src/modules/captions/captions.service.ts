import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, getYtDlpAntiBlockArgs } from "../../common/config/config.js";
import { execFileAsync } from "../../common/utils/exec.util.js";
import { isValidVideoId } from "../youtube/youtube-url.util.js";
import { cleanCues, parseVtt } from "./caption-builder.util.js";
import type { CaptionCue } from "./captions.types.js";

/**
 * Whisper runs at ~7x realtime on an M2 (59 min -> 8 min) and the analyze request waits for it.
 * shortcut: longer videos (streams) skip Whisper; move transcription into a progress job if they need it.
 */
export const MAX_WHISPER_SECONDS = 90 * 60;
/**
 * Audio for Whisper: the smallest ORIGINAL track first. Auto-dubbed videos carry dubbed tracks too (Arabic,
 * Hindi...), and a bare `wa` picks one of those, so the transcript came out in the dub's language.
 * yt-dlp ranks the original track language_preference 10; videos with one track fall through to wa/ba/b.
 */
export const WHISPER_AUDIO_FORMAT = "wa[language_preference>=10]/wa/ba/b";

/** Downloads and parses subtitle tracks. Shared by analysis (transcript) and render (burned-in captions). */
export class CaptionsService {
  private static readonly CACHE_TTL_MS = 15 * 60 * 1000;
  private readonly cache = new Map<string, { at: number; cues: CaptionCue[] | null }>();
  private readonly transcribing = new Map<string, Promise<CaptionCue[] | null>>();
  readonly whisperEnabled: boolean;

  constructor(
    private readonly transcriptDir = config.transcriptDir,
    private readonly whisperModel = config.whisperModel
  ) {
    this.whisperEnabled = existsSync(whisperModel);
  }

  /** A Whisper transcript saved by an earlier analysis, or null. Never transcribes. */
  async savedTranscript(videoId: string): Promise<CaptionCue[] | null> {
    if (!isValidVideoId(videoId)) return null;
    const vtt = await readFile(join(this.transcriptDir, `${videoId}.vtt`), "utf-8").catch(() => null);
    const cues = vtt ? cleanCues(parseVtt(vtt)) : [];
    return cues.length > 0 ? cues : null;
  }

  /**
   * For videos without subtitles: the saved transcript, else download the audio and run whisper.cpp
   * (language auto-detected) and save its .vtt. Null when Whisper is off, the video is too long, or it fails.
   */
  async transcribeVideo(videoId: string, duration: number): Promise<CaptionCue[] | null> {
    const saved = await this.savedTranscript(videoId);
    if (saved || !this.whisperEnabled || !isValidVideoId(videoId) || duration > MAX_WHISPER_SECONDS) return saved;
    let running = this.transcribing.get(videoId);
    if (!running) {
      running = this.runWhisper(videoId).finally(() => this.transcribing.delete(videoId));
      this.transcribing.set(videoId, running);
    }
    return running;
  }

  private async runWhisper(videoId: string): Promise<CaptionCue[] | null> {
    const tempDir = await mkdtemp(join(tmpdir(), "yt-whisper-"));
    const started = Date.now();
    try {
      // Audio only on purpose: this is a transcript, never a clip. The smallest track is plenty for speech.
      await execFileAsync(
        "yt-dlp",
        [...getYtDlpAntiBlockArgs(false), "--no-warnings", "-f", WHISPER_AUDIO_FORMAT, "-o", join(tempDir, "audio.%(ext)s"), "--", `https://www.youtube.com/watch?v=${videoId}`],
        { maxBuffer: 1024 * 1024 * 20 }
      );
      const audio = (await readdir(tempDir)).find((f) => f.startsWith("audio."));
      if (!audio) return null;
      const wav = join(tempDir, "audio.wav"); // whisper.cpp wants 16 kHz mono PCM
      await execFileAsync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", join(tempDir, audio), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav]);
      // --max-len/--split-on-word: caption-sized cues on whisper's own word timings.
      await execFileAsync(
        "whisper-cli",
        ["-m", this.whisperModel, "-f", wav, "-l", "auto", "-np", "--max-len", "40", "--split-on-word", "-ovtt", "-of", join(tempDir, "out")],
        { maxBuffer: 1024 * 1024 * 50 }
      );
      const vtt = await readFile(join(tempDir, "out.vtt"), "utf-8");
      await mkdir(this.transcriptDir, { recursive: true });
      await writeFile(join(this.transcriptDir, `${videoId}.vtt`), vtt, "utf-8");
      console.info(`[captions] Whisper transcribed ${videoId} in ${Math.round((Date.now() - started) / 1000)}s.`);
      return this.savedTranscript(videoId);
    } catch (err) {
      // Not saved: the next analysis tries again.
      console.warn(`[captions] Whisper transcription of ${videoId} failed:`, (err as Error).message);
      return null;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Cached for 15 minutes so analysis and the following render share one download. */
  async getCues(videoUrl: string, language: string): Promise<CaptionCue[] | null> {
    const key = `${videoUrl}|${language}`;
    const now = Date.now();
    for (const [k, entry] of this.cache) {
      if (now - entry.at >= CaptionsService.CACHE_TTL_MS) this.cache.delete(k);
    }
    const hit = this.cache.get(key);
    if (hit) return hit.cues;

    try {
      const cues = await this.downloadVideoSubtitles(videoUrl, language);
      this.cache.set(key, { at: now, cues });
      return cues;
    } catch (err) {
      // Not cached: a 429 or bot check now should not hide captions for the next 15 minutes.
      console.warn(`[captions] Subtitle download failed (${language}):`, (err as Error).message);
      return null;
    }
  }

  /**
   * Creator subtitles (--write-subs) win over auto-captions (--write-auto-subs) for the same language.
   * Returns null when the video has no track in `language`. The .vtt lives in a temp dir removed here.
   */
  async downloadVideoSubtitles(videoUrl: string, language: string): Promise<CaptionCue[] | null> {
    const tempDir = await mkdtemp(join(tmpdir(), "yt-subs-"));
    try {
      await execFileAsync(
        "yt-dlp",
        [
          ...getYtDlpAntiBlockArgs(true),
          "--skip-download",
          "--write-subs",
          "--write-auto-subs",
          "--sub-langs",
          language,
          "--sub-format",
          "vtt",
          "--no-warnings",
          "-o",
          join(tempDir, "subs"),
          "--",
          videoUrl,
        ],
        { maxBuffer: 1024 * 1024 * 20 }
      );
      const vttFile = (await readdir(tempDir)).find((f) => f.endsWith(".vtt"));
      if (!vttFile) return null;
      const cues = cleanCues(parseVtt(await readFile(join(tempDir, vttFile), "utf-8")));
      return cues.length > 0 ? cues : null;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
