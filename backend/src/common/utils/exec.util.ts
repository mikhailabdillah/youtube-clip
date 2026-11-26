import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Promise wrapper around execFile (arg arrays only, never a shell string). */
export const execFileAsync = promisify(execFile);
