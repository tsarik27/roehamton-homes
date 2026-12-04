/** Typed errors shared by systems, integrations, tool gateway and API layer. */
export type ErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "CONFLICT"
  | "DUPLICATE"
  | "SERVICE_UNAVAILABLE"
  | "FORBIDDEN_TOOL"
  | "AGENT_ERROR"
  | "INVALID_STATE"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "OPTED_OUT"
  | "NOT_CONFIGURED"
  | "PROVIDER_ERROR";

export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
  /** Transient errors are retried by the tool gateway and the job queue; others are not. */
  get transient(): boolean {
    return this.code === "SERVICE_UNAVAILABLE" || this.code === "RATE_LIMITED";
  }
  get httpStatus(): number {
    switch (this.code) {
      case "VALIDATION_ERROR":
        return 400;
      case "UNAUTHORIZED":
        return 401;
      case "FORBIDDEN":
      case "FORBIDDEN_TOOL":
        return 403;
      case "NOT_FOUND":
        return 404;
      case "CONFLICT":
      case "DUPLICATE":
      case "INVALID_STATE":
      case "OPTED_OUT":
        return 409;
      case "RATE_LIMITED":
        return 429;
      case "PROVIDER_ERROR":
        return 502;
      case "SERVICE_UNAVAILABLE":
      case "NOT_CONFIGURED":
        return 503;
      default:
        return 500;
    }
  }
}
