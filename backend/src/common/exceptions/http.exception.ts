/** NestJS-style HTTP exceptions; thrown from controllers/DTO parsers, rendered by HttpExceptionFilter. */
export class HttpException extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export class BadRequestException extends HttpException {
  constructor(message = "Bad request") {
    super(400, message);
  }
}

export class NotFoundException extends HttpException {
  constructor(message = "Not found") {
    super(404, message);
  }
}
