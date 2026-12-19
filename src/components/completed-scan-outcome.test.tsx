import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CompletedScanOutcome } from "./completed-scan-outcome";

const actions = {
  onCheckAgain: vi.fn(),
  onFindAny: vi.fn(),
  onNewSearch: vi.fn(),
  onViewSessions: vi.fn(),
};

function renderOutcome(overrides: Partial<Parameters<typeof CompletedScanOutcome>[0]> = {}) {
  return renderToStaticMarkup(
    <CompletedScanOutcome
      available={0}
      checkedRange="29 Jul–27 Sept 2026"
      confirmedEmpty={210}
      isStale={false}
      later={0}
      nextWeek={0}
      singleTutor={null}
      temporarilyUnavailable={36}
      temporaryErrors={0}
      thisWeek={0}
      {...actions}
      {...overrides}
    />,
  );
}

describe("completed scan outcome", () => {
  it("leads with the student's confirmed options and distinguishes checked time from date range", () => {
    const markup = renderOutcome({available:25, nextWeek:19, later:6, confirmedEmpty:169, unverifiedCount:22,
      retryableCount:22, onRetryPartial:vi.fn(), checkedTime:"19 Dec 2026, 07:30", checkedRange:"19 Dec–16 Feb 2027"});
    expect(markup).toContain("25 volunteers with open times");
    expect(markup).toContain("Last checked");
    expect(markup).toContain("19 Dec 2026, 07:30");
    expect(markup).toContain("Dates searched");
    expect(markup).toContain("19 Dec–16 Feb 2027");
    expect(markup).toMatch(/<b>19<\/b> next week/);
    expect(markup).toMatch(/<b>6<\/b> later/);
    expect(markup).not.toMatch(/Partial results|194 of 216|Retry 22|couldn’t be checked|>Check again</);
  });
  it("does not warn or offer a partial retry when all are verified", () => {
    const markup = renderOutcome({available:2,unverifiedCount:0,confirmedEmpty:3,thisWeek:2});
    expect(markup).not.toMatch(/couldn’t be checked|>Check again</);
  });
  it("never offers a targeted retry when no unresolved calendar is eligible", () => {
    const markup = renderOutcome({available:2,unverifiedCount:8,retryableCount:0,onRetryPartial:vi.fn()});
    expect(markup).toContain("2 volunteers with open times");
    expect(markup).not.toMatch(/Try again later|couldn’t be checked|>Check again</);
  });
  it("separates confirmed empty from unknown checks and labels a targeted retry", () => {
    const markup = renderOutcome({confirmedEmpty:1, temporarilyUnavailable:0, temporaryErrors:99, unverifiedCount:99, retryableCount:99, onRetryPartial: vi.fn()});
    expect(markup).toContain("Search incomplete");
    expect(markup).toContain("No openings found yet");
    expect(markup).not.toContain("1 of 100 calendars verified.");
    expect(markup).toContain("They may still have openings.");
    expect(markup).toContain("Check again");
    expect(markup).not.toContain("No sessions available right now");
  });
  it("does not promise a retry while all unresolved calendars are cooling down", () => {
    const markup = renderOutcome({confirmedEmpty:2, temporarilyUnavailable:3, retryableCount:0});
    expect(markup).toContain("Try again later");
    expect(markup).toContain("Official volunteer list");
    expect(markup).not.toMatch(/Retry 3 calendars|>Check again</);
  });
  it("keeps diagnostic counts and the retry out of the positive result summary", () => {
    const markup = renderOutcome({available:3, confirmedEmpty:180, temporarilyUnavailable:40, temporaryErrors:2, thisWeek:1});
    expect(markup).toContain("3 volunteers with open times");
    expect(markup).not.toContain("183 of 225 calendars verified.");
    expect(markup).not.toMatch(/couldn’t be checked|>Check again</);
    expect(markup).toContain("View available sessions");
  });
  it("limits a truly empty search to the checked dates", () => {
    const markup = renderOutcome({temporarilyUnavailable:0});
    expect(markup).toContain("No openings in the checked dates");
    expect(markup).toContain("29 Jul–27 Sept 2026");
    expect(markup).not.toContain("Partial results");
  });
  it("personalizes an available result for one named volunteer", () => {
    const markup = renderOutcome({
      available: 1,
      confirmedEmpty: 0,
      singleTutor: "Kofi Mensah",
      thisWeek: 1,
    });

    expect(markup).toContain("Kofi Mensah has available sessions");
    expect(markup).toContain("Review Kofi Mensah’s dates, then choose your time on Google.");
    expect(markup).toContain("View Kofi Mensah’s sessions");
    expect(markup).not.toContain("1 volunteer with open times");
  });

  it("personalizes a confirmed empty result for one named volunteer", () => {
    const markup = renderOutcome({
      available: 0,
      confirmedEmpty: 1,
      singleTutor: "Kofi Mensah",
      temporarilyUnavailable: 0,
    });

    expect(markup).toContain("Kofi Mensah has no available sessions right now");
    expect(markup).toContain("We checked Kofi Mensah’s calendar");
    expect(markup).toContain("Check Kofi Mensah again");
    expect(markup).toContain("Search another volunteer");
    expect(markup).not.toContain("We checked every volunteer calendar ready now");
  });

  it("uses a full error only when the search produced no reliable result", () => {
    const markup = renderOutcome({
      confirmedEmpty: 0,
      temporarilyUnavailable: 0,
      temporaryErrors: 4,
    });

    expect(markup).toContain("Search incomplete");
    expect(markup).toContain("We couldn’t check availability");
    expect(markup).toContain("Check again");
    expect(markup).not.toContain("No sessions available right now");
  });

  it("personalizes an unreliable result without calling it no availability", () => {
    const markup = renderOutcome({
      confirmedEmpty: 0,
      singleTutor: "Kofi Mensah",
      temporarilyUnavailable: 0,
      temporaryErrors: 1,
    });

    expect(markup).toContain("We couldn’t confirm Kofi Mensah’s availability");
    expect(markup).toContain("This does not mean there are no sessions");
    expect(markup).toContain("Check again");
    expect(markup).toContain("Search another volunteer");
    expect(markup).not.toContain("Kofi Mensah has no available sessions");
  });

  it("keeps a restored result visible while clearly marking it as stale", () => {
    const markup = renderOutcome({
      available: 1,
      confirmedEmpty: 0,
      isStale: true,
      thisWeek: 1,
    });

    expect(markup).toContain("1 volunteer with open times");
    expect(markup).toContain("Checked earlier");
    expect(markup).toContain("Availability may have changed");
  });

  it("guides a student away from a temporarily unavailable single calendar", () => {
    const markup = renderOutcome({
      confirmedEmpty: 0,
      singleTutor: "Aaron Ludwig",
      temporarilyUnavailable: 1,
      temporaryErrors: 0,
    });

    expect(markup).toContain("Aaron Ludwig’s calendar is temporarily unavailable");
    expect(markup).toContain("Search all volunteers");
    expect(markup).not.toContain(">Check again<");
  });

  it("explains the unusual case where every listed calendar is still waiting", () => {
    const markup = renderOutcome({
      confirmedEmpty: 0,
      singleTutor: null,
      temporarilyUnavailable: 246,
      temporaryErrors: 0,
    });

    expect(markup).toContain("Calendars are waiting briefly");
    expect(markup).toContain("Waiting calendars automatically return");
    expect(markup).toContain("No calendar has been removed permanently");
    expect(markup).toContain("Official volunteer list");
    expect(markup).not.toContain(">Check again<");
    expect(markup).not.toContain("No sessions available right now");
  });
});
