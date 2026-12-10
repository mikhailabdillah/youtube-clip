export const SUPPORTED_CAPTION_FONTS = [
  "Neue Montreal",
  "Liberation Sans",
  "DejaVu Sans",
  "Montserrat",
  "DejaVu Serif",
  "DejaVu Sans Mono",
] as const;

export type SupportedCaptionFont = (typeof SUPPORTED_CAPTION_FONTS)[number];

export interface CaptionStyleOptions {
  enabled: boolean;
  language: string; // e.g. "en", "id", "ja"
  fontFamily: SupportedCaptionFont;
  fontSize: number; // Canvas-scaled px for 1080x1920 (default: 80)
  primaryColorHex: string; // CSS hex, e.g. "#FFFFFF" or "#FFE600"
  outlineColorHex: string; // Default: "#000000"
  outlineWidth: number; // Default: 5
  marginBottom: number; // Default: 700 (just below the middle of the frame, clear of Shorts/TikTok bottom UI)
}

export const DEFAULT_CAPTION_STYLE: CaptionStyleOptions = {
  enabled: true,
  language: "en",
  fontFamily: "Neue Montreal",
  fontSize: 80,
  primaryColorHex: "#FFFFFF",
  outlineColorHex: "#000000",
  outlineWidth: 5,
  marginBottom: 700,
};

/** One subtitle cue in seconds. `text` may hold several lines separated by "\n". */
export interface CaptionCue {
  start: number;
  end: number;
  text: string;
}
