"""Fail when a scheduled job keeps failing or has stopped running. Read-only; prints job names only."""

import pathlib, re, tempfile, time

MINUTE, HALF_HOUR, DAY, WEEKEND = "every minute", "every 30 minutes", "daily", "around Saturday"
# How long after its last start a job counts as overdue, and how many failed runs in a row are an alert.
# One bad run of a frequent job is retried minutes later; a daily job has no second chance until tomorrow.
LIMITS = {MINUTE: (15 * 60, 3), HALF_HOUR: (100 * 60, 2), DAY: (26 * 3600, 1), WEEKEND: (6 * 86400, 2)}
TIMERS = {"handleWebhookTimer": MINUTE, "handle30MinTimer": HALF_HOUR, "handleMidnightTimer": DAY, "handleScheduledTasks": DAY}
# On a half-hour timer, but only from Friday 10:00 to Sunday 12:00 UTC.
WEEKEND_JOBS = {"screenReadiness"}
SOURCE = pathlib.Path(__file__).parents[2] / "src/lambda/timer-handler.ts"
QUERY = (
    "SELECT jobName, status, strftime('%s',startedAt) AS started FROM ("
    "SELECT jobName,startedAt,status,row_number() OVER(PARTITION BY jobName ORDER BY startedAt DESC) AS seq "
    "FROM jobRuns) WHERE seq<=3 ORDER BY jobName, seq"
)


def schedule(source):
    """The jobs each timer runs, read from the handler so a new job is watched without a second list."""
    jobs = {}
    for part in re.split(r"^export const ", source, flags=re.M):
        timer = TIMERS.get(part.split(" ", 1)[0])
        for name in re.findall(r'(?:runChurchJob|runGlobalJob|JobRunHelper\.run)\("([a-zA-Z]+)"', part) if timer else []:
            jobs[name] = WEEKEND if name in WEEKEND_JOBS else timer
    return jobs


def problems(jobs, rows, now):
    """rows: up to three latest runs of each job, newest first."""
    runs = {}
    for row in rows:
        runs.setdefault(row["jobName"], []).append(row)
    if not runs:
        return ["No scheduled job has run"]
    found = []
    for name, timer in sorted(jobs.items()):
        late, failures = LIMITS[timer]
        latest = runs.get(name)
        if not latest:
            # On main but not released yet. A job that stops is overdue long before its 30 days of records are gone.
            print("No run recorded yet:", name)
            continue
        age = now - int(latest[0]["started"])
        if age > late:
            found.append(f"{name} is overdue: it runs {timer} and last started {age // 60} minutes ago")
        elif len(latest) >= failures and all(run["status"] == "failed" for run in latest[:failures]):
            found.append(f"{name} failed" + (f" {failures} times in a row" if failures > 1 else " on its last run"))
    return found


def main():
    from run import config
    from storage import call

    jobs = schedule(SOURCE.read_text())
    with tempfile.TemporaryDirectory() as temp:
        rows = call(pathlib.Path(temp), config("api-Prod-web"), dict(op="query", module="membership", sql=QUERY, args=[]))["rows"]
    found = problems(jobs, rows, int(time.time()))
    for line in found:
        print("::error::" + line)
    if found:
        raise SystemExit("Scheduled jobs need attention; the jobRuns records hold the error text")
    print("All", len(jobs), "scheduled jobs are running on time")


if __name__ == "__main__":
    main()
