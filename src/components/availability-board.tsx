"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";

import { CompletedScanOutcome } from "@/components/completed-scan-outcome";
import { CopyIconButton } from "@/components/copy-icon-button";
import { getWeekWindow } from "@/lib/date-window";
import { FirstAppearanceTracker } from "@/lib/first-appearance";
import {
  type BookingUrlCatalog,
  type LinkHealthMap,
  type LinkHealthReason,
  isLinkPaused,
  markLinkHealthy,
  markLinkPaused,
  planLinkChecks,
  reconcileLinkHealth,
  scheduleUnavailableCooldown,
  TEMPORARY_FAILURE_COOLDOWN_MS,
} from "@/lib/link-health";
import type { SlotResult, TutorCheckStatus } from "@/lib/monitoring/results";
import { runProgressiveScan } from "@/lib/progressive-scan";
import {
  chooseRecommendedView,
  countAvailableTimes,
  datesInUserTime,
  earliestAvailableTime,
  openingsForView,
  isReadableSavedResult,
  limitVisibleResults,
  openingGroup,
  type OpeningGroup,
} from "@/lib/result-presentation";
import { normalizeStoredScan, type StoredScanReport } from "@/lib/saved-scan";
import { fetchSlotResult, SlotRequestError } from "@/lib/slot-request";
import { trackScanStarted } from "@/lib/analytics/client";

type BookingPage = { tutor: string | null; bookingUrl: string };
type ResultCardFocus = {
  bookingUrl: string;
  button: HTMLButtonElement;
  startTop: number;
  cancelled: boolean;
  stop: () => void;
};

type Availability = { checkedAt: string; bookingPages: BookingPage[] };
type ScanMode = "all" | "name";
type ResultFilter = "best" | "this_week" | "next_week" | "later";
type ResultSection = OpeningGroup | "needs_attention" | "none_in_view" | "not_checked";
type ScanReport = StoredScanReport;
type StoredResults = {
  version: 2 | 3;
  savedAt: string;
  results: Record<string, SlotResult>;
  scan?: ScanReport;
};
type StoredLinkHealth = {
  version: 1;
  savedAt: string;
  health: LinkHealthMap;
  catalog: BookingUrlCatalog;
};

const STORAGE_KEY = "english-chat-booking-results:v2";
const LINK_HEALTH_STORAGE_KEY = "english-chat-link-health:v1";
const RESULT_STALE_AFTER_MS = 10 * 60 * 1000;
const RESULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DIRECT_HTTP_SCAN_CONCURRENCY = 10;
const INITIAL_RESULT_LIMIT = 5;
const VALID_STATUSES = new Set<TutorCheckStatus>(["available", "none_in_view", "unknown", "failed"]);
const OFFICIAL_SCHEDULE = "https://sites.google.com/view/english-chat-student-center/Scheduling?authuser=0";
const PREPARE_PAGE = "https://sites.google.com/view/english-chat-student-center/English-Chat-Structure?authuser=0";

const FILTERS: { value: ResultFilter; label: string }[] = [
  { value: "best", label: "Best openings" },
  { value: "this_week", label: "This week" },
  { value: "next_week", label: "Next week" },
  { value: "later", label: "Later" },
];

const SECTION_LABELS: Record<OpeningGroup, string> = {
  this_week: "Open this week",
  next_week: "Open next week",
  later: "Open later",
};

