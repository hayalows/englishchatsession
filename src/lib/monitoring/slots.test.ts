import { afterEach, describe, expect, it, vi } from "vitest";

import {
  checkBookingSlots,
  readAvailability,
  InvalidBookingUrlError,
  isTrustedBookingUrl,
  LegacyBookingLandingError,
  resolveScheduleId,
} from "./slots";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("readAvailability", () => {
  it("extracts and sorts Google's nested slot timestamps", () => {
    const payload = [[[[["1789057800"], 30]], [[["1789059600"], 30]], [[["1789057800"], 30]]]];
    expect(readAvailability(payload)).toEqual([1789057800, 1789059600]);
  });

  it("does not mistake an API error response for availability", () => {
    expect(readAvailability([5, "Requested entity was not found."])).toBeNull();
  });

  it("returns no slots for an empty availability response", () => {
    expect(readAvailability([])).toEqual([]);
  });

  it("accepts only HTTPS Google Calendar booking hosts", () => {
    expect(isTrustedBookingUrl("https://calendar.google.com/calendar/appointments/schedules/abc")).toBe(true);
    expect(isTrustedBookingUrl("https://calendar.app.google/example")).toBe(true);
    expect(isTrustedBookingUrl("http://calendar.google.com/calendar/appointments/schedules/abc")).toBe(false);
    expect(isTrustedBookingUrl("https://calendar.google.com.example.com/calendar/appointments/schedules/abc")).toBe(false);
  });

  it("rejects a short booking link that redirects outside Google Calendar", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      url: "https://example.com/calendar/appointments/schedules/abc",
    }));

    await expect(resolveScheduleId("https://calendar.app.google/example")).rejects.toBeInstanceOf(InvalidBookingUrlError);
  });

  it("accepts a short booking link that resolves to a trusted schedule", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      url: "https://calendar.google.com/calendar/appointments/schedules/abc",
    }));

    await expect(resolveScheduleId("https://calendar.app.google/example")).resolves.toBe("abc");
  });

  it("does not permanently classify a legacy organizer landing page as a missing schedule", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      url: "https://calendar.google.com/calendar/appointments/organizer-id",
    }));

    await expect(resolveScheduleId("https://calendar.app.google/example")).rejects.toBeInstanceOf(LegacyBookingLandingError);
    await expect(checkBookingSlots("https://calendar.app.google/example")).resolves.toMatchObject({
      status: "unknown",
      reasonCode: "request_failed",
    });
  });
});

const direct = "https://calendar.google.com/calendar/appointments/schedules/mock";
const short = "https://calendar.app.google/mock";
const start = Date.parse("2026-12-18T00:00:00Z") / 1000;
const end = start + 60 * 86400;
const asRows = (...times: number[]) => [times.map((time) => [[[String(time)], 30]])];

describe("fixture-only provider boundary", () => {
  const setup = (body: unknown) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T00:00:00Z"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));
  };

  it.each([
    ["object with timestamps", { slots: [{ time: "2026-12-25T10:00:00Z" }] }],
    ["nested unrecognized empty", [[]]],
    ["metadata that looks like a date within the requested window", [["trace", String(start + 1)]]],
    ["unfamiliar slot duration", [[[[[String(start + 1)], "30"]]]]],
    ["mixed valid and unfamiliar rows", [[[[[String(start + 1)], 30]], ["extra"]]]],
    ["outside the start", asRows(start - 1)],
    ["right at the exclusive end", asRows(end)],
    ["outside the end", asRows(end + 1)],
  ])("abstains for %s", async (_label, body) => {
    setup(body);
    expect(await checkBookingSlots(direct)).toMatchObject({
      status: "unknown", reasonCode: "provider_response_unknown", availableDates: [],
    });
  });

  it("honors both range edges, sorts and deduplicates, and reports the same 60 calendar days requested", async () => {
    expect(readAvailability(asRows(start), start, end)).toEqual([start]);
    setup(asRows(end - 1, start + 1, start + 1));
    expect(await checkBookingSlots(direct)).toMatchObject({
      status: "available", reasonCode: "confirmed_dates",
      availableTimes: [new Date((start + 1) * 1000).toISOString(), new Date((end - 1) * 1000).toISOString()],
      checkedRange: { start: "2026-12-18", end: "2027-02-15" },
    });
  });

  it("keeps future appointments when the same day also includes elapsed ones", async () => {
    setup(asRows(start + 12 * 3600, start + 16 * 3600, start + 18 * 3600));
    vi.setSystemTime(new Date((start + 16 * 3600) * 1000));
    expect(await checkBookingSlots(direct)).toMatchObject({
      status: "available", availableTimes: [new Date((start + 18 * 3600) * 1000).toISOString()],
    });
  });

  it("does not confirm empty nor advertise an elapsed-only stale listing", async () => {
    setup(asRows(start, start + 60));
    vi.setSystemTime(new Date((start + 3600) * 1000));
    expect(await checkBookingSlots(direct)).toMatchObject({ status: "unknown", availableDates: [] });
  });

  it("retains the known empty fixture", async () => {
    setup([]);
    expect(await checkBookingSlots(direct)).toMatchObject({ status: "none_in_view", reasonCode: "confirmed_empty_range" });
  });

  it.each([short, direct])("does not label a throttled calendar as unavailable (%s)", async (url) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, {status: 429, headers: {"Retry-After": "85"}})));
    await expect(checkBookingSlots(url)).rejects.toMatchObject({ name: "CalendarBackoffError", status: 429, retryAfter: 85 });
  });
  it.each([404, 410])("keeps missing short links unavailable (%i)", async status => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    expect(await checkBookingSlots(short)).toMatchObject({ status: "failed", reasonCode: "schedule_unavailable" });
  });
  it.each([400, 403, 408, 500])("does not permanently classify an ambiguous short-link error (%i)", async status => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    expect(await checkBookingSlots(short)).toMatchObject({ status: "unknown", reasonCode: "request_failed" });
  });
  it("does not mark structured transient RPC errors as broken schedules", async () => {
    setup([8, "Busy"]);
    await expect(checkBookingSlots(direct)).rejects.toMatchObject({ status: 429 });
  });
  it("preserves a recognized NOT_FOUND response", async () => {
    setup([5, "Not found"]);
    expect(await checkBookingSlots(direct)).toMatchObject({ status: "failed", reasonCode: "schedule_unavailable" });
  });
});
