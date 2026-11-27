import { execFile, spawn, type ExecFileOptions } from "node:child_process";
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

/**
 * Runs `file` and yields its stdout in fixed-size records (raw video frames), reading only as fast as
 * the consumer: a long clip never sits in memory. Throws with stderr if the process fails.
 */
export async function* streamRecords(file: string, args: readonly string[], recordSize: number): AsyncGenerator<Buffer> {
  const child = spawn(file, args, { signal: shutdownController.signal, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  exited.catch(() => {}); // still awaited below; this only stops an unhandled rejection when the consumer quits early
  let buf = Buffer.alloc(0);
  try {
    for await (const chunk of child.stdout) {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= recordSize) {
        yield buf.subarray(0, recordSize);
        buf = buf.subarray(recordSize);
      }
    }
    const code = await exited;
    if (code !== 0) throw new Error(`${file} exited with ${code}: ${stderr.trim()}`);
  } finally {
    child.kill(); // consumer stopped early
  }
}
