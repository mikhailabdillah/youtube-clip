import { execFile, type ExecFileOptions } from "node:child_process";
import { promisify } from "node:util";

const execFilePromise = promisify(execFile);

// Aborted on shutdown so yt-dlp/ffmpeg children die with the server instead of running on as orphans.
const shutdownController = new AbortController();

/** Promise wrapper around execFile (arg arrays only, never a shell string). Output is utf-8. */
export function execFileAsync(
  file: string,
  args: readonly string[],
  options: Omit<ExecFileOptions, "encoding"> = {}
): Promise<{ stdout: string; stderr: string }> {
  return execFilePromise(file, args, { signal: shutdownController.signal, ...options, encoding: "utf8" });
}

/** Kills every running child started through execFileAsync (SIGTERM). Call once, on shutdown. */
export function abortChildProcesses(): void {
  shutdownController.abort();
}
