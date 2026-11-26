import { BadRequestException } from "../../../common/exceptions/http.exception.js";
import type { CutDurationSetting } from "../../detection/detection.types.js";

export interface InspectDto {
  input: string;
  cutDuration: CutDurationSetting;
}

/** Accepts POST body { url | input, duration } or GET query ?url=&duration= (duration: seconds or "full"). */
export function parseInspectDto(source: any): InspectDto {
  const input = source?.url || source?.input;
  if (typeof input !== "string" || !input.trim()) {
    throw new BadRequestException("Missing required 'url' or 'input' parameter");
  }
  const raw = source?.duration;
  const seconds = Number(raw);
  const cutDuration: CutDurationSetting = raw === "full" ? "full" : Number.isFinite(seconds) && seconds > 0 ? seconds : 40;
  return { input: input.trim(), cutDuration };
}
