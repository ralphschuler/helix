export class HelixApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly responseBody: unknown;

  constructor(input: {
    readonly status: number;
    readonly code: string;
    readonly message?: string;
    readonly details?: unknown;
    readonly responseBody?: unknown;
  }) {
    super(input.message ?? `Helix API request failed with ${input.status} (${input.code}).`);
    this.name = 'HelixApiError';
    this.status = input.status;
    this.code = input.code;
    this.details = input.details;
    this.responseBody = input.responseBody;
  }
}

export class HelixNetworkError extends Error {
  constructor(
    message: string,
    override readonly cause: unknown,
  ) {
    super(message);
    this.name = 'HelixNetworkError';
  }
}

export class HelixRequestValidationError extends Error {
  constructor(
    readonly operation: string,
    override readonly cause: unknown,
  ) {
    super(`Invalid input for Helix operation '${operation}'.`);
    this.name = 'HelixRequestValidationError';
  }
}

export class HelixResponseValidationError extends Error {
  constructor(
    readonly operation: string,
    readonly responseBody: unknown,
    override readonly cause: unknown,
  ) {
    super(`Helix returned an invalid response for operation '${operation}'.`);
    this.name = 'HelixResponseValidationError';
  }
}

export class HelixSseError extends Error {
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = 'HelixSseError';
  }
}
