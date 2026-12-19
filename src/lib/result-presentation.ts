import { isDateInWeek } from "./date-window";
import type { SlotResult } from "./monitoring/results";

export type OpeningGroup = "this_week" | "next_week" | "later";
export type RecommendedView = OpeningGroup | "best";

export function localDateKey(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return null;

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function datesInUserTime(result?: SlotResult) {
  if (!result) return [];

  const localDates = result.availableTimes?.map(localDateKey).filter((date): date is string => Boolean(date)) ?? [];
  return localDates.length ? [...new Set(localDates)] : result.availableDates;
}

export function hasDateInWeek(result: SlotResult | undefined, weekOffset: number, now: Date) {
  return result?.status === "available"
    && datesInUserTime(result).some((date) => isDateInWeek(date, weekOffset, now));
}

export function openingGroup(result: SlotResult | undefined, now: Date): OpeningGroup | null {
  if (result?.status !== "available") return null;
  if (hasDateInWeek(result, 0, now)) return "this_week";
  if (hasDateInWeek(result, 1, now)) return "next_week";
  return "later";
}

export function earliestAvailableTime(result?: SlotResult) {
  if (result?.status !== "available") return null;
  const validTimes = (result.availableTimes ?? [])
    .map((value) => ({ value, timestamp: new Date(value).valueOf() }))
    .filter(({ timestamp }) => !Number.isNaN(timestamp))
    .sort((a, b) => a.timestamp - b.timestamp);
  return validTimes[0]?.value ?? null;
}

export function countAvailableTimes(result?: SlotResult) {
  if (result?.status !== "available") return 0;
  return result.availableTimes?.length ?? result.availableDates.length;
}

export function chooseRecommendedView(counts: {
  thisWeek: number;
  nextWeek: number;
  later: number;
}): RecommendedView {
  if (counts.thisWeek > 0) return "this_week";
  if (counts.nextWeek > 0) return "next_week";
  if (counts.later > 0) return "later";
  return "best";
}

export function limitVisibleResults<T>(results: T[], limit: number) {
  return results.slice(0, Math.max(0, limit));
}

/** Project every displayed field from the same local-day selection. A volunteer
 * can appear in several weeks; a count never substitutes for an appointment. */
export function openingsForView(result: SlotResult | undefined, view: RecommendedView, weekday: number | null, now: Date): SlotResult | undefined {
  if (result?.status !== "available") return undefined;
  const today = localDateKey(now.toISOString())!;
  const keepDate = (date: string) => date >= today &&
    (view === "best" || (view === "this_week" ? isDateInWeek(date, 0, now) : view === "next_week" ? isDateInWeek(date, 1, now) : !isDateInWeek(date, 0, now) && !isDateInWeek(date, 1, now))) &&
    (weekday === null || new Date(date + "T12:00:00").getDay() === weekday);
  const timed = Array.isArray(result.availableTimes) && result.availableTimes.length > 0;
  const availableTimes = timed ? (result.availableTimes ?? []).filter(value => {
    const date = localDateKey(value);
    return date !== null && keepDate(date) && Date.parse(value) >= now.getTime();
  }).sort((l, r) => Date.parse(l) - Date.parse(r)) : undefined;
  const availableDates = timed ? [...new Set((availableTimes ?? []).map(value => localDateKey(value)!))] : result.availableDates.filter(keepDate);
  return availableDates.length ? { ...result, availableDates, availableTimes } : undefined;
}

/** Older saved responses are not trusted to contain arrays, dates or times. */
export function isReadableSavedResult(raw: unknown): raw is SlotResult {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Partial<SlotResult>;
  const validDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + "T12:00:00Z").toISOString().slice(0, 10) === s;
  return ["available", "none_in_view", "unknown", "failed"].includes(r.status ?? "") &&
    Array.isArray(r.availableDates) && r.availableDates.every(s => {try {return validDate(s);} catch {return false;}}) &&
    (r.availableTimes === undefined || (Array.isArray(r.availableTimes) && r.availableTimes.every(v => typeof v === "string" && Number.isFinite(Date.parse(v))))) &&
    typeof r.checkedAt === "string" && Number.isFinite(Date.parse(r.checkedAt)) &&
    (r.status !== "available" || !!r.availableTimes?.length || r.availableDates.length > 0);
}
