import { BadRequestException } from "../../../common/exceptions/http.exception.js";
import { MIN_PART_DURATION_SECONDS } from "../../detection/clip-builder.util.js";
import type { CutDurationSetting } from "../../detection/detection.types.js";
import { DOMAINS, type Domain } from "../analysis.types.js";

export interface AnalyzeDto {
  url: string;
  cutDuration?: CutDurationSetting; // undefined: the domain's default part length
  domainOverride: Domain | null;
  refresh?: boolean; // true: ignore the saved analysis and fetch the video again
}

/**
 * Validates POST /api/v1/videos/analyze { url, cutDurationSeconds, domainOverride, refresh }.
 * cutDurationSeconds: seconds, or null / "full" for Full Chapter; missing -> the domain default
 * (DOMAIN_RUBRICS[d].partSeconds, else 40); not a usable number -> 40.
 * The URL itself is validated by resolveInput() in the service (bad input -> 200 + message).
 */
export function parseAnalyzeDto(body: any): AnalyzeDto {
  const url = body?.url;
  if (typeof url !== "string" || !url.trim()) {
    throw new BadRequestException("Missing required 'url' field");
  }
  const raw = body?.cutDurationSeconds;
  const seconds = Number(raw);
  const cutDuration: CutDurationSetting | undefined =
    raw === undefined
      ? undefined
      : raw === null || raw === "full"
        ? "full"
        : Number.isFinite(seconds) && seconds >= MIN_PART_DURATION_SECONDS
          ? seconds
          : 40;
  const domainOverride = DOMAINS.includes(body?.domainOverride) ? (body.domainOverride as Domain) : null;
  return { url: url.trim(), cutDuration, domainOverride, refresh: body?.refresh === true };
}
