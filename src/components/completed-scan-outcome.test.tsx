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
  it("separates confirmed empty from unknown checks and labels a targeted retry", () => {
    const markup = renderOutcome({confirmedEmpty:1, temporarilyUnavailable:0, temporaryErrors:99, unverifiedCount:99, retryableCount:99, onRetryPartial: vi.fn()});
    expect(markup).toContain("Partial results");
    expect(markup).toContain("No openings in the calendars we verified");
    expect(markup).toContain("1 of 100 calendars verified.");
    expect(markup).toContain("99 are still unverified.");
    expect(markup).toContain("Retry 99 calendars");
    expect(markup).not.toContain("No sessions available right now");
  });
  it("does not promise a retry while all unresolved calendars are cooling down", () => {
    const markup = renderOutcome({confirmedEmpty:2, temporarilyUnavailable:3, retryableCount:0});
    expect(markup).toContain("2 of 5 calendars verified.");
    expect(markup).toContain("Official volunteer list");
    expect(markup).not.toContain("Retry 3 calendars");
  });
  it("shows mixed coverage even when real openings were found", () => {
    const markup = renderOutcome({available:3, confirmedEmpty:180, temporarilyUnavailable:40, temporaryErrors:2, thisWeek:1});
    expect(markup).toContain("3 volunteers with open times");
    expect(markup).toContain("183 of 225 calendars verified.");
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
    expect(markup).toContain("View Kofi Mensah’s available dates below");
    expect(markup).toContain("View Kofi Mensah’s sessions");
    expect(markup).toContain("Search another volunteer");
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
    expect(markup).not.toContain("No sessions available right now");
  });
});
