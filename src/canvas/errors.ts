export class CanvasError extends Error {
  constructor(message: string, readonly status?: number, readonly url?: string) {
    super(message);
    this.name = "CanvasError";
  }
}

export class CanvasAuthenticationError extends CanvasError {
  constructor(message = "Canvas session is not authenticated or has expired", status?: number, url?: string) {
    super(message, status, url);
    this.name = "CanvasAuthenticationError";
  }
}

export class CanvasNetworkError extends CanvasError {
  constructor() {
    super("Canvas connection interrupted. Check connectivity and retry. If the session expired, run study_begin_login.");
    this.name = "CanvasNetworkError";
  }
}

export class CanvasRateLimitError extends CanvasError {
  constructor(readonly retryAfterSeconds: number | null, url?: string) {
    super("Canvas rate limit exceeded", 429, url);
    this.name = "CanvasRateLimitError";
  }
}

export class CanvasReadOnlyViolation extends CanvasError {
  constructor(method: string) {
    super(`Blocked non-read-only Canvas method: ${method}`);
    this.name = "CanvasReadOnlyViolation";
  }
}
