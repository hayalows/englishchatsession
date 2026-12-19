import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchSlotResult } from "../lib/slot-request";

const boardSource = readFileSync(new URL("./availability-board.tsx", import.meta.url), "utf8");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("availability request retry", () => {
  it("retries a temporary provider result once and returns the recovered result", async () => {
    vi.useFakeTimers();
    const recovered = {
      status: "available" as const,
      availableDates: ["2026-08-01"],
      checkedAt: "2026-07-29T12:00:01.000Z",
      message: "1 available date confirmed from Google Calendar.",
      reasonCode: "confirmed_dates" as const,
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: "unknown",
          availableDates: [],
          checkedAt: "2026-07-29T12:00:00.000Z",
          message: "Google Calendar could not be reached reliably.",
          reasonCode: "request_failed",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => recovered,
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = fetchSlotResult("https://calendar.google.com/calendar/appointments/schedules/abc");
    await vi.runAllTimersAsync();

    await expect(result).resolves.toEqual(recovered);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("finder state cues", () => {
  it("uses the shared Finder app icon and compact mobile brand label", () => {
    expect(boardSource).toContain('src="/app-icon.svg"');
    expect(boardSource).toContain('className="brand-short">ECF</span>');
  });

  it("records one user scan request without instrumenting calendar checks", () => {
    expect(boardSource).toContain("trackScanStarted(scanMode)");
    expect(boardSource).not.toContain("trackScanStarted(page.bookingUrl)");
    expect(boardSource).not.toContain("trackScanStarted(url)");
  });

  it("shows the loading spinner only through the loading branch of the primary action", () => {
    expect(boardSource).toContain('{loading ? <span className="loading-spinner" aria-hidden="true" /> : null}');
    expect(boardSource.match(/className="loading-spinner"/g)).toHaveLength(1);
  });

  it("keeps continuous decorative motion separate from the measured fill of a running scan", () => {
    const start = boardSource.indexOf('{scan?.state === "running" ? (');
    const end = boardSource.indexOf(') : scan &&', start);
    const running = boardSource.slice(start, end);
    expect(running).toContain('aria-valuenow={scan.completed}');
    expect(running).toContain('width: `${scan.completed / scan.total * 100}%`');
    expect(running).toContain('aria-hidden="true" className="conversation-fill-light"');
    expect(running).not.toMatch(/key=\{Math\.floor\(4\s*\*/);
    expect(boardSource.match(/className="conversation-fill-light"/g)).toHaveLength(1);
    expect(boardSource).not.toContain('className="progress-track is-active"');
    const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.conversation-progress \.progress-track span\{[^}]*overflow:hidden/);
    expect(css).toMatch(/animation: conversation-fill-drift [^;]+ infinite alternate/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.conversation-fill-light \{ display: none; animation: none; /);
  });

  it("keeps the positive partial note and targeted action in the same native disclosure", () => {
    const disclosure = boardSource.match(/<details className="finder-trust">[\s\S]*?<\/details>/)?.[0];
    expect(disclosure).toMatch(/<summary(?:\s[^>]*)?>How availability is checked<\/summary>/);
    expect(disclosure).toContain("hasFoundOpenings && retryPlan.missing.length > 0");
    expect(disclosure).toContain("Some calendars couldn’t be checked.");
    expect(disclosure).toContain('retryPlan.eligible.length > 0 ? <button type="button" onClick={() => retryRemaining(true)}>Check again</button>');
    expect(disclosure).toContain("<span>Try again later.</span>");
    expect(boardSource.match(/Some calendars couldn’t be checked\./g)).toHaveLength(1);
  });

  it("keeps the named-search restart above the positive outcome", () => {
    expect(boardSource).toContain('className="new-results-search" onClick={openAnotherSearch} type="button">{singleScannedTutor ? "Search another volunteer" : "New search"}');
  });

  it("starts a fresh search from finished results and supports Enter in name search", () => {
    expect(boardSource).toContain('navOffersNewSearch ? "New search" : "Check availability"');
    expect(boardSource).toMatch(/function openAnotherSearch[\s\S]{0,180}setScanMode\("name"\);[\s\S]{0,55}setQuery\(""\)/);
    expect(boardSource).toContain('if (scanMode === "name") requestScan();');
  });

  it("uses native labeled phone filters without maintaining separate filter state", () => {
    const controls = boardSource.match(/<div className="mobile-filter-shell">[\s\S]*?<div className="result-sections"/)?.[0];
    expect(controls).toContain("<span>Showing</span>");
    expect(controls).toContain("<span>Day</span>");
    expect(controls).toContain("selectResultFilter(event.target.value as ResultFilter)");
    expect(controls).toContain('setWeekdayFilter(event.target.value === "" ? null : Number(event.target.value))');
    expect(controls).toContain("weekdayOptions.map");
    expect(boardSource).toMatch(/function selectResultFilter[\s\S]{0,120}setWeekdayFilter\(null\)/);
  });

  it("keeps an accessible results help toggle and a stable first-group jump target", () => {
    expect(boardSource).toContain('aria-controls="results-help-content"');
    expect(boardSource).toContain('aria-expanded={showResultsHelp}');
    expect(boardSource).toContain('id="results-help-content" hidden={!showResultsHelp}');
    expect(boardSource).toContain('ref={index === 0 ? firstResultHeadingRef : undefined}');
  });

  it("keeps the original setup footer and groups the post-search sentence ending", () => {
    expect(boardSource).toContain('<span className="footer-chat-session">Chat session.</span>');
    expect(boardSource).toContain('<span className="post-search-footer-tail">English Chat <span className="post-search-footer-ending">volunteer sessions.</span></span>');
  });

  it("mirrors constrained selected values without giving them a second accessible name", () => {
    expect(boardSource.match(/className="mobile-filter-current" aria-hidden="true"/g)).toHaveLength(2);
    const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
    expect(css).toContain("@container (max-width: 14rem)");
    expect(css).toMatch(/\.mobile-filter-current \{[\s\S]*pointer-events:none/);
    expect(css).toContain("select:focus + .mobile-filter-current");
  });

  it("renders one approved hero heading before and after restoring a scan", () => {
    const hero = boardSource.match(/<div className="hero-copy">[\s\S]*?<aside/)?.[0];
    expect(hero?.match(/<h1 id="page-title">/g)).toHaveLength(1);
    expect(hero).toContain('Find your next <span className="chat-title-accent">English Chat.</span>');
    expect(hero).not.toMatch(/isSearchSetup|Find an available English Chat session|BYU-Pathway English Chat/);
  });

  it("pairs desktop period controls with a native day picker before the results", () => {
    const desktop = boardSource.match(/className="desktop-filter-bar"[\s\S]*?className="mobile-filter-shell"/)?.[0];
    expect(desktop).toContain('role="group" aria-label="Showing"');
    expect(desktop).toContain('className="desktop-day-filter"');
    expect(desktop).toContain('setWeekdayFilter(event.target.value === "" ? null : Number(event.target.value))');
    expect(boardSource).not.toContain('className="results-heading"');
  });

  it("labels the displayed local recommended dates and leaves date tiles informational", () => {
    const tiles = boardSource.match(/<div className="date-list"[\s\S]*?<\/div>/)?.[0];
    expect(boardSource).toContain("const availableDates = datesInUserTime(result);");
    expect(tiles).toContain("const recommended = isRecommendedDay(date);");
    expect(tiles).toContain('className="recommended-date-mark" aria-hidden="true">★');
    expect(tiles).toContain('className="sr-only">, recommended day');
    expect(tiles).not.toContain("<small>Recommended</small>");
    expect(tiles).not.toMatch(/Tue\/Fri|<button|<a |onClick/);
    expect(boardSource).toContain("A star marks a recommended Tuesday or Friday. It isn’t a booking requirement.");
    expect(boardSource).not.toContain("BYU-Pathway English Chat</p>");
  });

  it("keeps the initiating recheck focusable and hands off focus only without scrolling", () => {
    const handler = boardSource.match(/async function refreshResultCard[\s\S]*?async function startScan/)?.[0];
    expect(handler).toContain("if (hasActiveCheck) return;");
    expect(handler).toContain("watchResultCardFocus(booking.bookingUrl, button)");
    expect(handler).not.toMatch(/\.focus\(|scrollTo/);
    expect(boardSource).toContain("aria-disabled={refreshingCard === booking.bookingUrl || undefined}");
    expect(boardSource).toContain("hasActiveCheck && refreshingCard !== booking.bookingUrl");
    expect(boardSource).toContain("target?.focus({ preventScroll: true })");
    expect(boardSource).toContain("attempt.cancelled");
    expect(boardSource).toContain('window.addEventListener("wheel", cancel');
  });

  it("clears only date and day selections that are no longer available", () => {
    expect(boardSource).toContain('filter !== "best" && counts.available > 0 && counts[filter] === 0');
    expect(boardSource).toContain("weekdayFilter !== null && !weekdayOptions.some((option) => option.day === weekdayFilter)");
    expect(boardSource).toMatch(/if \(selectedPeriodUnavailable\) \{[\s\S]*?setFilter\("best"\);[\s\S]*?\} else if \(selectedWeekdayUnavailable\) \{\s*setWeekdayFilter\(null\)/);
    expect(boardSource).toContain("refreshingCard !== null || selectedPeriodUnavailable || selectedWeekdayUnavailable");
  });

  it("keeps volunteer-name search behind progressive disclosure", () => {
    expect(boardSource).toContain("Looking for a specific volunteer?");
    expect(boardSource).toContain('disabled={scanMode !== "name"}');
    expect(boardSource).not.toContain('className="scan-mode-options"');
  });

  it("keeps public operational copy calm and renames the list refresh action", () => {
    expect(boardSource).toContain("Update volunteer list");
    expect(boardSource).toContain("currently waiting.");
    expect(boardSource).not.toContain("Try problem checks again");
  });

  it("keeps the official Google URL available to the student copy action", () => {
    expect(boardSource).toContain("<CopyIconButton");
    expect(boardSource).toContain("bookingUrl={booking.bookingUrl}");
    expect(boardSource).toContain("Choose a time on Google");
  });

  it("names the volunteer in the booking and recheck controls without replacing their visible labels", () => {
    expect(boardSource).toContain('Choose a time on Google for ${booking.tutor} (opens in a new tab)');
    expect(boardSource).toContain('Check latest times for ${booking.tutor}');
  });

});
