import { CaptionsService } from "./captions.service.js";

export class CaptionsModule {
  readonly captionsService = new CaptionsService();
}
