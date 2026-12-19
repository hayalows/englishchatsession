import { describe, expect, it } from "vitest";

import type { SlotResult } from "./monitoring/results";
import {
  chooseRecommendedView,
  countAvailableTimes,
  datesInUserTime,
  earliestAvailableTime,
  hasDateInWeek,
  limitVisibleResults,
  localDateKey,
  openingGroup,
  openingsForView,
  isReadableSavedResult,
} from "./result-presentation";

const now = new Date(2026, 6, 23, 10, 0);

function available(overrides: Partial<SlotResult> = {}): SlotResult {
  return {
    status: "available",
    availableDates: ["2026-07-24"],
    availableTimes: ["2026-07-24T17:30:00.000Z"],
    message: "Open times found.",
    ...overrides,
  };
}

describe("result presentation", () => {
  it("groups openings into the current week, next week, and later", () => {
    expect(openingGroup(available(), now)).toBe("this_week");
    expect(openingGroup(available({
      availableDates: ["2026-07-30"],
      availableTimes: ["2026-07-30T17:30:00.000Z"],
    }), now)).toBe("next_week");
    expect(openingGroup(available({
      availableDates: ["2026-08-14"],
      availableTimes: ["2026-08-14T17:30:00.000Z"],
    }), now)).toBe("later");
  });

  it("uses local dates derived from appointment timestamps", () => {
    const result = available({
      availableDates: ["2026-07-25"],
      availableTimes: ["2026-07-24T23:30:00-05:00"],
    });

    expect(datesInUserTime(result)).toEqual([localDateKey("2026-07-24T23:30:00-05:00")]);
    expect(hasDateInWeek(result, 0, now)).toBe(true);
  });

  it("returns the earliest valid appointment and counts every returned time", () => {
    const result = available({
      availableDates: ["2026-07-24", "2026-07-25"],
      availableTimes: [
        "2026-07-25T17:30:00.000Z",
        "invalid",
        "2026-07-24T17:30:00.000Z",
      ],
    });

    expect(earliestAvailableTime(result)).toBe("2026-07-24T17:30:00.000Z");
    expect(countAvailableTimes(result)).toBe(3);
  });

  it("does not turn missing or unsuccessful checks into openings", () => {
    expect(openingGroup(undefined, now)).toBeNull();
    expect(openingGroup({
      status: "unknown",
      availableDates: [],
      message: "Could not confirm.",
    }, now)).toBeNull();
    expect(countAvailableTimes({
      status: "none_in_view",
      availableDates: [],
      message: "No openings.",
    })).toBe(0);
  });

  it("chooses the most useful result view after a scan", () => {
    expect(chooseRecommendedView({ thisWeek: 2, nextWeek: 3, later: 4 })).toBe("this_week");
    expect(chooseRecommendedView({ thisWeek: 0, nextWeek: 1, later: 4 })).toBe("next_week");
    expect(chooseRecommendedView({ thisWeek: 0, nextWeek: 0, later: 3 })).toBe("later");
    expect(chooseRecommendedView({ thisWeek: 0, nextWeek: 0, later: 0 })).toBe("best");
  });

  it("shows only the first five ranked results until the student asks for more", () => {
    const results = ["one", "two", "three", "four", "five", "six", "seven"];

    expect(limitVisibleResults(results, 5)).toEqual(["one", "two", "three", "four", "five"]);
    expect(limitVisibleResults(results, 10)).toEqual(results);
  });
});

describe("student date selection", () => {
  const time = (d:number) => new Date(2026, 6, d, 15, 0).toISOString();
  const sample = available({availableTimes: [time(24),time(28),time(31),time(10)], checkedAt:now.toISOString()});
  it("projects the correct head date, weekdays, count and times from a multi-week volunteer", () => {
    const next = openingsForView(sample,"next_week",null,now)!;
    expect(next.availableTimes).toEqual([time(28),time(31)]);
    expect(next.availableDates).toEqual(["2026-07-28","2026-07-31"]);
    expect(earliestAvailableTime(next)).toBe(time(28));
    expect(openingsForView(sample,"next_week",5,now)?.availableTimes).toEqual([time(31)]);
    expect(openingsForView(sample,"this_week",5,now)?.availableTimes).toEqual([time(24)]);
    expect(openingsForView(sample,"later",null,now)).toBeUndefined();
    expect(openingsForView(sample,"best",null,now)?.availableTimes).not.toContain(time(10));
  });
  it("retains date-only availability without manufacturing a time", () => {
    const d = openingsForView(available({availableTimes:undefined,availableDates:["2026-07-24","2026-07-31"]}),"next_week",null,now);
    expect(d?.availableDates).toEqual(["2026-07-31"]);
    expect(earliestAvailableTime(d)).toBeNull();
  });
  it("discards corrupt saved entries instead of breaking the whole student finder", () => {
    expect(isReadableSavedResult(sample)).toBe(true);
    for (const bad of [null,{...sample,availableTimes:"tomorrow"},{...sample,availableDates:null},{...sample,availableDates:["2026-02-31"]},{...sample,availableTimes:["not a time"]}])
      expect(isReadableSavedResult(bad)).toBe(false);
  });
});
