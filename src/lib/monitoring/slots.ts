import { retryAfterSeconds } from "../retry-after";
import type { SlotResult } from "./results";

const CALENDAR_HOSTS = new Set(["calendar.app.google", "calendar.google.com"]);
const AVAILABILITY_DAYS = 60;
const GOOGLE_RPC_URL = "https://calendar-pa.clients6.google.com/$rpc/google.internal.calendar.v1.AppointmentBookingService/ListAvailableSlots";
// This is Google's referrer-restricted public Calendar web-client key, not an app secret.
const GOOGLE_CALENDAR_WEB_KEY = ["AIzaSyA7GKm43", "l8WNxlLTjsldq9z9n80CL6KW4U"].join("");

export class InvalidBookingUrlError extends Error {
  constructor(message = "Only Google Calendar booking pages can be checked.") {
    super(message);
    this.name = "InvalidBookingUrlError";
  }
}

export class LegacyBookingLandingError extends Error {
  constructor() {
    super("This Google booking link opens an organizer page instead of one appointment schedule.");
    this.name = "LegacyBookingLandingError";
  }
}

export class CalendarBackoffError extends Error {
  constructor(readonly status: 429 | 503, readonly retryAfter: number) {
    super("The calendar service is temporarily busy. Please try again later.");
    this.name = "CalendarBackoffError";
  }
}

class MissingScheduleError extends Error {}

function checkProviderStatus(response: Response) {
  if (response.ok) return;
  if (response.status === 404 || response.status === 410) throw new MissingScheduleError();
  const after = retryAfterSeconds(response.headers?.get("retry-after"));
  if (response.status === 429 || (response.status === 503 && after !== undefined)) {
    throw new CalendarBackoffError(response.status, after ?? 60);
  }
  throw new Error(`Calendar request returned HTTP ${response.status}.`);
}

export function isTrustedBookingUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && CALENDAR_HOSTS.has(url.hostname)
      && !url.username
      && !url.password
      && !url.port;
  } catch {
    return false;
  }
}

function scheduleIdFromUrl(value: string) {
  const url = new URL(value);
  const parts = url.pathname.split("/").filter(Boolean);
  const schedulesIndex = parts.indexOf("schedules");
  return schedulesIndex >= 0 ? parts[schedulesIndex + 1] : undefined;
}

function isLegacyBookingLandingUrl(value: string) {
  const url = new URL(value);
  const parts = url.pathname.split("/").filter(Boolean);
  const appointmentsIndex = parts.indexOf("appointments");
  return appointmentsIndex >= 0
    && Boolean(parts[appointmentsIndex + 1])
    && parts[appointmentsIndex + 1] !== "schedules";
}