function displayTime(value?: string | null) {
  if (!value) return "Not checked yet";
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "Not checked yet";
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function displayDate(value: string) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00`) : new Date(value);
  return Number.isNaN(date.valueOf())
    ? value
    : new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" }).format(date);
}

function displayOpening(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? value
    : new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
}

function displayCheckedRange(start?: string, end?: string) {
  if (!start || !end) return "";
  const startDate = new Date(`${start}T12:00:00`);
  const endDate = new Date(`${end}T12:00:00`);
  if (Number.isNaN(startDate.valueOf()) || Number.isNaN(endDate.valueOf())) return "";
  return `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(startDate)}–${new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(endDate)}`;
}

function displayWeekRange(start?: Date, end?: Date) {
  if (!start || !end) return "";
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric" });
  const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
  return start.getMonth() === end.getMonth()
    ? `${day.format(start)}–${dayMonth.format(end)}`
    : `${dayMonth.format(start)}–${dayMonth.format(end)}`;
}

function isRecommendedDay(value: string) {
  const day = new Date(`${value}T12:00:00`).getDay();
  return day === 2 || day === 5;
}

// A recheck can remove or regroup a card. While the request is outstanding,
// deliberate movement takes precedence over a later focus fallback.
function watchResultCardFocus(bookingUrl: string, button: HTMLButtonElement): ResultCardFocus {
  const cancel = () => { attempt.cancelled = true; };
  const onFocus = (event: FocusEvent) => {
    if (event.target !== button && event.target !== document.body && event.target !== document.documentElement) cancel();
  };
  const onPointer = (event: PointerEvent) => {
    if (!(event.target instanceof Node) || !button.contains(event.target)) cancel();
  };
  const onKey = (event: KeyboardEvent) => {
    if (["Tab", "PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"].includes(event.key)) cancel();
  };
  const stop = () => {
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("pointerdown", onPointer, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("wheel", cancel, true);
    window.removeEventListener("touchmove", cancel, true);
  };
  const attempt = { bookingUrl, button, startTop: button.getBoundingClientRect().top, cancelled: false, stop };
  document.addEventListener("focusin", onFocus);
  document.addEventListener("pointerdown", onPointer, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("wheel", cancel, { capture: true, passive: true });
  window.addEventListener("touchmove", cancel, { capture: true, passive: true });
  return attempt;
}

function isCurrent(value?: string) {
  return Boolean(value && Date.now() - new Date(value).valueOf() < RESULT_STALE_AFTER_MS);
}

function isRetained(value?: string) {
  return Boolean(value && Date.now() - new Date(value).valueOf() < RESULT_RETENTION_MS);
}

function readStoredResults() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as StoredResults | null;
    if (!saved || (saved.version !== 2 && saved.version !== 3) || typeof saved.results !== "object") {
      return { results: {}, expired: false, scan: null };
    }
    const results = Object.fromEntries(
      Object.entries(saved.results).filter(([, result]) => result && isReadableSavedResult(result) && isRetained(result.checkedAt)),
    );
    return {
      results,
      expired: Object.values(results).some((result) => !isCurrent(result.checkedAt)),
      scan: saved.version === 3 && isRetained(saved.scan?.finishedAt ?? saved.scan?.startedAt) ? normalizeStoredScan(saved.scan, saved.savedAt) : null,
    };
  } catch {
    return { results: {}, expired: false, scan: null };
  }
}

function readStoredLinkHealth() {
  try {
    const saved = JSON.parse(localStorage.getItem(LINK_HEALTH_STORAGE_KEY) ?? "null") as StoredLinkHealth | null;
    if (!saved || saved.version !== 1 || typeof saved.health !== "object" || typeof saved.catalog !== "object") {
      return { health: {}, catalog: {} };
    }
    // Damaged browser storage must never block a healthy volunteer directory.
    const record = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
    if (!record(saved.health) || !record(saved.catalog)) return {health:{},catalog:{}};
    const catalog = Object.fromEntries(Object.entries(saved.catalog).filter(([, urls]) => Array.isArray(urls) && urls.every(u => typeof u === "string")));
    const health = Object.fromEntries(Object.entries(saved.health).filter(([, h]) => record(h) &&
      ["healthy","paused"].includes(h.status) && typeof h.lastCheckedAt === "string" && Number.isFinite(Date.parse(h.lastCheckedAt)) &&
      Number.isInteger(h.consecutiveFailureCount) && h.consecutiveFailureCount >= 0 &&
      (h.status !== "paused" || (typeof h.retryAfter === "string" && Number.isFinite(Date.parse(h.retryAfter))))));
    return {health,catalog};
  } catch {
    return { health: {}, catalog: {} };
  }
}

function temporaryHealthReason(error: unknown): Exclude<LinkHealthReason, "confirmed_dates" | "confirmed_empty_range" | "schedule_unavailable"> {
  if (error instanceof SlotRequestError && error.status === 429) return "rate_limited";
  if (
    (error instanceof SlotRequestError && error.status === 504)
    || (error instanceof Error && (error.name === "TimeoutError" || /timed? out/i.test(error.message)))
  ) {
    return "request_timeout";
  }
  return "temporary_provider_failure";
}

function resultSection(result: SlotResult | undefined, now: Date): ResultSection {
  const opening = openingGroup(result, now);
  if (opening) return opening;
  if (result?.status === "unknown" || result?.status === "failed") return "needs_attention";
  if (result?.status === "none_in_view") return "none_in_view";
  return "not_checked";
}

export function AvailabilityBoard() {
  const [availability, setAvailability] = useState<Availability | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [slotResults, setSlotResults] = useState<Record<string, SlotResult>>({});
  const [scanMode, setScanMode] = useState<ScanMode>("all");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ResultFilter>("best");
  const [scan, setScan] = useState<ScanReport | null>(null);
  const [showScanControls, setShowScanControls] = useState(false);
  const [resultsExpired, setResultsExpired] = useState(false);
  const [refreshingCard, setRefreshingCard] = useState<string | null>(null);
  const [cardAnnouncement, setCardAnnouncement] = useState("");
  const [localNow, setLocalNow] = useState<Date | null>(null);
  const [linkHealth, setLinkHealth] = useState<LinkHealthMap>({});
  const [bookingUrlCatalog, setBookingUrlCatalog] = useState<BookingUrlCatalog>({});
  const [linkHealthLoaded, setLinkHealthLoaded] = useState(false);
  const [healthNow, setHealthNow] = useState<number | null>(null);
  const [visibleResultLimit, setVisibleResultLimit] = useState(INITIAL_RESULT_LIMIT);
  const [weekdayFilter, setWeekdayFilter] = useState<number | null>(null);
  const [showResultsHelp, setShowResultsHelp] = useState(false);
  const [resultsJump, setResultsJump] = useState(0);
  const completedResultsJumpRef = useRef(0);
  const siteHeaderRef = useRef<HTMLElement | null>(null);
  const firstResultHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const resultCardHeadingsRef = useRef(new Map<string, HTMLHeadingElement>());
  const firstNewResultUrlRef = useRef<string | null>(null);
  const availabilitySummaryRef = useRef<HTMLElement | null>(null);
  const retryFocusRef = useRef<HTMLElement | null>(null);
  const recheckButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const recheckFocusRef = useRef<ResultCardFocus | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const autoSelectedRef = useRef<string | null>(null);
  const initiatedScanRef = useRef(false);
  const outcomeRef = useRef<HTMLDivElement | null>(null);
  const linkHealthRef = useRef<LinkHealthMap>({});
  const bookingUrlCatalogRef = useRef<BookingUrlCatalog>({});
  const appearanceTrackerRef = useRef(new FirstAppearanceTracker());

  const updateLinkHealth = useCallback((updater: (current: LinkHealthMap) => LinkHealthMap) => {
    setLinkHealth((current) => {
      const next = updater(current);
      linkHealthRef.current = next;
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setMessage(null);
    try {
      const response = await fetch("/api/availability", { cache: "no-store" });
      const payload = (await response.json()) as Availability & { message?: string };
      if (!response.ok) throw new Error(payload.message ?? "Unable to read the English Chat scheduling page.");
      const reconciled = reconcileLinkHealth(
        linkHealthRef.current,
        bookingUrlCatalogRef.current,
        payload.bookingPages,
      );
      linkHealthRef.current = reconciled.health;
      bookingUrlCatalogRef.current = reconciled.catalog;
      setLinkHealth(reconciled.health);
      setBookingUrlCatalog(reconciled.catalog);
      setAvailability(payload);
      const validUrls = new Set(payload.bookingPages.map((page) => page.bookingUrl));
      setSlotResults((current) => Object.fromEntries(
        Object.entries(current).filter(([url, result]) => validUrls.has(url) && (result.status === "checking" || isRetained(result.checkedAt))),
      ));
      setScan((current) => {
        if (!current) return current;
        const completedUrls = current.completedUrls.filter((url) => validUrls.has(url));
        const urls = current.urls.filter((url) => validUrls.has(url));
        if (!completedUrls.length && !urls.length) return null;
        return { ...current, completedUrls, urls };
      });
    } catch (error) {
      setMessage(error instanceof TypeError ? "The volunteer list didn’t load. Check your connection and try again." : error instanceof Error ? error.message : "The volunteer list didn’t load. Please try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let midnightTimer: number;
    const updateAtMidnight = () => {
      const now = new Date();
      setLocalNow(now);
      const nextDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      midnightTimer = window.setTimeout(updateAtMidnight, nextDay.valueOf() - now.valueOf() + 1000);
    };
    updateAtMidnight();
    return () => window.clearTimeout(midnightTimer);
  }, []);

  useEffect(() => {
    setHealthNow(Date.now());
    const timer = window.setInterval(() => { setHealthNow(Date.now()); setLocalNow(new Date()); }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const stored = readStoredResults();
    const storedHealth = readStoredLinkHealth();
    appearanceTrackerRef.current.restore(
      Object.entries(stored.results)
        .filter(([, result]) => result.status === "available")
        .map(([url]) => url),
    );
    setSlotResults(stored.results);
    setResultsExpired(stored.expired);
    setScan(stored.scan);
    linkHealthRef.current = storedHealth.health;
    bookingUrlCatalogRef.current = storedHealth.catalog;
    setLinkHealth(storedHealth.health);
    setBookingUrlCatalog(storedHealth.catalog);
    setLinkHealthLoaded(true);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setSlotResults((current) => Object.fromEntries(
        Object.entries(current).filter(([, result]) => result.status === "checking" || !VALID_STATUSES.has(result.status) || isRetained(result.checkedAt)),
      ));
      setResultsExpired(Object.values(slotResults).some((result) => VALID_STATUSES.has(result.status) && !isCurrent(result.checkedAt)));
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [slotResults]);

  useEffect(() => {
    if (!linkHealthLoaded) return;
    try {
      localStorage.setItem(LINK_HEALTH_STORAGE_KEY, JSON.stringify({
        version: 1,
        savedAt: new Date().toISOString(),
        health: linkHealth,
        catalog: bookingUrlCatalog,
      } satisfies StoredLinkHealth));
    } catch {
      // Browser storage is optional.
    }
  }, [bookingUrlCatalog, linkHealth, linkHealthLoaded]);

  useEffect(() => {
    if (!linkHealthLoaded) return;
    const persisted = Object.fromEntries(
      Object.entries(slotResults).filter(([, result]) => VALID_STATUSES.has(result.status) && isRetained(result.checkedAt)),
    );
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        version: 3,
        savedAt: new Date().toISOString(),
        results: persisted,
        scan: scan
          ? {
            ...scan,
            state: scan.state === "running" ? "stopped" : scan.state,
            finishedAt: scan.state === "running" ? new Date().toISOString() : scan.finishedAt,
          }
          : undefined,
      } satisfies StoredResults));
    } catch {
      // Browser storage is optional.
    }
  }, [scan, slotResults, linkHealthLoaded]);

  const bookingPages = useMemo(() => availability?.bookingPages ?? [], [availability]);
  const pausedLinkCount = useMemo(() => healthNow === null
    ? 0
    : bookingPages.filter((page) => isLinkPaused(linkHealth[page.bookingUrl], healthNow)).length,
  [bookingPages, healthNow, linkHealth]);
  const searchedPages = useMemo(() => {
    if (scanMode === "all") return bookingPages;
    const normalizedQuery = query.trim().toLocaleLowerCase();
    if (!normalizedQuery) return [];
    return bookingPages.filter((booking) => (booking.tutor ?? "English Chat volunteer").toLocaleLowerCase().includes(normalizedQuery));
  }, [bookingPages, query, scanMode]);
  const resultPages = useMemo(() => {
    if (!scan?.urls.length) return scanMode === "name" && query.trim() ? searchedPages : bookingPages;
    const scanUrls = new Set(scan.completedUrls);
    return bookingPages.filter((booking) => scanUrls.has(booking.bookingUrl));
  }, [bookingPages, query, scan, scanMode, searchedPages]);
  const thisWeekWindow = useMemo(() => localNow ? getWeekWindow(0, localNow) : null, [localNow]);
  const nextWeekWindow = useMemo(() => localNow ? getWeekWindow(1, localNow) : null, [localNow]);

  const counts = useMemo(() => {
    const next = {
      available: 0,
      this_week: 0,
      next_week: 0,
      later: 0,
      none_in_view: 0,
      needs_attention: 0,
      not_checked: 0,
      checking: 0,
    };
    if (!localNow) return next;
    for (const booking of resultPages) {
      const result = slotResults[booking.bookingUrl];
      if (result?.status === "available") {
        if (openingsForView(result, "best", null, localNow)) next.available += 1;
        for (const group of ["this_week","next_week","later"] as const) {
          if (openingsForView(result, group, null, localNow)) next[group] += 1;
        }
      } else if (result?.status === "none_in_view") {
        next.none_in_view += 1;
      } else if (result?.status === "unknown" || result?.status === "failed") {
        next.needs_attention += 1;
      } else if (result?.status === "checking") {
        next.checking += 1;
      } else {
        next.not_checked += 1;
      }
    }
    return next;
  }, [localNow, resultPages, slotResults]);

  const displayResults = useMemo(() => {
    if (!localNow) return {} as Record<string, SlotResult | undefined>;
    return Object.fromEntries(resultPages.map(page => [page.bookingUrl, openingsForView(slotResults[page.bookingUrl], filter, weekdayFilter, localNow)]));
  }, [filter, weekdayFilter, localNow, resultPages, slotResults]);
  const visiblePages = useMemo(() => resultPages
    .filter(page => !!displayResults[page.bookingUrl])
    .sort((a,b) => {
      const key = (url: string) => {
        const r = displayResults[url];
        const time = earliestAvailableTime(r);
        return time ? Date.parse(time) : new Date((r?.availableDates[0] ?? "") + "T00:00:00").valueOf();
      };
      return key(a.bookingUrl) - key(b.bookingUrl) || (a.tutor ?? "").localeCompare(b.tutor ?? "");
    }), [displayResults, resultPages]);

  const weekdayOptions = useMemo(() => {
    if (counts.available <= INITIAL_RESULT_LIMIT) return [] as { day: number; label: string; count: number }[];
    const countsByDay = new Map<number, number>();
    for (const booking of resultPages) {
      const result = localNow ? openingsForView(slotResults[booking.bookingUrl], filter, null, localNow) : undefined;
      if (!result) continue;
      const days = new Set(datesInUserTime(result).map((date) => new Date(`${date}T12:00:00`).getDay()));
      for (const day of days) countsByDay.set(day, (countsByDay.get(day) ?? 0) + 1);
    }
    if (countsByDay.size < 2) return [];
    const formatter = new Intl.DateTimeFormat("en-GB", { weekday: "short" });
    return [...countsByDay.entries()]
      .sort(([left], [right]) => left - right)
      .map(([day, count]) => ({
        day,
        count,
        label: formatter.format(new Date(2026, 7, 2 + day)),
      }));
  }, [counts.available, filter, localNow, resultPages, slotResults]);

  const selectedPeriodUnavailable = filter !== "best" && counts.available > 0 && counts[filter] === 0;
  const selectedWeekdayUnavailable = weekdayFilter !== null && !weekdayOptions.some((option) => option.day === weekdayFilter);

  const limitedVisiblePages = useMemo(
    () => limitVisibleResults(visiblePages, visibleResultLimit),
    [visiblePages, visibleResultLimit],
  );

  const sections = useMemo(() => {
    if (!localNow) return [] as { key: OpeningGroup; pages: BookingPage[] }[];
    const grouped = new Map<OpeningGroup, BookingPage[]>();
    for (const page of limitedVisiblePages) {
      const key = resultSection(displayResults[page.bookingUrl], localNow);
      if (key !== "this_week" && key !== "next_week" && key !== "later") continue;
      grouped.set(key, [...(grouped.get(key) ?? []), page]);
    }
    const order: OpeningGroup[] = ["this_week", "next_week", "later"];
    return order.flatMap((key) => grouped.has(key) ? [{ key, pages: grouped.get(key)! }] : []);
  }, [limitedVisiblePages, localNow, displayResults]);

  const scanCounts = useMemo(() => {
    const completedUrls = scan?.completedUrls ?? [];
    const values = completedUrls.map((url) => slotResults[url]?.status ?? "not_checked");
    const inGroup = (group: ResultFilter) => localNow ? completedUrls.filter(url => openingsForView(slotResults[url], group, null, localNow)).length : 0;
    return {
      available: inGroup("best"),
      thisWeek: inGroup("this_week"),
      nextWeek: inGroup("next_week"),
      later: inGroup("later"),
      none: values.filter((status) => status === "none_in_view").length,
      attention: values.filter((status) => status === "unknown" || status === "failed").length,
      unavailable: completedUrls.filter((url) => slotResults[url]?.reasonCode === "schedule_unavailable").length
        + (scan?.waitingCount ?? 0),
      unverified: completedUrls.filter((url) => {
        const result = slotResults[url];
        return (result?.status === "unknown" || result?.status === "failed") && result.reasonCode !== "schedule_unavailable";
      }).length,
    };
  }, [localNow, scan, slotResults]);

  const selectedPages = useMemo(() => {
    const urls = new Set(scan?.urls ?? []);
    return bookingPages.filter(page => urls.has(page.bookingUrl));
  }, [bookingPages, scan?.urls]);
  const retryPlan = useMemo(() => {
    const completed = new Set(scan?.completedUrls ?? []);
    const resolved = (url: string) => completed.has(url) && (
      slotResults[url]?.status === "none_in_view" || !!(localNow && openingsForView(slotResults[url], "best", null, localNow))
    );
    const missing = selectedPages.filter(page => !resolved(page.bookingUrl));
    const eligible = planLinkChecks(missing, linkHealth, healthNow ?? Date.now()).queued;
    return { missing, eligible, verified: selectedPages.filter(page => resolved(page.bookingUrl)).map(page => page.bookingUrl) };
  }, [scan?.completedUrls, selectedPages, slotResults, linkHealth, healthNow, localNow]);
  const scanRange = useMemo(() => (scan?.completedUrls ?? [])
    .map((url) => slotResults[url]?.checkedRange)
    .find(Boolean), [scan, slotResults]);
  const singleScannedTutor = useMemo(() => {
    if (!scan || scan.urls.length !== 1) return null;
    const targetUrl = scan.urls[0];
    return bookingPages.find((booking) => booking.bookingUrl === targetUrl)?.tutor ?? "this volunteer";
  }, [bookingPages, scan]);
  const hasResultData = useMemo(() => Object.values(slotResults).some((result) => VALID_STATUSES.has(result.status)), [slotResults]);
  const hasSavedScanState = Boolean(scan || hasResultData);
  const showResultsPanel = Boolean(scan && counts.available > 0);

  useEffect(() => {
    if (!scan || scan.state === "running" || autoSelectedRef.current === scan.startedAt) return;
    const nextFilter: ResultFilter = scanCounts.available
      ? chooseRecommendedView(scanCounts)
      : "best";
    setFilter(nextFilter);
    autoSelectedRef.current = scan.startedAt;
  }, [scan, scanCounts]);

  useEffect(() => {
    setVisibleResultLimit(INITIAL_RESULT_LIMIT);
  }, [filter, scan?.startedAt, weekdayFilter]);

  useEffect(() => {
    if (selectedPeriodUnavailable) {
      setFilter("best");
      setWeekdayFilter(null);
    } else if (selectedWeekdayUnavailable) {
      setWeekdayFilter(null);
    }
  }, [selectedPeriodUnavailable, selectedWeekdayUnavailable, filter, weekdayFilter]);

  useEffect(() => {
    if (!scan || scan.state === "running" || !initiatedScanRef.current) return;
    initiatedScanRef.current = false;
    window.requestAnimationFrame(() => outcomeRef.current?.focus({ preventScroll:true }));
  }, [scan?.finishedAt, scan?.state]);

  useLayoutEffect(() => {
    if (resultsJump === completedResultsJumpRef.current) return;
    completedResultsJumpRef.current = resultsJump;
    // The recommended dates and cleared day filter have rendered. Focus the
    // heading right above the first card, then position it below the sticky nav.
    const heading = firstResultHeadingRef.current;
    if (!heading) return;
    heading.focus({ preventScroll: true });
    const headerHeight = siteHeaderRef.current?.getBoundingClientRect().height ?? 0;
    const top = window.scrollY + heading.getBoundingClientRect().top - headerHeight - 12;
    window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
  }, [resultsJump]);


  useEffect(() => () => recheckFocusRef.current?.stop(), []);

  useLayoutEffect(() => {
    if (refreshingCard !== null || selectedPeriodUnavailable || selectedWeekdayUnavailable) return;
    const attempt = recheckFocusRef.current;
    if (!attempt) return;
    recheckFocusRef.current = null;
    attempt.stop();
    const active = document.activeElement;
    if (attempt.cancelled || (active !== document.body && active !== document.documentElement)) return;

    // A focused node can be lost when its card moves to another result group,
    // even if the same volunteer is still visible elsewhere in the list.
    const stickyEnd = siteHeaderRef.current?.getBoundingClientRect().bottom ?? 0;
    const inView = (element: HTMLElement | null | undefined) => {
      if (!element?.isConnected) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.bottom > stickyEnd && rect.top < window.innerHeight;
    };
    const sameButton = recheckButtonsRef.current.get(attempt.bookingUrl);
    const nearestButton = [...recheckButtonsRef.current.values()]
      .filter((button) => !button.disabled && inView(button))
      .sort((a, b) => Math.abs(a.getBoundingClientRect().top - attempt.startTop) - Math.abs(b.getBoundingClientRect().top - attempt.startTop))[0];
    const nearestHeading = [document.getElementById("results-title"), document.getElementById("finder-title")].find(inView);
    const target = inView(sameButton) && !sameButton?.disabled
      ? sameButton
      : nearestButton ?? nearestHeading ?? outcomeRef.current;
    target?.focus({ preventScroll: true });
  }, [refreshingCard, selectedPeriodUnavailable, selectedWeekdayUnavailable, slotResults]);

  const revealBelowHeaderIfNeeded = useCallback((target: HTMLElement) => {
    const box = target.getBoundingClientRect();
    const headerBottom = siteHeaderRef.current?.getBoundingClientRect().bottom ?? 0;
    if (box.top >= headerBottom + 8 && box.bottom <= window.innerHeight - 12) return;
    const top = window.scrollY + box.top - headerBottom - 12;
    window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
  }, []);

  useLayoutEffect(() => {
    const bookingUrl = firstNewResultUrlRef.current;
    if (!bookingUrl) return;
    firstNewResultUrlRef.current = null;
    const heading = resultCardHeadingsRef.current.get(bookingUrl);
    if (!heading) return;
    heading.focus({ preventScroll: true });
    revealBelowHeaderIfNeeded(heading);
  }, [visibleResultLimit, revealBelowHeaderIfNeeded]);

  useLayoutEffect(() => {
    const summary = retryFocusRef.current;
    if (!summary) return;
    // Keep the stable disclosure near the learner as the retry UI changes. If
    // they move elsewhere while requests are pending, do not pull them back.
    if (document.activeElement === summary) revealBelowHeaderIfNeeded(summary);
    if (scan?.state !== "running") retryFocusRef.current = null;
  }, [scan?.state, scan?.finishedAt, revealBelowHeaderIfNeeded]);

  const hasActiveCheck = counts.checking > 0 || refreshingCard !== null;
  const thisWeekLabel = displayWeekRange(thisWeekWindow?.start, thisWeekWindow?.end);
  const nextWeekLabel = displayWeekRange(nextWeekWindow?.start, nextWeekWindow?.end);
  const filterCount = (value: ResultFilter) => value === "best" ? counts.available : counts[value];

  async function checkTutor(bookingUrl: string, signal?: AbortSignal, runId?: number, preservePrevious = false) {
    setResultsExpired(false);
    if (!preservePrevious) setSlotResults((current) => ({
      ...current,
      [bookingUrl]: { status: "checking", availableDates: [], message: "Checking Google Calendar for open times…" },
    }));
    try {
      const result = await fetchSlotResult(bookingUrl, signal);
      if (runId === undefined || runId === runIdRef.current) {
        const checkedAt = result.checkedAt ?? new Date().toISOString();
        if (result.status === "available" && result.reasonCode === "confirmed_dates") {
          updateLinkHealth((current) => markLinkHealthy(current, bookingUrl, checkedAt, "confirmed_dates"));
        } else if (result.status === "none_in_view" && result.reasonCode === "confirmed_empty_range") {
          updateLinkHealth((current) => markLinkHealthy(current, bookingUrl, checkedAt, "confirmed_empty_range"));
        } else if (result.reasonCode === "schedule_unavailable") {
          updateLinkHealth((current) => markLinkPaused(
            current,
            bookingUrl,
            checkedAt,
            "schedule_unavailable",
            scheduleUnavailableCooldown(current[bookingUrl]?.consecutiveFailureCount ?? 0),
          ));
        } else if (result.reasonCode === "request_failed") {
          updateLinkHealth((current) => markLinkPaused(
            current,
            bookingUrl,
            checkedAt,
            "temporary_provider_failure",
            TEMPORARY_FAILURE_COOLDOWN_MS,
          ));
        }
        if (runId !== undefined && !preservePrevious && result.status === "available") {
          appearanceTrackerRef.current.discover(bookingUrl);
        }
        setSlotResults((current) => ({ ...current, [bookingUrl]: result }));
      }
      return { result, rateLimited: false };
    } catch (error) {
      if ((error as Error).name !== "AbortError" && (runId === undefined || runId === runIdRef.current)) {
        const checkedAt = new Date().toISOString();
        const healthReason = temporaryHealthReason(error);
        updateLinkHealth((current) => markLinkPaused(
          current,
          bookingUrl,
          checkedAt,
          healthReason,
          error instanceof SlotRequestError ? Math.max(TEMPORARY_FAILURE_COOLDOWN_MS, Math.min((error.retryAfter ?? 0) * 1000, 86_400_000)) : TEMPORARY_FAILURE_COOLDOWN_MS,
        ));
        const failedResult: SlotResult = {
          status: "failed",
          availableDates: [],
          checkedAt,
          message: error instanceof SlotRequestError && error.status === 429
            ? "Too many checks reached the service at once. Try this volunteer again in a moment."
            : "We couldn’t confirm this calendar. Try again later or use the official list.",
          reasonCode: "request_failed",
        };
        setSlotResults((current) => ({
          ...current,
          [bookingUrl]: failedResult,
        }));
        return { result: failedResult, rateLimited: error instanceof SlotRequestError && error.status === 429 };
      }
      throw error;
    }
  }

  async function refreshResultCard(booking: BookingPage, button: HTMLButtonElement) {
    if (hasActiveCheck) return;
    const requestRun = runIdRef.current;
    const name = booking.tutor ?? "this volunteer";
    recheckFocusRef.current?.stop();
    recheckFocusRef.current = document.activeElement === button ? watchResultCardFocus(booking.bookingUrl, button) : null;
    setRefreshingCard(booking.bookingUrl);
    setCardAnnouncement(`Checking the latest times for ${name}.`);
    try {
      const reply = await checkTutor(booking.bookingUrl, undefined, requestRun, true);
      if (requestRun !== runIdRef.current) return;
      setCardAnnouncement(openingsForView(reply.result, "best", null, new Date())
        ? `Updated: ${name} still has available dates. Confirm the exact time on Google.`
        : reply.result.status === "none_in_view"
          ? `No openings for ${name} in the checked dates.`
          : reply.result.status === "available"
            ? `No upcoming time was confirmed for ${name}. Check the latest times on Google.`
            : `We couldn’t confirm the latest times for ${name}.`);
    } finally {
      if (requestRun === runIdRef.current) setRefreshingCard(null);
    }
  }

  async function startScan(pages = searchedPages, resumeFrom?: ScanReport, focusOutcome = true) {
    const { paused, queued: queue } = planLinkChecks(pages, linkHealthRef.current);
    if (!pages.length) return;
    setRefreshingCard(null);
    setCardAnnouncement("");
    initiatedScanRef.current = focusOutcome;
    if (!resumeFrom) appearanceTrackerRef.current.beginScan();
    setShowScanControls(false);
    setResultsExpired(false);
    if (!resumeFrom) setFilter("best");
    const baseCompletedUrls = resumeFrom?.completedUrls ?? [];
    const startedAt = resumeFrom?.startedAt ?? new Date().toISOString();
    const scopeUrls = resumeFrom?.urls ?? pages.map((page) => page.bookingUrl);
    const scope = resumeFrom?.scope ?? (
      scanMode === "name" && query.trim()
        ? `${queue.length} volunteer${queue.length === 1 ? "" : "s"} matching “${query.trim()}”`
        : queue.length === bookingPages.length
          ? `all ${queue.length} volunteer calendars`
          : `${queue.length} selected volunteer calendars`
    );

    if (!queue.length) {
      setScan({
        state: "complete",
        speed: resumeFrom?.speed ?? "fast",
        completed: baseCompletedUrls.length,
        completedUrls: baseCompletedUrls,
        total: baseCompletedUrls.length,
        urls: scopeUrls,
        startedAt,
        finishedAt: new Date().toISOString(),
        scope,
        waitingCount: paused.length,
      });
      return;
    }

    const controller = new AbortController();
    controllerRef.current = controller;
    const runId = ++runIdRef.current;
    setScan({
      state: "running",
      speed: resumeFrom?.speed ?? "fast",
      completed: baseCompletedUrls.length,
      completedUrls: baseCompletedUrls,
      total: baseCompletedUrls.length + queue.length,
      urls: scopeUrls,
      startedAt,
      scope,
      waitingCount: paused.length,
    });

    try {
      const summary = await runProgressiveScan({
        items: queue,
        concurrency: DIRECT_HTTP_SCAN_CONCURRENCY,
        minimumConcurrency: 3,
        progressBatchSize: Math.max(1, Math.ceil(queue.length / 20)),
        signal: controller.signal,
        run: (page, signal) => checkTutor(page.bookingUrl, signal, runId),
        isRateLimited: (outcome) => Boolean(outcome?.rateLimited),
        isTemporaryFailure: (outcome) => Boolean(
          outcome
          && (outcome.result.status === "unknown" || outcome.result.status === "failed")
          && outcome.result.reasonCode === "request_failed"
        ),
        onProgress: (progress) => {
          if (runId !== runIdRef.current) return;
          setScan((current) => current ? {
            ...current,
            completed: baseCompletedUrls.length + progress.completed,
            total: baseCompletedUrls.length + progress.total,
            completedUrls: [...new Set([
              ...baseCompletedUrls,
              ...progress.completedItems.map((page) => page.bookingUrl),
            ])],
          } : current);
        },
        onReducedSpeed: () => {
          setScan((current) => current ? { ...current, speed: "reduced" } : current);
        },
      });
      if (runId === runIdRef.current) {
        const state = summary.stopped ? "stopped" : "complete";
        setScan((current) => current ? {
          ...current,
          state,
          completed: baseCompletedUrls.length + summary.completed,
          finishedAt: new Date().toISOString(),
        } : current);
      }
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }

  function stopScan() {
    controllerRef.current?.abort();
    runIdRef.current += 1;
    setSlotResults((current) => Object.fromEntries(
      Object.entries(current).map(([url, result]) => [
        url,
        result.status === "checking" ? { status: "not_checked", availableDates: [], message: "Not checked" } : result,
      ]),
    ));
    setScan((current) => current ? { ...current, state: "stopped", finishedAt: new Date().toISOString() } : current);
  }

  function scanRemaining() {
    if (!scan) return;
    const completedUrls = new Set(scan.completedUrls ?? []);
    const remainingUrls = new Set(scan.urls.filter((url) => !completedUrls.has(url)));
    const remainingPages = bookingPages.filter((page) => remainingUrls.has(page.bookingUrl));
    void startScan(remainingPages, scan);
  }

  function requestScan() {
    if (hasActiveCheck || loading || !searchedPages.length) return;
    trackScanStarted(scanMode);
    void startScan();
  }

  function repeatSearch() {
    if (!scan || !selectedPages.length) return;
    trackScanStarted(selectedPages.length === bookingPages.length ? "all" : "name");
    void startScan(selectedPages, {...scan, startedAt: new Date().toISOString(), completedUrls: []});
  }
  function retryRemaining(fromAvailabilityDisclosure = false) {
    if (!scan || !retryPlan.eligible.length) return;
    if (fromAvailabilityDisclosure && availabilitySummaryRef.current) {
      // The Check again button disappears during the retry. Move focus before
      // that happens, to the summary control that remains in the document.
      retryFocusRef.current = availabilitySummaryRef.current;
      retryFocusRef.current.focus({ preventScroll: true });
    }
    trackScanStarted(selectedPages.length === bookingPages.length ? "all" : "name");
    void startScan(retryPlan.missing, {...scan, startedAt: new Date().toISOString(), completedUrls: retryPlan.verified}, !fromAvailabilityDisclosure);
  }

  function clearResults() {
    controllerRef.current?.abort();
    controllerRef.current = null;
    runIdRef.current += 1;
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* storage is optional */ }
    setSlotResults({});
    setRefreshingCard(null);
    setCardAnnouncement("");
    setScan(null);
    setFilter("best");
    setShowScanControls(false);
    setResultsExpired(false);
  }

  function selectScanMode(nextMode: ScanMode) {
    setScanMode(nextMode);
    if (nextMode === "all") setQuery("");
  }

  function selectResultFilter(nextFilter: ResultFilter) {
    setFilter(nextFilter);
    setWeekdayFilter(null);
  }

  function showMoreResults() {
    const firstNew = visiblePages[visibleResultLimit];
    if (!firstNew) return;
    firstNewResultUrlRef.current = firstNew.bookingUrl;
    setVisibleResultLimit((current) => current + INITIAL_RESULT_LIMIT);
  }

  function showRecommendedResults() {
    setFilter(recommendedResultFilter);
    setWeekdayFilter(null);
    setResultsJump((current) => current + 1);
  }

  function openScanControls() {
    if (scan?.state === "running") stopScan();
    setShowScanControls(true);
    window.requestAnimationFrame(() => document.getElementById("finder-title")?.focus());
  }

  function openAllScanControls() {
    setScanMode("all");
    setQuery("");
    openScanControls();
  }

  function openAnotherSearch() {
    if (singleScannedTutor) {
      setScanMode("name");
      setQuery("");
      openScanControls();
    } else {
      openAllScanControls();
    }
  }

  const recommendedResultFilter: ResultFilter = scanCounts.thisWeek
    ? "this_week"
    : scanCounts.nextWeek
      ? "next_week"
      : "later";

  // Native selects show one line; the visible mirror wraps only in constrained layouts.
  const activePeriod = FILTERS.find((item) => item.value === filter);
  const activeWeekday = weekdayOptions.find((option) => option.day === weekdayFilter);

  function renderCard(booking: BookingPage) {
    const result = displayResults[booking.bookingUrl];
    if (result?.status !== "available") return null;
    const availableDates = datesInUserTime(result);
    const earliest = earliestAvailableTime(result);
    const timeCount = countAvailableTimes(result);
    const resultMessage = !result.availableTimes?.length ? `Available on ${availableDates.map(displayDate).slice(0,2).join(", ")}${availableDates.length > 2 ? " and more dates" : ""}. Check exact times on Google.` : `${timeCount} open time${timeCount === 1 ? "" : "s"} across ${availableDates.length} date${availableDates.length === 1 ? "" : "s"}`;
    const shouldAnimate = appearanceTrackerRef.current.shouldAnimate(booking.bookingUrl);

    return (
      <article
        className={`result-card available${shouldAnimate ? " new-result" : ""}`}
        key={booking.bookingUrl}
        ref={(node) => {
          if (node && shouldAnimate) appearanceTrackerRef.current.markAnimated(booking.bookingUrl);
        }}
      >
        <div className="result-copy">
          <div className="result-title">
            <h4
              tabIndex={-1}
              ref={(node) => {
                if (node) resultCardHeadingsRef.current.set(booking.bookingUrl, node);
                else resultCardHeadingsRef.current.delete(booking.bookingUrl);
              }}
            >{booking.tutor ?? "English Chat volunteer"}</h4>
            <span className="status-pill available">Open</span>
          </div>
          {earliest ? <p className="opening-time">{displayOpening(earliest)}</p> : null}
          <p className="result-message">{resultMessage}</p>
          {result.status === "available" && availableDates.length > 1 ? (
            <div className="date-list" aria-label={`Open dates for ${booking.tutor ?? "this volunteer"}`}>
              {availableDates.slice(0, 4).map((date) => {
                const recommended = isRecommendedDay(date);
                return (
                  <span className={recommended ? "recommended" : undefined} key={date}>
                    <span>{displayDate(date)}</span>
                    {recommended ? <> <span className="recommended-date-mark" aria-hidden="true">★</span><span className="sr-only">, recommended day</span></> : null}
                  </span>
                );
              })}
              {availableDates.length > 4 ? <span className="more-dates">+{availableDates.length - 4} more</span> : null}
            </div>
          ) : null}
          {result.checkedAt ? (
            <small className={`result-meta ${isCurrent(result.checkedAt) ? "" : "stale"}`}>
              Available when checked
              <span aria-hidden="true">·</span>
              {displayTime(result.checkedAt)}
              {!isCurrent(result.checkedAt) ? <><span aria-hidden="true">·</span><strong>Check again before booking</strong></> : null}
            </small>
          ) : null}
        </div>
        <div className="result-actions">
          <a
            aria-label={booking.tutor ? `Choose a time on Google for ${booking.tutor} (opens in a new tab)` : undefined}
            className="booking-link primary"
            href={booking.bookingUrl}
            rel="noreferrer"
            target="_blank"
          >
            Choose a time on Google
            <span aria-hidden="true">↗</span>
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
          <button
            aria-label={booking.tutor ? `Check latest times for ${booking.tutor}` : undefined}
            aria-disabled={refreshingCard === booking.bookingUrl || undefined}
            className="secondary-button"
            disabled={scan?.state === "running" || (hasActiveCheck && refreshingCard !== booking.bookingUrl)}
            onClick={(event) => void refreshResultCard(booking, event.currentTarget)}
            ref={(node) => {
              if (node) recheckButtonsRef.current.set(booking.bookingUrl, node);
              else recheckButtonsRef.current.delete(booking.bookingUrl);
            }}
            type="button"
          >
            {refreshingCard === booking.bookingUrl ? "Checking…" : "Check latest times"}
          </button>
          <CopyIconButton
            bookingUrl={booking.bookingUrl}
            calendarName={booking.tutor ?? "English Chat volunteer"}
          />
        </div>
      </article>
    );
  }

  const isSearchSetup = !scan || showScanControls;
  const navOffersNewSearch = Boolean(scan && scan.state !== "running" && !showScanControls);
  const hasFoundOpenings = scan?.state === "complete" && !showScanControls && Boolean(availability) && scanCounts.available > 0;
  const scanButton = (
                <button
                  className="scan-primary"
                  disabled={hasActiveCheck || loading || searchedPages.length === 0}
                  onClick={requestScan}
                  type="button"
                >
                  {loading ? <span className="loading-spinner" aria-hidden="true" /> : null}
                  <span>{loading
                    ? "Loading volunteers…"
                    : scanMode === "all"
                      ? "Find available sessions"
                      : query.trim()
                        ? searchedPages.length
                          ? `Check ${searchedPages.length === 1 ? searchedPages[0].tutor ?? "this volunteer" : `${searchedPages.length} matching volunteers`}`
                          : "No volunteer found"
                        : "Choose a volunteer"}</span>
                </button>
  );
  return (
    <>
      <a className="skip-link" href="#session-finder">Skip to appointment finder</a>
      <header className="site-header" ref={siteHeaderRef}>
        <div className="nav-shell">
          <a className="site-brand" href="#top" aria-label="English Chat Finder home">
            <Image className="brand-mark" src="/app-icon.svg" alt="" aria-hidden="true" width={40} height={40} priority />
            <span>
              <strong><span className="brand-full">English Chat Finder</span><span className="brand-short">ECF</span></strong>
              <small>Find available volunteer sessions</small>
            </span>
          </a>
          <nav className="site-nav" aria-label="Main navigation">
            <a href="#how-it-works">How it works</a>
            <a href={PREPARE_PAGE} rel="noreferrer" target="_blank">Prepare <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" style={{ marginInlineStart: 3, flexShrink: 0 }}><path d="M4 12l8-8M5 4h7v7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg><span className="sr-only"> (opens in a new tab)</span></a>
            <a className="nav-primary" href="#session-finder" onClick={(event) => {
              if (!navOffersNewSearch || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              openAllScanControls();
            }}>{navOffersNewSearch ? "New search" : "Check availability"}</a>
          </nav>
        </div>
      </header>

      <main className={isSearchSetup ? "app-shell home-shell" : "app-shell search-active-shell"} id="top">
        <section className={isSearchSetup ? "hero home-hero" : "hero has-search"} aria-labelledby="page-title">
          <div className="hero-copy">
            <h1 id="page-title">Find your next <span className="chat-title-accent">English Chat.</span></h1>
            <p className="lede">Find a volunteer with an open time. You’ll choose your appointment on Google.</p>
            <div className="student-steps" aria-label="How it works"><span><b>1</b> Find an opening</span><i aria-hidden="true">→</i><span><b>2</b> Book on Google</span></div>
          </div>

          <aside className={hasFoundOpenings ? "quick-finder student-openings" : "quick-finder"} id="session-finder" aria-labelledby="finder-title">
            <div className="quick-finder-heading">
              <div>
                <p className="eyebrow">{hasFoundOpenings ? "Your results" : scan && !showScanControls ? "Search summary" : "Volunteer calendars"}</p>
                <h2 className={hasFoundOpenings ? "sr-only" : undefined} id="finder-title" tabIndex={-1}>{scan && !showScanControls ? "Your search" : "Check availability"}</h2>
              </div>
              {hasFoundOpenings ? <button className="new-results-search" onClick={openAnotherSearch} type="button">{singleScannedTutor ? "Search another volunteer" : "New search"}</button> : hasSavedScanState && scan?.state !== "running" && (!scan || showScanControls) ? (
                <button className="quiet-button" onClick={clearResults} type="button">Clear results</button>
              ) : null}
            </div>

            {message ? (
              <div className="finder-alert" role="alert">
                <div><strong>Volunteer list unavailable</strong><span>{message}</span></div>
                <button onClick={() => void refresh()} type="button">Try again</button>
              </div>
            ) : null}

            {resultsExpired ? (
              <div className="finder-notice" role="status">
                <div><strong>Availability may have changed</strong><span>These results are still here for reference. Check again before booking.</span></div>
                <button className="secondary-button" disabled={!bookingPages.length} onClick={scan ? repeatSearch : requestScan} type="button">Check again</button>
              </div>
            ) : null}

            {scan?.state === "running" ? (
              <div className="finder-progress conversation-progress" aria-label="Checking calendars">
                <div className="conversation-progress-title">
                  <svg aria-hidden="true" focusable="false" viewBox="0 0 69 50" className="conversation-mark">
                    <g className="conversation-answer">
                      <path d="M35 15h21a7 7 0 0 1 7 7v10a7 7 0 0 1-7 7h-2v6l-9-6H35a7 7 0 0 1-7-7V22a7 7 0 0 1 7-7Z" fill="#d3e6df" stroke="#4b7d77" strokeWidth="1.6" strokeLinejoin="round"/>
                      <path d="M40 25h13m-13 5h8" stroke="#4b7d77" strokeWidth="1.8" strokeLinecap="round"/>
                    </g>
                    <g className="conversation-question">
                      <path d="M12 4h23a7 7 0 0 1 7 7v11a7 7 0 0 1-7 7H21l-9 7v-7a7 7 0 0 1-7-7V11a7 7 0 0 1 7-7Z" fill="#fafdfa" stroke="#0b595c" strokeWidth="2.1" strokeLinejoin="round"/>
                      <circle cx="16" cy="16.5" r="1.8" fill="#0b595c"/><circle cx="23.5" cy="16.5" r="1.8" fill="#0b595c"/><circle cx="31" cy="16.5" r="1.8" fill="#0b595c"/>
                    </g>
                  </svg>
                  <h3 role="status">Finding open times</h3>
                </div>
                <div className="conversation-meter">
                  <div className="conversation-numbers"><span><b>{scan.completed}</b> of {scan.total} calendars checked</span><strong>{Math.round(scan.completed/scan.total*100)}%</strong></div>
                  <div aria-label="Calendars checked" aria-valuemax={scan.total} aria-valuemin={0} aria-valuenow={scan.completed} className="progress-track" role="progressbar"><span style={{width: `${scan.completed / scan.total * 100}%`}}><i aria-hidden="true" className="conversation-fill-light" /></span></div>
                </div>
                <p className="conversation-progress-note">{scanCounts.available ? <><b>{scanCounts.available} {scanCounts.available === 1 ? "volunteer has" : "volunteers have"} open times.</b> See results below as we check.</> : "Openings appear below as we find them."}</p>
                <div className="finder-progress-footer conversation-progress-footer">
                  <span>{scan.speed === "reduced" ? "Checking more slowly for reliability." : "Stopping keeps your results."}</span>
                  <button className="stop-button" onClick={stopScan} type="button">Stop scan</button>
                </div>
              </div>
            ) : scan && !showScanControls && availability ? (
              <div
                className={`finder-outcome ${scan.state}${scan.state === "complete" && !hasFoundOpenings && retryPlan.missing.length > 0 ? " unreliable" : ""}`}
                ref={outcomeRef}
                tabIndex={-1}
              >
                {scan.state === "stopped" ? (
                  <>
                    <div className="outcome-announcement" role="status">
                      <span className="state-label">Scan paused</span>
                      <h3>{scan.completed} of {scan.total} calendars checked</h3>
                      <p>
                        {scanCounts.available > 0
                          ? "Open sessions found so far are ready below. Continue to check the remaining calendars."
                          : "No open sessions have been found in the completed checks. Continue when you are ready."}
                      </p>
                      <small>Completed results are saved in this browser.</small>
                    </div>
                    <div className="outcome-actions">
                      {scan.completed < scan.total ? <button onClick={scanRemaining} type="button">Continue scan</button> : null}
                      <button className="quiet-button" onClick={openScanControls} type="button">New search</button>
                    </div>
                  </>
                ) : (
                  <CompletedScanOutcome
                    available={scanCounts.available}
                    checkedRange={displayCheckedRange(scanRange?.start, scanRange?.end)}
                    confirmedEmpty={scanCounts.none}
                    isStale={resultsExpired || scan.completedUrls.some(url => !isCurrent(slotResults[url]?.checkedAt))}
                    checkedTime={scan.finishedAt ? displayTime(scan.finishedAt) : undefined}
                    later={scanCounts.later}
                    nextWeek={scanCounts.nextWeek}
                    onCheckAgain={repeatSearch}
                    unverifiedCount={retryPlan.missing.length}
                    retryableCount={retryPlan.eligible.length}
                    onRetryPartial={() => retryRemaining()}
                    onFindAny={openAllScanControls}
                    onNewSearch={openAnotherSearch}
                    onViewSessions={showRecommendedResults}
                    singleTutor={singleScannedTutor}
                    temporarilyUnavailable={scanCounts.unavailable}
                    temporaryErrors={scanCounts.unverified}
                    thisWeek={scanCounts.thisWeek}
                  />
                )}
              </div>
            ) : (
              <div className="finder-setup">
                {scanMode === "all" ? (
                  <div className="finder-mode-copy">
                    <strong>Search all volunteers</strong>
                    <span>One search checks the listed volunteers and shows confirmed openings first.</span>
                  </div>
                ) : null}

                {scanMode === "all" ? scanButton : null}

                <button
                  aria-controls="volunteer-name-search"
                  aria-expanded={scanMode === "name"}
                  className="name-search-toggle"
                  onClick={() => selectScanMode(scanMode === "name" ? "all" : "name")}
                  type="button"
                >
                  {scanMode === "name" ? "Search all volunteers instead" : "Looking for a specific volunteer?"}
                </button>

                <div
                  aria-hidden={scanMode !== "name"}
                  className={`name-search-disclosure${scanMode === "name" ? " open" : ""}`}
                  id="volunteer-name-search"
                >
                  <div>
                    <form className="finder-search" onSubmit={(event) => { event.preventDefault(); if (scanMode === "name") requestScan(); }}>
                      <label className="search-field">
                        <span>Volunteer name</span>
                        <input
                          aria-describedby="name-search-help"
                          autoComplete="off"
                          disabled={scanMode !== "name"}
                          enterKeyHint="search"
                          list="volunteer-names"
                          onChange={(event) => setQuery(event.target.value)}
                          placeholder="Start typing a name"
                          type="search"
                          value={query}
                        />
                      </label>
                      <datalist id="volunteer-names">
                        {bookingPages.map((booking) => booking.tutor ? <option key={booking.bookingUrl} value={booking.tutor} /> : null)}
                      </datalist>
                      <p id="name-search-help" aria-live="polite">
                        {!query.trim()
                          ? "Choose a name from the suggestions or continue typing."
                          : searchedPages.length
                            ? `${searchedPages.length} matching volunteer${searchedPages.length === 1 ? "" : "s"} ready to check.`
                            : "We couldn’t find that name. Check the spelling or find any opening instead."}
                      </p>
                    </form>
                  </div>
                </div>

                {scanMode === "name" ? scanButton : null}
              </div>
            )}

            {!hasFoundOpenings ? (
<div className="finder-source" aria-label="Volunteer list status">
              <span className={`live-dot ${message ? "error" : ""}`} aria-hidden="true" />
              <span>
                <strong>{loading ? "Loading volunteer list" : availability ? `${bookingPages.length} volunteers listed` : "Volunteer list unavailable"}</strong>
                {availability ? <small>Updated {displayTime(availability.checkedAt)}</small> : null}
              </span>
              <button className="source-refresh" disabled={loading} onClick={() => void refresh()} type="button">{loading ? "Updating…" : "Update volunteer list"}</button>
            </div>
) : null}
            <details className="finder-trust">
              <summary ref={availabilitySummaryRef}>How availability is checked</summary>
              {hasFoundOpenings && retryPlan.missing.length > 0 ? (
                <div className="coverage-footnote">
                  <span>Some calendars couldn’t be checked.</span>
                  {retryPlan.eligible.length > 0 ? <button type="button" onClick={() => retryRemaining(true)}>Check again</button> : <span>Try again later.</span>}
                </div>
              ) : null}
              {hasFoundOpenings ? (
<div className="finder-source" aria-label="Volunteer list status">
              <span className={`live-dot ${message ? "error" : ""}`} aria-hidden="true" />
              <span>
                <strong>{loading ? "Loading volunteer list" : availability ? `${bookingPages.length} volunteers listed` : "Volunteer list unavailable"}</strong>
                {availability ? <small>Updated {displayTime(availability.checkedAt)}</small> : null}
              </span>
              <button className="source-refresh" disabled={loading} onClick={() => void refresh()} type="button">{loading ? "Updating…" : "Update volunteer list"}</button>
            </div>
) : null}
              <p>We check every volunteer calendar ready now. Calendars that are temporarily unavailable return to a future search after their waiting period.</p>
              {pausedLinkCount > 0 ? (
                <p className="link-health-note">
                  {pausedLinkCount} calendar{pausedLinkCount === 1 ? " is" : "s are"} currently waiting.
                </p>
              ) : null}
              <a href={OFFICIAL_SCHEDULE} rel="noreferrer" target="_blank">Open the official volunteer list <span aria-hidden="true">↗</span><span className="sr-only"> (opens in a new tab)</span></a>
            </details>
          </aside>
        </section>

        <span className="sr-only" aria-live="polite" aria-atomic="true">{cardAnnouncement}</span>
        {showResultsPanel ? (
        <section className="panel results-panel" id="availability-results" aria-labelledby="results-title">
          <div className="results-overview">
            <div>
              <p className="eyebrow">{scan?.state === "running" ? "Live results" : showScanControls ? "Previous results" : "Your results"}</p>
              <h2 id="results-title" tabIndex={-1}>
                {scan?.state === "running"
                  ? "Confirmed openings appear here"
                  : scan?.state === "complete"
                    ? "Choose an opening"
                    : scan?.state === "stopped"
                      ? "Results from completed checks"
                      : "Recent availability results"}
              </h2>
              <div className="results-intro-meta">
                <p>
                  {scan?.state === "running"
                    ? "You can review confirmed openings while the remaining calendars continue."
                    : <>{counts.available > 0 ? <span className="results-inline-count">{visiblePages.length} volunteer{visiblePages.length === 1 ? "" : "s"} <span aria-hidden="true">·</span> </span> : null}Times shown in your time zone: {Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll("_", " ")}.</>}
                </p>
                {counts.available > 0 ? (
                  <button
                    aria-controls="results-help-content"
                    aria-expanded={showResultsHelp}
                    className="results-help-toggle"
                    onClick={() => setShowResultsHelp((open) => !open)}
                    type="button"
                  >
                    Results help
                  </button>
                ) : null}
              </div>
              {counts.available > 0 ? (
                <div className="results-help-content" id="results-help-content" hidden={!showResultsHelp}>
                  <p><strong>Open:</strong> This calendar had an opening when we checked.</p>
                  <p><strong>Starred dates:</strong> A star marks a recommended Tuesday or Friday. It isn’t a booking requirement.</p>
                  <p><strong>Choose a time on Google:</strong> Book directly on the volunteer’s calendar.</p>
                </div>
              ) : null}
            </div>
          </div>

          {counts.available > 0 ? (
            <>
              <div className="desktop-filter-bar">
              <div className="desktop-filters" role="group" aria-label="Showing">
                {FILTERS.filter((item) => filterCount(item.value) > 0).map((item) => {
                  const range = item.value === "this_week" ? thisWeekLabel : item.value === "next_week" ? nextWeekLabel : "";
                  const count = filterCount(item.value);
                  return (
                    <button
                      aria-label={`${item.label}${range ? `, ${range}` : ""}: ${count}`}
                      aria-pressed={filter === item.value}
                      className="filter-chip"
                      key={item.value}
                      onClick={() => selectResultFilter(item.value)}
                      type="button"
                    >
                      <span><span>{item.label}</span>{range ? <small>{range}</small> : null}</span>
                      <b>{count}</b>
                    </button>
                  );
                })}
              </div>

              {weekdayOptions.length > 0 ? (
                <label className="desktop-day-filter">
                  <span>Day</span>
                  <select
                    onChange={(event) => setWeekdayFilter(event.target.value === "" ? null : Number(event.target.value))}
                    value={weekdayFilter ?? ""}
                  >
                    <option value="">Any day</option>
                    {weekdayOptions.map((option) => (
                      <option key={option.day} value={option.day}>{option.label} ({option.count})</option>
                    ))}
                  </select>
                </label>
              ) : null}
              </div>

              <div className="mobile-filter-shell">
                <div className={"mobile-result-filters" + (weekdayOptions.length > 0 ? " paired" : "")} role="group" aria-label="Filter volunteer results">
                  <label className="mobile-filter">
                    <span>Showing</span>
                    <span className="mobile-select-field">
                      <select onChange={(event) => selectResultFilter(event.target.value as ResultFilter)} value={filter}>
                        {FILTERS.filter((item) => filterCount(item.value) > 0).map((item) => (
                          <option key={item.value} value={item.value}>{item.label} ({filterCount(item.value)})</option>
                        ))}
                      </select>
                      <span className="mobile-filter-current" aria-hidden="true"><span>{activePeriod?.label} ({filterCount(filter)})</span></span>
                    </span>
                  </label>
                  {weekdayOptions.length > 0 ? (
                    <label className="mobile-filter">
                      <span>Day</span>
                      <span className="mobile-select-field">
                        <select
                          onChange={(event) => setWeekdayFilter(event.target.value === "" ? null : Number(event.target.value))}
                          value={weekdayFilter ?? ""}
                        >
                          <option value="">Any day</option>
                          {weekdayOptions.map((option) => (
                            <option key={option.day} value={option.day}>{option.label} ({option.count})</option>
                          ))}
                        </select>
                        <span className="mobile-filter-current" aria-hidden="true"><span>{activeWeekday ? `${activeWeekday.label} (${activeWeekday.count})` : "Any day"}</span></span>
                      </span>
                    </label>
                  ) : null}
                </div>
              </div>

            </>
          ) : null}

          <div className="result-sections">
            {sections.map((section, index) => (
              <section className="result-group" key={section.key} aria-labelledby={`group-${section.key}`}>
                <div className="group-heading">
                  <h3 id={`group-${section.key}`} ref={index === 0 ? firstResultHeadingRef : undefined} tabIndex={-1}>{SECTION_LABELS[section.key]}</h3>
                  <span>
                    {section.key === "this_week" ? thisWeekLabel : section.key === "next_week" ? nextWeekLabel : `${section.pages.length} result${section.pages.length === 1 ? "" : "s"}`}
                  </span>
                </div>
                <div className="result-card-list">{section.pages.map(renderCard)}</div>
              </section>
            ))}
          </div>
          {visiblePages.length > visibleResultLimit ? (
            <button
              className="show-more-results"
              onClick={showMoreResults}
              type="button"
            >
              Show more
              <span aria-hidden="true">↓</span>
            </button>
          ) : null}
        </section>
        ) : null}

        <section className="weekly-route" id="how-it-works" aria-labelledby="weekly-route-title">
          <div className="route-heading">
            <p className="eyebrow">Your weekly flow</p>
            <h2 id="weekly-route-title">From search to session</h2>
          </div>
          <ol>
            <li><span>01</span><div><strong>Find</strong><p>Scan everyone for the best chance, or search for one volunteer.</p></div></li>
            <li><span>02</span><div><strong>Choose</strong><p>Start with this week, then check next week or later.</p></div></li>
            <li><span>03</span><div><strong>Book on Google</strong><p>Choose the exact time and complete the official booking.</p></div></li>
          </ol>
        </section>

        <footer className="site-footer" id="about">
          <div className="footer-brand"><strong>English Chat Finder</strong><small>{isSearchSetup ? <><span>Helping BYU-Pathway students find an English </span><span className="footer-chat-session">Chat session.</span></> : <span className="post-search-footer-copy">Helping students find available <span className="post-search-footer-tail">English Chat <span className="post-search-footer-ending">volunteer sessions.</span></span></span>}</small><span>Designed and built by <a href="https://pkm.hayalows.com" rel="noreferrer" target="_blank">Papa Kojo Mensah <span aria-hidden="true">↗</span><span className="sr-only">’s portfolio (opens in a new tab)</span></a></span></div>
          <nav aria-label="Helpful links"><a href={OFFICIAL_SCHEDULE} rel="noreferrer" target="_blank">Official schedule <span aria-hidden="true">↗</span><span className="sr-only"> (opens in a new tab)</span></a><a href={PREPARE_PAGE} rel="noreferrer" target="_blank">Prepare for your session <span aria-hidden="true">↗</span><span className="sr-only"> (opens in a new tab)</span></a></nav>
          <p className="footer-guidance">Availability is checked from Google Calendar. Confirm and book the exact time on Google.</p>
        </footer>
      </main>
    </>
  );
}
