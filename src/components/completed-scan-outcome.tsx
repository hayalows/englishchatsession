type CompletedScanOutcomeProps = {
  available: number;
  unverifiedCount?: number;
  retryableCount?: number;
  onRetryPartial?: () => void;
  checkedRange: string;
  checkedTime?: string;
  confirmedEmpty: number;
  isStale: boolean;
  later: number;
  nextWeek: number;
  onCheckAgain: () => void;
  onFindAny: () => void;
  onNewSearch: () => void;
  onViewSessions: () => void;
  singleTutor: string | null;
  temporarilyUnavailable: number;
  temporaryErrors: number;
  thisWeek: number;
};

export function CompletedScanOutcome({
  available,
  unverifiedCount,
  retryableCount = 0,
  onRetryPartial,
  checkedRange,
  checkedTime,
  confirmedEmpty,
  isStale,
  later,
  nextWeek,
  onCheckAgain,
  onFindAny,
  onNewSearch,
  onViewSessions,
  singleTutor,
  temporarilyUnavailable,
  temporaryErrors,
  thisWeek,
}: CompletedScanOutcomeProps) {
  const hasReliableResult = available > 0 || confirmedEmpty > 0;
  const checkedLabel = isStale ? "Checked earlier · Availability may have changed" : checkedTime ? `Search finished ${checkedTime}` : "Checked just now";

  const unverified = unverifiedCount ?? temporarilyUnavailable + temporaryErrors;
  const verified = available + confirmedEmpty;
  const plural = (n: number) => n === 1 ? "calendar" : "calendars";
  const retryLabel = retryableCount === 1 ? "Retry 1 calendar" : `Retry ${retryableCount} calendars`;
  const coverage = <p className="coverage-line"><b>{verified} of {verified + unverified} {plural(verified + unverified)} verified.</b>{" "}
    {unverified > 0 ? `${unverified} ${unverified === 1 ? "is" : "are"} still unverified.` : "All selected calendars were checked."}</p>;
  if (available > 0) {
    return (
      <>
        <div className="outcome-announcement" role="status">
          <span className="state-label">{unverified ? "Partial results" : "Search complete"}</span>
          <h3>
            {singleTutor
              ? `${singleTutor} has available sessions`
              : `${available} volunteer${available === 1 ? "" : "s"} with open times`}
          </h3>
          <p>
            {singleTutor
              ? `View ${singleTutor}’s available dates below, then book the exact time on Google.`
              : "Choose an opening below, then book the exact time on Google."}
          </p>
          {coverage}
          <div className="outcome-facts" aria-label="Available sessions by date">
            {thisWeek > 0 ? <span><b>{thisWeek}</b> this week</span> : null}
            {nextWeek > 0 ? <span><b>{nextWeek}</b> next week</span> : null}
            {later > 0 ? <span><b>{later}</b> later</span> : null}
          </div>
          <small>{checkedLabel}{checkedRange ? ` · Searched ${checkedRange}` : ""}</small>
        </div>
        <div className="outcome-actions">
          <button aria-controls="availability-results" onClick={onViewSessions} type="button">
            {singleTutor ? `View ${singleTutor}’s sessions` : "View available sessions"}
          </button>
          {retryableCount > 0 && onRetryPartial ? <button className="quiet-button" onClick={onRetryPartial} type="button">{retryLabel}</button> : null}
          <button className="quiet-button" onClick={onNewSearch} type="button">
            {singleTutor ? "Search another volunteer" : "New search"}
          </button>
        </div>
      </>
    );
  }

  if (confirmedEmpty > 0 && unverified > 0) {
    return <>
      <div className="outcome-announcement" role="status">
        <span className="state-label">Partial results</span>
        <h3>No openings in the calendars we verified</h3>
        {coverage}
        <p>The other {unverified === 1 ? "calendar may" : "calendars may"} still have open times.{retryableCount === 0 ? " Try again later, or check the official list." : ""}</p>
        <small>{checkedLabel}{checkedRange ? ` · Searched ${checkedRange}` : ""}</small>
      </div>
      <div className="outcome-actions">
        {retryableCount > 0 && onRetryPartial ? <button onClick={onRetryPartial} type="button">{retryLabel}</button> :
          <a className="booking-link primary" href="https://sites.google.com/view/english-chat-student-center/Scheduling?authuser=0" target="_blank" rel="noreferrer">Official volunteer list <span aria-hidden="true">↗</span><span className="sr-only">(opens in a new tab)</span></a>}
        <button className="quiet-button" onClick={onNewSearch} type="button">New search</button>
      </div>
    </>;
  }

  if (hasReliableResult) {
    return (
      <>
        <div className="outcome-announcement" role="status">
          <span className="state-label">Scan complete</span>
          <h3>{singleTutor ? `${singleTutor} has no available sessions right now` : "No openings in the checked dates"}</h3>
          <p>
            {singleTutor
              ? `We checked ${singleTutor}’s calendar, but Google returned no open appointment times. Availability can change, so check again later.`
              : "Google returned no open times in the selected calendars for these dates. Check again later."}
          </p>
          <small>{checkedLabel}{checkedRange ? ` · Searched ${checkedRange}` : ""}</small>
        </div>
        <div className="outcome-actions">
          <button onClick={onCheckAgain} type="button">{singleTutor ? `Check ${singleTutor} again` : "Check again"}</button>
          <button className="quiet-button" onClick={onNewSearch} type="button">
            {singleTutor ? "Search another volunteer" : "New search"}
          </button>
        </div>
      </>
    );
  }

  const onlyPausedCalendar = Boolean(singleTutor && temporarilyUnavailable > 0 && temporaryErrors === 0);
  const everyCalendarWaiting = Boolean(!singleTutor && temporarilyUnavailable > 0 && temporaryErrors === 0);
  return (
    <>
      <div className="outcome-announcement" role="status">
        <span className="state-label">Search incomplete</span>
        <h3>
          {onlyPausedCalendar
            ? `${singleTutor}’s calendar is temporarily unavailable`
            : everyCalendarWaiting
              ? "Calendars are waiting briefly"
              : singleTutor
                ? `We couldn’t confirm ${singleTutor}’s availability`
                : "We couldn’t check availability"}
        </h3>
        <p>
          {onlyPausedCalendar
            ? `We could not check ${singleTutor}’s calendar right now. Search all volunteers for the best chance of finding a session.`
            : everyCalendarWaiting
              ? "No volunteer calendar is ready to check right now. Waiting calendars automatically return to a future search."
              : singleTutor
                ? `Google did not return enough reliable information to confirm ${singleTutor}’s availability. This does not mean there are no sessions.`
                : "Google did not return enough reliable information to confirm whether sessions are available. Please try again in a moment."}
        </p>
        <small>
          {onlyPausedCalendar
            ? "This calendar will become eligible for an automatic future check."
            : everyCalendarWaiting
              ? "This is temporary. No calendar has been removed permanently."
              : "We did not label this as “no sessions available” because the check was incomplete."}
        </small>
      </div>
      <div className="outcome-actions">
        <button onClick={onlyPausedCalendar ? onFindAny : onCheckAgain} type="button">
          {onlyPausedCalendar ? "Search all volunteers" : "Check again"}
        </button>
        {!onlyPausedCalendar ? (
          <button className="quiet-button" onClick={onNewSearch} type="button">
            {singleTutor ? "Search another volunteer" : "New search"}
          </button>
        ) : null}
      </div>
    </>
  );
}