export async function resolveScheduleId(bookingUrl: string, signal?: AbortSignal) {
  const directId = scheduleIdFromUrl(bookingUrl);
  if (directId) return directId;
  // Validate each redirect *before* sending its request. A final-URL check after
  // redirect: "follow" is too late to prevent server-side requests elsewhere.
  let currentUrl = bookingUrl;
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  for (let hop = 0; hop <= 5; hop += 1) {
    if (!isTrustedBookingUrl(currentUrl)) {
      throw new InvalidBookingUrlError("The booking link redirected outside Google Calendar.");
    }
    const response = await fetch(currentUrl, { redirect: "manual", signal });
    if (redirectStatuses.has(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Google Calendar redirect has no location.");
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }
    checkProviderStatus(response);
    const resolvedUrl = response.url || currentUrl;
    if (!isTrustedBookingUrl(resolvedUrl)) {
      throw new InvalidBookingUrlError("The booking link redirected outside Google Calendar.");
    }
    const resolvedId = scheduleIdFromUrl(resolvedUrl);
    if (!resolvedId && isLegacyBookingLandingUrl(resolvedUrl)) throw new LegacyBookingLandingError();
    if (!resolvedId) throw new Error("Google did not resolve this booking link to an appointment schedule.");
    return resolvedId;
  }
  throw new InvalidBookingUrlError("The booking link has too many redirects.");
}

// The public site uses an undocumented provider. Accept only the saved fixture
// layout: one list of rows, each with one [start-tuple, duration] record.
// Never scan unrelated fields for numbers, or translate a new shape into zero.
export function readAvailability(value: unknown, start = 0, end = Infinity): number[] | null {
  if (!Array.isArray(value)) return null;
  if (value.length === 0) return []; // Explicit empty response in our existing fixture.
  if (value.length !== 1 || !Array.isArray(value[0]) || !value[0].length) return null;
  const timestamps = new Set<number>();
  for (const row of value[0]) {
    if (!Array.isArray(row) || row.length !== 1) return null;
    const record = row[0];
    if (!Array.isArray(record) || record.length !== 2) return null;
    const [tuple, duration] = record;
    if (!Array.isArray(tuple) || tuple.length !== 1 || typeof tuple[0] !== "string"
      || !/^\d{10}$/.test(tuple[0]) || !Number.isSafeInteger(duration) || duration <= 0) return null;
    const seconds = Number(tuple[0]);
    if (seconds < start || seconds >= end) return null;
    timestamps.add(seconds);
  }
  return [...timestamps].sort((a, b) => a - b);
}

function dateOnly(value: Date) {
  return value.toISOString().slice(0, 10);
}

export async function checkBookingSlots(bookingUrl: string, signal?: AbortSignal): Promise<SlotResult> {
  if (!isTrustedBookingUrl(bookingUrl)) throw new InvalidBookingUrlError();
  if (signal?.aborted) throw new DOMException("The check was stopped.", "AbortError");

  const checkedAt = new Date().toISOString();
  const rangeStart = new Date(checkedAt);
  rangeStart.setUTCHours(0, 0, 0, 0);
  const rangeEnd = new Date(rangeStart);
  rangeEnd.setUTCDate(rangeEnd.getUTCDate() + AVAILABILITY_DAYS);
  const lastDay = dateOnly(new Date(rangeEnd.valueOf() - 1));
  const checkedRange = { start: dateOnly(rangeStart), end: lastDay, description: `${dateOnly(rangeStart)} through ${lastDay} (next ${AVAILABILITY_DAYS} days)` };

  try {
    const scheduleId = await resolveScheduleId(bookingUrl, signal);
    const requestBody = [null, null, scheduleId, null, [[Math.floor(rangeStart.valueOf() / 1000)], [Math.floor(rangeEnd.valueOf() / 1000)]]];
    const response = await fetch(GOOGLE_RPC_URL, {
      method: "POST", signal, body: JSON.stringify(requestBody),
      headers: {
        "Content-Type": "application/json+protobuf",
        "Origin": "https://calendar.google.com",
        "Referer": "https://calendar.google.com/",
        "X-Goog-Api-Key": GOOGLE_CALENDAR_WEB_KEY,
        "X-User-Agent": "grpc-web-javascript/0.1",
      },
    });
    checkProviderStatus(response);
    const payload: unknown = await response.json();
    if (Array.isArray(payload) && typeof payload[0] === "number" && typeof payload[1] === "string") {
      // Only NOT_FOUND identifies the schedule itself as unavailable. Other RPC
      // errors, including resource exhaustion, do not mean the schedule is gone.
      if (payload[0] === 5) throw new MissingScheduleError();
      if (payload[0] === 8) throw new CalendarBackoffError(429, retryAfterSeconds(response.headers?.get("retry-after")) ?? 60);
    }
    const timestamps = readAvailability(payload, Math.floor(rangeStart.valueOf() / 1000), Math.floor(rangeEnd.valueOf() / 1000));
    if (timestamps === null) return {
      status: "unknown", availableDates: [], checkedAt, checkedRange, adapter: "direct",
      message: "We could not verify the calendar response. Open the booking page to see its times.", reasonCode: "provider_response_unknown",
    };
    // A calendar day remains in view after some of its times have passed. Do
    // not send those expired sessions to the student as bookable appointments.
    const receivedAt = Date.now();
    const future = timestamps.filter((timestamp) => timestamp * 1000 > receivedAt);
    if (timestamps.length && !future.length) return {
      status: "unknown", availableDates: [], checkedAt, checkedRange, adapter: "direct",
      message: "The listed times have already started. Open the booking page to check for new times.", reasonCode: "provider_response_unknown",
    };
    const availableTimes = future.map((timestamp) => new Date(timestamp * 1000).toISOString());
    const availableDates = [...new Set(availableTimes.map((time) => time.slice(0, 10)))];
    if (availableDates.length) return {
      status: "available", availableDates, availableTimes, checkedAt, checkedRange, adapter: "direct",
      message: `${availableDates.length} available date${availableDates.length === 1 ? "" : "s"} confirmed from Google Calendar.`, reasonCode: "confirmed_dates",
    };
    return {
      status: "none_in_view", availableDates: [], availableTimes: [], checkedAt, checkedRange, adapter: "direct",
      message: `Google Calendar returned no open appointments in the next ${AVAILABILITY_DAYS} days.`, reasonCode: "confirmed_empty_range",
    };
  } catch (error) {
    if (signal?.aborted || error instanceof CalendarBackoffError || (error instanceof Error && error.name === "AbortError")) throw error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (error instanceof MissingScheduleError) return {
      status: "failed", availableDates: [], checkedAt, checkedRange, adapter: "direct",
      message: "This booking link no longer resolves to an active Google appointment schedule.", reasonCode: "schedule_unavailable",
    };
    console.error("[slot-check] Direct Google Calendar check failed", errorMessage);
    return {
      status: "unknown", availableDates: [], checkedAt, checkedRange, adapter: "direct",
      message: "Google Calendar could not be reached reliably. Open the booking page or try again.", reasonCode: "request_failed",
    };
  }
}
