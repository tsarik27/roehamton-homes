import { AppError } from "../shared/errors.js";

/**
 * Fault injector for the mock systems. Lets tests and the dashboard simulate
 * outages ("the calendar API returns 503 for the next N calls") so that retry,
 * failure and recovery paths can be exercised deterministically.
 */
export type ServiceName = "crm" | "email" | "calendar" | "properties" | "documents" | "llm";

export class FaultInjector {
  private failNext = new Map<ServiceName, number>();

  set(service: ServiceName, count: number): void {
    if (count <= 0) this.failNext.delete(service);
    else this.failNext.set(service, count);
  }

  status(): Record<string, number> {
    return Object.fromEntries(this.failNext);
  }

  clear(): void {
    this.failNext.clear();
  }

  /** Called at the start of every mock API operation. */
  check(service: ServiceName): void {
    const n = this.failNext.get(service) ?? 0;
    if (n > 0) {
      this.failNext.set(service, n - 1);
      throw new AppError("SERVICE_UNAVAILABLE", `Mock ${service} API unavailable (injected fault)`);
    }
  }
}
