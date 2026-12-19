import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSlotResult } from "./slot-request";
import { retryAfterSeconds } from "./retry-after";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const mockUrl = "https://calendar.app.google/mock";
const empty = { status: "none_in_view", availableDates: [], reasonCode: "confirmed_empty_range", message: "Fixture" };

describe("browser retry decisions with synthetic responses", () => {
  it.each([429, 503])("does not immediately retry %i with Retry-After, even if the body is not JSON", async status => {
    const fetcher = vi.fn().mockResolvedValue(new Response("wait", { status, headers: { "Retry-After": "120" } }));
    vi.stubGlobal("fetch", fetcher);
    await expect(fetchSlotResult(mockUrl)).rejects.toMatchObject({ status, retryAfter: 120 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("also avoids instant retries for 429 without a backoff header", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 429 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(fetchSlotResult(mockUrl)).rejects.toMatchObject({ status: 429 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("can still recover from transient 502 when no backoff is requested", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 502 })).mockResolvedValueOnce(Response.json(empty));
    vi.stubGlobal("fetch", fetcher);
    const result = fetchSlotResult(mockUrl);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(empty);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("does not repeat a successful response with an unsupported layout", async () => {
    const result = { ...empty, status: "unknown", reasonCode: "provider_response_unknown" };
    const fetcher = vi.fn().mockResolvedValue(Response.json(result));
    vi.stubGlobal("fetch", fetcher);
    await expect(fetchSlotResult(mockUrl)).resolves.toEqual(result);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("normalizes whole seconds and dated retry times without interpreting arbitrary text", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    expect(retryAfterSeconds("75", now)).toBe(75);
    expect(retryAfterSeconds("Fri, 18 Dec 2026 12:01:00 GMT", now)).toBe(60);
    expect(retryAfterSeconds("please try later", now)).toBeUndefined();
    expect(retryAfterSeconds("-1", now)).toBeUndefined();
  });
});
