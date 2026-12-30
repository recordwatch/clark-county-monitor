# Clark Jail Roster — Project Context

## Standing rules (every session, before any work)
1. Always paste the full, real diff (`git diff` output). Never a summary.
2. Commit and push on your own when there is a justified reason (changed 2026-12-27 by the user: do not wait for a "commit" reply). Paste the full diff and a brief summary in the reply. Still stop and ask first for anything destructive or outside your own working branch: force-push, deleting or rewriting stored data, merging, credentials.
3. A release labeled `official` must have a release time that actually
   parses. Otherwise it's `observed` (our scrape time).
4. Test edge cases and list the actual cases run: blank, unparseable, small
   populations, reappearance (a released booking listed again), rebuild/error
   pages.
5. Flag anything uncertain and ask, instead of deciding silently.
6. `git pull` before auditing, so the checkout matches deployed `main`.

## Pending verification
Built and merged but not yet seen in production. Remove an item once it's
confirmed, noting the date and evidence.
1. **Reappearance** (added 2026-12-02): the first real `REAPPEARED` line in a
   run log. Check that booking keeps its earlier release in
   `releaseReversals` and has no duplicate record.
2. **Undated returns, first `REAPPEARED` only** (added 2026-12-27): the first
   `REAPPEARED` line for an undated person (one record, release kept in
   `releaseReversals`). The repair half is verified, see below.

