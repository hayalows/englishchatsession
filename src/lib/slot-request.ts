import { retryAfterSeconds } from "./retry-after";
import type { SlotResult } from "./monitoring/results";

function waitForRetry(signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException("Stopped", "AbortError")); return; }
    const abort = () => {
      globalThis.clearTimeout(timer);
      reject(new DOMException("Stopped", "AbortError"));
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, 700);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export class SlotRequestError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfter?: number) {
    super(message);
    this.name = "SlotRequestError";
  }
}

export async function fetchSlotResult(bookingUrl: string, signal?: AbortSignal) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch("/api/slots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bookingUrl }),
        signal,
      });
      const backoff = retryAfterSeconds(response.headers?.get("retry-after"));
      if (response.status === 429 || (!response.ok && backoff !== undefined)) {
        // Read the status before trying JSON: throttling proxies often return HTML.
        throw new SlotRequestError("Too many checks or a temporary service pause. Try again later.", response.status, backoff);
      }
      const result = (await response.json()) as SlotResult & { message?: string };
      const temporaryResult = response.ok
        && result.reasonCode === "request_failed"
        && (result.status === "unknown" || result.status === "failed");
      if (response.ok && !temporaryResult) return result;
      if (attempt === 0 && (temporaryResult || response.status >= 500)) {
        await waitForRetry(signal);
        continue;
      }
      if (response.ok) return result;
      throw new SlotRequestError(result.message ?? "The booking page could not be checked.", response.status);
    } catch (error) {
      if ((error as Error).name === "AbortError") throw error;
      if (error instanceof SlotRequestError) throw error;
      if (attempt === 0) {
        await waitForRetry(signal);
        continue;
      }
      throw error;
    }
  }
  throw new Error("The booking page could not be checked.");
}

