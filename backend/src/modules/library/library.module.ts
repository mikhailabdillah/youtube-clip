import { LibraryController } from "./library.controller.js";
import { LibraryService } from "./library.service.js";

export class LibraryModule {
  readonly libraryService = new LibraryService();
  readonly controller = new LibraryController(this.libraryService);
}