**Verified:**
- 2026-12-27: Undated returns repair (PR #9, merged 11:44 UTC). First run after
  the merge (run 52104685459, 11:55 UTC) logged one `REPAIRED` line (CFN 255502,
  `255502-seen20261222`, release at 2026-12-22T15:55:24 kept in
  `releaseReversals`), 0 new, 447 in custody. The next run (52106986041) logged
  none. On `main` change_log.json went from 1,999 to 1,998 rows, and 255502 has
  one in-custody record with one reversal plus its older released booking.

## Audit status
Audited 2026-12-02 (source map, guards, data quality): the live roster (471),
Recent Releases and charges pages matched the parser column for column; stored
data had 0 unparseable release times, 0 releases before booking, 0 duplicate
ids. Fixed the same day: reappearance history, header checks, the 10% safety
check, official-only-when-parsed, and undated-booking release matching.

## What it is
A public jail roster monitor for Clark County, WA, built from the same
template as `recordwatch/lewis-county-monitor` and
`recordwatch/cowlitz-county-monitor` (modeled on the Kitsap monitor).
Scrapes the jail roster three times an hour, tracks bookings and releases,
and serves a static site.

## Sources
- https://clark.wa.gov/jail-services/jail-roster — Drupal page with one
  static table (`#inmate-table`): CFN, name, book **date only**, housing
  location, scheduled release date, top charge.
- `https://clark.wa.gov/jail-services/jail-roster/get-charges?cfn=<CFN>&format=json`
  — full charges per person as JSON wrapping an HTML table (RCW, class, LEA,
  court, court date, description, case #, bail type/amount, release type).
  For released CFNs it returns an HTML error page, so charges must be
  captured while the person is in custody.
- https://clark.wa.gov/jail-services/recent-releases — `#release-table` with
  CFN, release date+time, and status. Matched to bookings by CFN.

## Architecture
- **Scraper:** `scrape.js` (orchestrator) + `scrapers/clark.js` (Cheerio parsing), Node 20 built-in fetch
- **Schedule:** `.github/workflows/scrape.yml`, cron every 30 min (backup only — see Scheduling)
- **Storage:** JSON committed to `data/` — no server, no database
- **Frontend:** React + Vite in `frontend/`, built and pushed to the `gh-pages` branch

## Key facts / gotchas
- Charges cost one request per person. Each run fetches new bookings plus
  `REFRESH_PER_RUN` (60) least-recently-checked people, 300 ms apart, so
  with about 470 people and three runs an hour everyone refreshes about
  every 2.7 hours (it was about every 8 hours with hourly runs). The first run fetches all ~470.
- Booking `id` is `<CFN>-<book date digits>`. In-custody people are also
  matched **by CFN**, so a book date the county adds or corrects later
  updates the record instead of logging a false release. Rows with no book
  date are keyed `<CFN>-seen<first-seen date>`. The parser's own id for such a
  row is `<CFN>-`, so a released one is not found by id: an undated person
  released and listed again within 24 hours of the release is the same
  booking (`recentUndatedRelease()`; REAPPEARED, release kept in
  `releaseReversals`). After 24 hours it is a new booking, since there is no
  book date to confirm it. Before 2026-12-27 the return was logged as a second
  record (same id if the same day); `repairUndatedDuplicates()` merges such
  pairs. Not handled: a person released undated and listed again WITH a book
  date (2 cases in the data, 255658 and 228235), left as new bookings.
- Book dates have no time. For bookings we watched happen, `firstSeen` is
  used as the start time for length-of-stay; baseline entries use the date.
- Date-only strings (`YYYY-MM-DD`) must be parsed as local midnight
  (append `T00:00:00`) — JS parses bare dates as UTC.
- Bail marked `COMBINED` repeats another charge's amount; `bondTotal` sums
  only non-combined amounts (falls back to the largest).
- Charge class: FA/FB/FC = Class A/B/C felony, GM = gross misdemeanor,
  M = misdemeanor. Courts: `S*` Superior, `D*` District. Only VPD and WSP
  agency codes are named; SO6, CLS, etc. show as-is until confirmed.
- Release: `releaseSource: 'official'` when found on Recent Releases (with
  `releaseStatus`) with a release time that parses, on or after the booking
  date (or, with no book date, the day we first saw them, so an older release
  of the same CFN can't match); else `'observed'` (scrape time) and retried
  for two days. "Parses" means `isLocalIso()` in `scrapers/clark.js`: the
  right shape and every part in range. Until 2026-12-27 only the shape was
  checked, so an impossible time like "1:75 PM" (stored as `T13:75:00`)
  would have been labeled official; 0 bad values in the data then.
- Safety: if the roster comes back empty, or drops by more than 10% **and**
  more than 5 people from the previous in-custody count, the run exits
  non-zero without marking anyone released (was 50% until 2026-12-02;
  backtest of 811 runs 2026-11-02..12-02: largest drop 2.3%). For a real
  large drop, run the workflow by hand with `allow_large_drop` checked
  (`ALLOW_LARGE_DROP=1`). An empty roster is never accepted.
- Column headers are checked before any table is read (`checkHeaders()` in
  `scrapers/clark.js`, added 2026-12-02), because columns are read by
  position. A changed roster header fails the run with nothing written. A
  changed Recent Releases header logs the error and releases fall back to
  `observed`; a changed charges header logs it and keeps the charges we have.
- Reappearance: if a booking marked released is listed again, it goes back
  to `in_custody` and the undone release is kept in `releaseReversals`
  (`{ releasedAt, releaseSource, releaseStatus, reversedAt }`, oldest first;
  added 2026-12-02). Before that, the release was silently erased.
- Tests: `npm test` (parser header checks, and end-to-end runs of
  `scrape.js` against saved pages in a throwaway `DATA_DIR`).

## Scheduling (important)
- GitHub's own `schedule:` cron is unreliable for small repos — Kitsap's
  measured gaps were 3–9 hours (median ~5.5 h), not 30 minutes.
- The real trigger is an external **cron-job.org** job that POSTs three
  times an hour, at :15, :38 and :55 Pacific (since 2026-12-27; it was hourly
  before, measured 2026-12-21: median gap 1 hour over the last 100 runs; first
  runs on the new schedule 3:38, 3:55 and 4:15 AM, all green) to
  `https://api.github.com/repos/recordwatch/clark-county-monitor/actions/workflows/scrape.yml/dispatches`
  with body `{"ref":"main"}`. The workflow's own `schedule:` stays as a backup.
- Each cron-job.org job has its own fine-grained GitHub token (Actions:
  read & write); it is not one shared token (corrected 2026-12-27). This
  repo's is **"clark county"**, which **expires Aug 11, 2027** (confirmed 2026-12-27 from a run: GitHub reported that expiry date). After
  that, runs silently fall back to GitHub's slow schedule: renew it and
  update the job's `Authorization` header before then. To see which token a job sends, open its latest attempt's DETAILS in
  cron-job.org: GitHub's reply header `github-authentication-token-expiration`
  is that token's expiry date.

## Data files
- `data/change_log.json` — every booking ever seen, newest `bookedAt` first
- `data/stats.json` — precomputed stats (`stats.js`)
- `data/status.json` — `{ inCustody, lastUpdated }`

## Look
- Gray look since 2026-12-30, shared with wajaildata.org: palette in `frontend/src/theme.css` (from `mason-jail-roster` `GRAY_COLORS`), Barlow Condensed headings, Lato body, Cardo italic names in a lighter card, charcoal top bar, double line kept under the header
- Light only: dark mode and its toggle were removed (user's call); page is cream `#F2EFE6`, name cards `#FBF9F4`
- Red, yellow and green are only for data, never decoration; no blue
- Dates read like the dateline at the top (`prettyDateTime` and `longDateTime` in `frontend/src/format.js`)

## Local dev
- `ROSTER_HTML_FILE=r.html RELEASES_HTML_FILE=rel.html SKIP_CHARGES=1 node scrape.js`
  parses saved pages without hitting the charges endpoint
- Frontend: copy `data/*.json` into `frontend/public/data/`, then `cd frontend && npm run dev`
