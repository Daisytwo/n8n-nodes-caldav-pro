# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.3.1] - 2026-12-30

### Fixed

- **A changed time zone counts as a change** if the times of an event depend on it: a zone that only the file defines, or the zone of the calendar for times without one. An import with Update kept the old time and said that nothing had changed.
- **A failed move keeps the copy if somebody has changed its time zone.** On servers that do not name the version of a stored file, this change was lost.
- **Errors say what to do** if the workflow continues on an error or an AI Agent uses the node. For example, the agent learns how to confirm that it wants to delete a whole series.
- A calendar that only takes events refuses tasks. The error said that the calendar is read-only.
- An expression that yields nothing as Event URL or Event UID stopped with an error about `trim`.

## [4.3.0] - 2026-12-29

Check two things before you update. Dates that are not ISO 8601, such as 04.05.2027, now stop with an error instead of ending up on another day. New nodes use version 3, in which Event URL has to belong to the selected calendar. Existing nodes keep their version.

### Added

- **Send Invitations** in Additional Fields lets the server invite attendees, or asks it to notify nobody. The sender is the address that the server lists for the account, or the one in **Organizer Email**. Until now, attendees were stored without an organizer, and servers such as Nextcloud invited nobody.
- **Show As, Status and Categories** can be set. Reads also return the organizer and, in `attendeeDetails`, the answer of every attendee.
- **Import ICS reads files with several events** and files with METHOD:PUBLISH, such as a calendar backup. It returns one item per event.
- **Tasks have a description and a priority.** The list can be limited to open or completed tasks, and a due date can be removed.
- **Reminders can come after the start.** -540 minutes before means 9:00 on an all-day event. Such reminders were shown as 0 before.
- **The CalDAV credential has a timeout and an option for self-signed certificates.** The ICS Feed credential can be tested.
- **Require Strong ETag** stops Update, Delete, Move and Respond if the server could not notice a change made at the same time.
- **Events are stored with the definition of their time zone (VTIMEZONE)**, as RFC 5545 demands.

### Changed

- **Node version 3.** Event URL has to belong to the selected calendar, and to the event in Event UID if both are given. An agent could reach every calendar of the account before. An added but empty Attendees or Reminders field clears the list on Update, as its description promised. Versions 1 and 2 keep their behavior, except that no Event URL can lead to a calendar that the credential hides.
- **Only dates with a single meaning are accepted.** 04.05.2027 was read as 5 April, and 31 April became 1 May. `DateTime.fromFormat($json.date, 'dd.MM.yyyy')` converts other formats.
- **An update that changes nothing is not sent.** It raised the revision each time, which could notify attendees and start triggers. The result says `updated: false` and `unchanged: true`.
- **A series is expanded up to 10,000 dates**, and the result says if there are more. It was silently cut off after 1,000.
- **A request ends after 60 seconds** instead of 300. The credential can change that. The trigger waits 35 seconds, because n8n stops it after 45.
- **A manual run of the trigger shows up to ten events** instead of the whole calendar.
- **Default Calendar prefers the calendar with exactly this name** over others that only contain it.

### Fixed

- **Move no longer cancels a meeting.** The event was copied and deleted. On Nextcloud, all attendees got a cancellation, and moving an accepted invitation declined it. The server now moves the event itself. Where it cannot, the node still copies and deletes, but asks the server to notify nobody, which Nextcloud respects. If the original cannot be deleted, the copy is removed, unless somebody has changed it. Duplicate and Import ask for the same.
- **The last date of a series is no longer missing.** It was left out if the series ends at a time in UTC and the event has no time zone definition, as many programs write it.
- **Cancelled dates stay cancelled.** A repeated or outdated exception brought them back.
- **A series with additional dates keeps its first date**, and no date is listed twice. A series that ends before it starts still has its first date.
- **Additional dates can have a length of their own** (RDATE as a period), which made the event unreadable, **or be given in another time zone**, which moved them.
- **Hourly and other frequent series that began years ago are found.** The node gave up before it reached the present. Reading old daily series is also about 100 times faster.
- **A time without a zone no longer depends on the computer that runs n8n.** It counts in the zone that the calendar names, or else in the workflow zone.
- **The hour that occurs twice in autumn is the first one**, and a duration in hours is exact when the clocks change.
- **Calendars on iCloud are no longer refused.** They are on another host than the Server URL. The password is still sent to no other host.
- **All calendars are found if an account has several places for them.** Servers such as SOGo write characters like ä as numbers, which the node now reads in names and events.
- **Invitations to a single date of a series can be changed, answered, exported and deleted.**
- **The recurrence rule is checked.** A typing error could create an endless series or one that ended before it began. A last date such as UNTIL=2027-04-30 is stored in the form that calendar apps expect.
- **Preview Invitation finds the same conflicts as Check Availability**, also for all-day events shortly after midnight.
- **Availability reads Time Min and Time Max in the selected time zone.**
- **The preview of a deletion shows the chosen date** with its own time and title.
- **The due date of a task fits its start.** It replaces a duration, has no time if the start has none, and cannot lie before the start. If the start has a time, a date alone changes only the day. A reminder from an iPhone has the same moment as start, due date and alarm. They move together. Before, it still rang at the old time.
- **Update keeps the answers of attendees who stay.** They were reset to unanswered.
- **The first poll of the trigger usually needs only two requests.** It read every event before, one by one on some servers, which could take longer than n8n allows. It also copes with long lists that the server cuts off, and with a server that answers sync reports with status 500.
- **Addresses match whatever characters they escape.** user@example.org and user%40example.org name the same calendar.
- **A write counts as done only if the server says so.** Status 207 can contain a failure. Move could then delete the original without having a copy.
- **Incomplete answers of the server are named as such.** Reads return the warning `RESULT_INCOMPLETE`, and availability checks advise a shorter period.
- **A server that does not answer is given up sooner.** The search for the calendars waited the full time on up to five addresses, one after the other. It now stops after the second.
- **Error messages name the input item** and say what to do about a missing answer or an untrusted certificate, also if the workflow continues on an error or an AI Agent uses the node. The calendar list of the trigger marks read-only calendars and never shows the address of the server in an error.

## [4.2.4] - 2026-12-22

### Fixed

- **Get Many and Search return all-day events of the local day.** Calendar servers compare them in UTC. In Berlin, Today therefore also returned yesterday's all-day events, and in New York tomorrow's. ICS feeds had the same problem. The node now asks for one day more on both sides and selects the events itself. Availability and recurring all-day events were already correct.
- **Event URL must name an event.** If it contained the address of a calendar with a single event, servers such as Radicale returned that event, and Delete removed the whole calendar. The node now refuses calendar addresses before sending a request. The same applies to Task URL.
- **Changing the due date of a task replaces its old format.** A task with a time zone got a time in UTC next to the zone, which is not valid. A date without a time now makes the task due on that whole day, unless its start has a time.
- **One unreadable task no longer hides all others.** Get Many for tasks skips it with a warning in the log and raises an error only if no task can be read.
- **A date without a time starts at midnight in the workflow zone** if All Day is off. It was read as midnight UTC, which is 01:00 or 02:00 in Berlin.
- **The description of End is correct for all-day events.** It said that you could give the last day. For several days, give the day after the last day: from the 24th to the 26th ends on the 27th. What the node stores stays the same. AI Agents read this description.

## [4.2.3] - 2026-12-16

### Fixed

- **`THIRD_PARTY_LICENSES.txt` contains the full MIT License text for `@nodable/entities`.** The library ships none, and the file only pointed to the text of the other entries. The build now stops if a license text does not match the stated license. Nodes, options and output stay the same.

## [4.2.2] - 2026-12-16

### Changed

- **The package brings its libraries along in one file and no longer has dependencies.** n8n updates packages without a restart. If an update moved a library to another folder, n8n could stop with "The specified package could not be loaded" and restore the old version. `THIRD_PARTY_LICENSES.txt` lists the bundled libraries. Nodes, options and output stay the same.

## [4.2.1] - 2026-12-15

### Fixed

- **Update reads a time without an offset in the zone stored with the event.** Since 4.2.0 it used the workflow zone, so changing a New York event to 15:00 from a Berlin workflow stored 15:00 in Berlin. Events without a usable zone still use the workflow zone. Create or Update is unchanged: the same input always means the same time.
- **A new recurring event keeps its local time when the clocks change.** A start with an offset but no Timezone was stored in UTC, which moved later occurrences by an hour. If the offset matches the workflow zone on that date, the series is now stored in that zone. Other offsets and times ending in Z stay in UTC, and existing series are not converted.
- **Get, Update, Delete, Move, Duplicate, Respond and Export find an event by its complete UID.** A similar UID listed first made all of them except Get stop with "Stored UID does not match". Two events with the same UID are refused, so use the Event URL for those.
- **Get by UID tries `<uid>.ics` again** if the server rejects UID queries. 4.2.0 had dropped this.
- **The trigger reads events one by one if calendar-multiget fails**, whatever the error. Only 401, 429, 502, 503, 504 and connection errors end the poll. In 4.2.0 a plain 500 stopped the trigger for good.
- **One refused event no longer stops the trigger.** An event that answers 403, 404 or 410 is logged once, the others are reported, and it is retried on every poll.
- **Log messages name the file of a skipped event, not its URL**, which can contain the account name.

## [4.2.0] - 2026-12-15

- Use the workflow time zone for event times and query bounds without an offset or a selected time zone. Read departure and arrival time zones independently.
- Protect series with exceptions or additional dates from changes to the first start or recurrence rule. Require both time fields for a time zone or all-day change.
- Match complete event UIDs and reset the calendar name filter between calendars.
- Isolate unreadable resources in tolerant reads and trigger polling. Availability checks still stop on incomplete data.
- Fetch changes in batches of up to 100 with calendar-multiget and fall back to individual reads when necessary.
- Add regression tests, provider checks and formatting checks. Update fast-xml-parser.

## [4.1.0] - 2026-12-15

- Release the calendar automation and invitation features tested in 4.1.0-rc.2. The node and trigger code is unchanged from that build.
- Check availability across calendars, find free slots, manage tasks and trigger workflows on calendar changes.
- Preview IMAP invitations and recheck conflicts before applying approved changes.
- Existing workflows keep their version 1 defaults. New nodes use version 2. Select an explicit scope when moving a recurring event.

## [4.1.0-rc.2] - 2026-12-15

- Integrate Preview Invitation and Apply Invitation from the 3.6 development branch with the 4.1 event actions. Both existing version 1 workflows and version 2 nodes can review IMAP invitations.
- Check exact UIDs, organizer, revision, overlapping slots and conditional calendar writes. Support single occurrence changes and cancellations.
- Apply the existing Dry Run and Return Full Event options to reviewed changes.
- Exercise the invitation workflow against disposable CalDAV instances. Include an installable tarball in the package job.

## [4.1.0-rc.1] - 2026-12-14

### Added

- Availability checks, conflicts, merged busy periods and local working-hour slots.
- CalDAV Trigger with change tracking, ETag fallback and start/end reminders.
- UID-based upsert and duplicate handling, occurrence moves, copies, ICS transfer, linked attachments, attendee responses and task operations.
- Relative ranges, selected calendars, concurrent queries, compact output, readback and dry runs.
- Six n8n examples, German documentation and integration tests for Nextcloud and Radicale.

### Changed

- Node version 2 warns on partial queries. Version 1 retains skip behavior. All-failed queries raise an error for both.
- Moving recurring events requires a scope. URL-only writes now return the stored UID.
- Request, discovery, recurrence, time and action code now live in separate modules.

## [3.5.2]

### Security

- A failed Calendar dropdown load no longer echoes the original error into the
  editor. Only an allow-listed HTTP status or connection code is surfaced, so the
  credential's Server URL (a per-user token path for some providers), the
  username, and the server's response body stay hidden.
- Discovery and calendar-filter debug logging no longer writes probe URLs,
  principal and home-set URLs, or calendar display names to the n8n log.

### Changed

- Each resource now shows a notice naming the credential it actually reads, so
  Calendar/Event and External ICS Feed stay clear without gating the credentials
  themselves — gating is what n8n mistakes for an authentication switch (#4).
- The credential test messages no longer claim that a 403 proves authentication
  succeeded, and the 401 message explains the Infomaniak short username without
  linking to a provider console.
- An empty Calendar dropdown now points at calendar permissions and the
  allow/block lists as well as the Server URL and username.

### Documentation

- Rewrote **AI Agent Usage**: one tool node per action with Resource and
  Operation fixed (both are `noDataExpression`), `$fromAI()` only on supported
  value parameters, and explicit calendar selection instead of an implied
  "first calendar from `getCalendars`". The previous section described an agent
  choosing resource, operation, and calendar by itself, which the node does not
  support.

## [3.5.1]

### Fixed

- Keep credential selection independent of Resource in the editor so selecting
  CalDAV credentials no longer switches Event actions to External ICS Feed (#4).
- Require the active resource's configured credential before execution or calendar
  discovery, while leaving unrelated credentials unread. Stale calendar dropdown
  requests for an External ICS Feed return no options without accessing CalDAV.

## [3.5.0]

### Added

- **External ICS Feed** read-only resource for subscribed `https://`, `webcal://`,
  and `webcals://` calendars. It supports Get Many, Get Next, and Search while
  preserving recurring-event, timezone, all-day, and reminder parsing.
- A separate **ICS Feed API** credential stores token-bearing subscription links
  as a secret. Feed events expose `source: "icsFeed"` and an optional Feed Name,
  never the subscription URL.

### Security

- External feed requests never use CalDAV authentication and send no credentials
  or cookies. Only public HTTPS hosts on port 443 are accepted; local/private
  names, IP literals, custom ports, and cross-origin or unsafe redirects are
  rejected without exposing the feed URL in errors or workflow output.

## [3.4.1]

### Security

- CalDAV URLs supplied through Calendar, Target Calendar, Event URL, or the
  credential Default Calendar must stay on the configured server origin, so
  credential-backed requests cannot be redirected to another host by free-text
  input.

### Fixed

- Weak ETags returned by CalDAV servers are no longer used as invalid `If-Match`
  headers on Update, Delete, or Move; strong ETags remain conditional.
- Move now reports the partial-success state clearly when the target copy was
  created but deleting the source failed, including both URLs and a cleanup hint.
- Get Next keeps today's and ongoing multi-day all-day events, respecting
  exclusive `DTEND` and the workflow timezone.
- Timed Create and Update reject ranges where End is not after Start; all-day
  date behavior is unchanged.
- `EMAIL` VALARMs are only written in RFC-compliant form with `SUMMARY` and
  `ATTENDEE`; reminders without event attendees fall back to `DISPLAY`.
- A report error from an explicitly selected calendar is reported instead of
  being treated as an empty result.
- Update now patches the stored series master/resource instead of rebuilding from
  the first expanded VEVENT instance.
- Create names a missing or invalid Start/End field instead of failing later with
  an ambiguous date error.

### Changed

- Update is a true patch: omitted Summary, Start, End, and additional fields keep
  their stored values instead of being rewritten with defaults such as `$now`.
- Package checks now guard shipped node metadata and any declared `main`; the
  unused `main` entry was removed and the node metadata uses this community
  package's namespace.

## [3.4.0]

### Fixed

- **A Start or End without an offset is now read in the Timezone field's zone,
  not the n8n host's.** `2026-07-29T14:00:00` with Timezone `Europe/Berlin`
  means two o'clock in Berlin; it was previously parsed in the host's zone —
  usually UTC in Docker — and stored two hours out. The same class of error as
  the one fixed in 3.0.0, on the input side, and only when the offset was left
  off.

  This means a caller no longer has to know whether summer time applies. An
  explicit offset, or a trailing `Z`, is still taken at face value.

  If you were compensating by always writing an explicit offset, nothing
  changes. If you passed naive times and corrected for the shift elsewhere,
  remove that correction.

### Changed

- The Start, End, and Timezone descriptions now say so, since those are what an
  AI Agent reads when deciding what to send.

## [3.3.0]

### Added

- **Single occurrences of a recurring series can be changed and cancelled.**
  Set **Occurrence** on Delete or Update to a `recurrenceId` from a read, and
  only that date is affected.

  A series has no per-occurrence resource to address: every occurrence shares
  one UID and one URL. Cancelling therefore adds the slot to `EXDATE` and
  writes the series back — a `PUT`, not a `DELETE`, since deleting the resource
  would take the whole series. Changing writes a `RECURRENCE-ID` override
  beside the master, seeded from it so the occurrence keeps the series' details,
  minus the recurrence properties an override must not carry.

  Both anchor on the slot the rule generated rather than on where an occurrence
  was moved to, so a moved occurrence can still be cancelled afterwards — and
  cancelling removes any override for that slot instead of orphaning it.

### Changed

- The guard added in 3.1.0 now points at both ways out: name an occurrence, or
  confirm the whole series.

## [3.2.0]

### Added

- **`startLocal` and `endLocal`** on returned events: the same moment as the
  event's own local time with its offset applied, `2026-07-28T21:00:00+02:00`.

  `start` is a UTC instant because that is what sorts and computes correctly,
  but reading a local time off it requires knowing the offset in force on that
  date — and language models get that wrong. Asked to show a 19:00Z summer
  event in Berlin, one reported 23:00, then 20:00 on a later run: no offset,
  then the winter offset. For a node that advertises `usableAsTool`, handing
  the model arithmetic it cannot reliably do is a design fault, not the model's
  problem.

  Events stored in plain UTC carry no zone of their own and are rendered in the
  workflow's timezone. All-day events keep their bare date. `start` and `end`
  are unchanged, so nothing that reads them needs to.

- The node description now tells an agent which field to use for what.

## [3.1.2]

### Fixed

- **Events with a TZID were read at the wrong time when the calendar object
  carried a faulty VTIMEZONE.** Infomaniak's own importer writes
  `TZID:Europe/Berlin` with US transition rules whose `RRULE`s contradict their
  own `DTSTART`s. No observance then matches a summer date, ical.js falls back
  to a zero offset, and every affected event is reported two hours late — a
  21:00 pickup shows up as 23:00.

  An IANA `TZID` is now resolved against the platform's timezone database
  rather than the embedded VTIMEZONE, which is written by whichever tool
  produced the event and is wrong often enough to matter. The embedded
  definition remains the fallback for a `TZID` that names no IANA zone, such as
  an Outlook-style `W. Europe Standard Time`.

  Anything read from an affected calendar before this release was wrong by the
  UTC offset in force at the event's date. Reads only — nothing this node wrote
  was affected.

## [3.1.1]

### Fixed

- A reversed or zero-width time window is rejected instead of being sent to the
  server, which answers it with an empty result that reads as "no events" rather
  than as the mistake it is. The error shows both bounds.
- A **Lookahead Days** of zero or less is rejected on Get Next. The field's
  `minValue` constrains the editor, not an expression that computes the value.

### Added

- CI on push and pull requests: build, lint self-test, lint, tests, the offline
  smoke test, and a check on the contents of the published tarball. On a version
  tag, the tag is compared against `package.json`.
- `npm run check:package`, also wired into `prepublishOnly`.
- `engines: node >=20.15`, matching what the shipped code needs. Development
  requires Node 22 — `n8n-workflow` pulls in `isolated-vm`, which will not
  install on 20 — but that does not reach consumers.

## [3.1.0]

### Added

- **Entire Series** toggle on Delete and Update. Every occurrence of a
  recurring event shares one UID and one resource, so deleting "tomorrow's
  standup" by UID removes the whole series. That now has to be asked for: if
  the target turns out to be recurring and the toggle is off, the operation is
  refused and the error names the rule at stake.
- Delete sends `If-Match` with the stored ETag, so an event modified since it
  was read is not removed unseen. A `412` is reported as a conflict rather than
  passed through raw.

### Changed

- **Delete on a recurring event now fails by default.** Previously it removed
  every occurrence silently. Set **Entire Series** to restore the old
  behaviour. Non-recurring events are unaffected.
- Delete reads the event before removing it — one extra request, which is what
  makes both the series check and the conditional delete possible. A missing
  event is now reported as such instead of surfacing as a bare `404`.

## [3.0.0]

The first release since 2.6.1. Versions 2.7.0 through 2.11.0 were developed but
never published; their entries are kept below for traceability. If you are
upgrading from 2.6.x, this section is what matters.

### BREAKING CHANGES

1. **`start` and `end` changed format.** Timed events previously reported a
   local wall clock with no offset (`2026-04-20T14:00:00`), which downstream
   nodes re-read in the n8n host's timezone. They are now explicit UTC instants
   (`2026-04-20T12:00:00.000Z`); all-day events report a bare date
   (`2026-04-20`). Both sort correctly as strings. Any expression that compares,
   slices, or parses these values needs review.

2. **`raw` is no longer returned by default.** Read operations have a
   **Simplify** toggle, on by default, which omits the full `VCALENDAR` source.
   Turn it off where you depend on `raw`.

3. **Update no longer creates a missing event.** It reads the stored object
   first in order to preserve fields you did not supply, so a missing event is
   now an error instead of a silent create. Use Create for that.

4. **Events are written at different times than before — this is the fix, but
   it will move existing workflows.** With **Timezone** set, 2.6.x emitted the
   n8n host's wall clock under the requested `TZID`, shifting every event by the
   host's UTC offset (two hours on a UTC host writing `Europe/Berlin`). All-day
   events were written one calendar day early. If you compensated for either by
   pre-shifting your input, remove that workaround or events will now be wrong
   in the other direction.

5. **All-day `DTEND` is now the exclusive end RFC 5545 requires.** A same-day
   or end-of-day range used to encode a zero-length event; it now produces a
   one-day event.

### Added

- Recurring series are expanded into the occurrences inside the queried window,
  honouring `EXDATE` and `RECURRENCE-ID` overrides.
- Events can be addressed by **Event URL** as well as UID, and a UID is
  resolved against the server — so events created in Thunderbird, Apple
  Calendar, or a web UI can be reached at all.
- Calendars report `readOnly`, and read-only ones are marked 🔒 in the dropdown.
- `recurrenceId` and `timezone` on returned events.
- A test suite: 80 unit and integration tests, plus a smoke test that runs
  against a real server and one that runs offline.

### Fixed

- Update preserves everything it was not asked to change, including properties
  this node does not model (`CATEGORIES`, `ORGANIZER`, custom `X-` properties),
  and is guarded by `If-Match` against concurrent edits.
- A `TZID` with no accompanying `VTIMEZONE` is resolved against the named IANA
  zone instead of the host's.
- Writing to a read-only calendar explains itself instead of returning n8n's
  generic "check your credentials".

### Security

- Advisories affecting installed users: **0**. `fast-xml-parser` moves 4 → 5.

## [2.11.0]

### Added

- Calendars report **`readOnly`**, taken from the server's
  `current-user-privilege-set`. It rides along on the listing discovery already
  performs, so it costs no extra request.
- Read-only calendars are marked `🔒 … (Read-Only)` in the Calendar dropdown
  and sorted after the writable ones.

### Fixed

- Writing to a calendar you cannot write to produced n8n's generic
  `Forbidden - perhaps check your credentials?`, which points at the wrong
  cause entirely. Such a 403 now explains that the calendar is read-only —
  typically one shared with you, or a subscribed feed — and how to find one
  that is not.

### Notes

- A server that does not report privileges leaves `readOnly` undefined rather
  than assuming read-only, so nothing is mislabelled or blocked on servers
  without the property.
- Found by running the smoke test against a real account, where five of six
  calendars turned out to be read-only while looking identical in the dropdown.

## [2.10.0]

### Changed

- **gulp removed.** A single task copied one SVG into the build output; gulp 4
  is end-of-life and pulled in gulp-cli, liftoff, matchdep, chokidar, and
  micromatch to do it. Replaced by `scripts/copy-icons.mjs`, which reproduces
  the previous behaviour exactly.
- **ESLint 8 → 9**, with a flat config (`eslint.config.mjs`) replacing
  `.eslintrc.js`. `@typescript-eslint/parser` moves 7 → 8.
- **`fast-xml-parser` 4 → 5** — a runtime dependency, and the only advisory
  that reached installed users.

### Added

- `npm run lint:selftest`, which feeds a deliberate violation to each
  eslint-plugin-n8n-nodes-base preset and fails if it goes unreported. Part of
  `prepublishOnly`.

### Removed

- The plugin's `community` preset (19 rules against `package.json`) is no
  longer configured. Its rules visit `ObjectExpression` while the JSON parser
  emits `JSONObjectExpression`, so they never matched — verified inert under
  ESLint 8 and 9 and under plugin 1.16.6 and 1.16.7. It was never enforcing
  anything; the configuration only made it look as though it was.

### Security

- Advisories affecting installed users: **0** (was 1 moderate). Development
  advisories drop from 24 to 5, all in ESLint's own `minimatch` chain. ESLint 10
  would clear those but crashes eslint-plugin-n8n-nodes-base during traversal,
  so the project stays on 9.

## [2.9.2]

### Added

- `LICENSE` file. The package declared MIT but shipped no licence text.
- `CHANGELOG.md` is now included in the published package.

### Fixed

- `dist/tsconfig.tsbuildinfo`, a 64 kB incremental build cache, was published
  with every release. The package is now 37 kB instead of 54 kB.

## [2.9.1]

### Added

- Calendar discovery is memoised per execution. A batch of input items used to
  repeat the full PROPFIND chain for every item; it now runs once.
- `Time Min` / `Time Max` are validated, so an unparseable date fails with a
  message naming the field instead of an opaque `400` from the server.
- Integration tests covering the read operations end to end against a fake
  CalDAV server.

### Changed

- Internal: `Get Many`, `Get Next`, and `Search` now share one implementation
  and differ only in the time window and filter predicate.

## [2.9.0]

### Added

- **Event URL** field on `Get`, `Update`, `Delete`, and `Move`. Read operations
  already return `url`; passing it through addresses the event directly.
- When only a UID is known, the event is located with a `calendar-query` on the
  UID, falling back to the historical `<calendar>/<uid>.ics` convention.
- **Simplify** toggle on the read operations, on by default.

### Fixed

- `Get` / `Update` / `Delete` / `Move` could only reach events created by this
  node. Events added in Thunderbird, Apple Calendar, or a web UI are stored
  under a filename the server chose, so addressing them by UID returned `404`.

### Changed

- **Event UID** is no longer mandatory — either UID or URL identifies an event.
- `raw` is omitted by default. Turn **Simplify** off to restore it.

## [2.8.0]

### Added

- Recurring series are expanded into the individual occurrences that fall
  inside the queried window, honouring `EXDATE` exclusions and `RECURRENCE-ID`
  overrides.
- `recurrenceId` and `timezone` fields on returned events.

### Fixed

- A series reported its original `DTSTART` rather than the occurrence in the
  requested window, and `Get Next` skipped recurring events entirely.
- A `TZID` without an accompanying `VTIMEZONE` was read in the n8n host's
  timezone. Such times are now resolved against the named IANA zone.
- Reading an object whose overridden instance was serialised first returned the
  override instead of the series master.

### Changed

- **`start` / `end` output format.** Timed events previously reported a local
  wall clock with no offset (`2026-04-20T14:00:00`), which downstream nodes
  re-read in the host's timezone. They are now explicit UTC instants
  (`2026-04-20T12:00:00.000Z`); all-day events report a bare date
  (`2026-04-20`). Both sort correctly as strings.

## [2.7.0]

### Fixed

- **Timed events were written at the wrong time.** With **Timezone** set, the
  n8n host's wall clock was emitted under the requested `TZID`, shifting every
  event by the host's UTC offset — two hours on a UTC host writing
  `Europe/Berlin`. Events created with an earlier version should be re-checked.
- **All-day events were written one day early**, because the date was taken
  from the instant's UTC components.
- All-day `DTEND` is now the exclusive end RFC 5545 requires. An inclusive
  same-day end produces a one-day event instead of a zero-length one.
- **`Update` no longer discards data.** It rebuilt the event from the node's
  own fields, dropping everything not restated — description, location,
  attendees, reminders, recurrence — along with properties this node does not
  model at all (`CATEGORIES`, `ORGANIZER`, custom `X-` properties). Updates are
  now applied as a patch to the stored object.

### Added

- `If-Match` on update, so a concurrent edit is rejected rather than
  overwritten.
- `SEQUENCE` is incremented and `LAST-MODIFIED` set on every update, so clients
  recognise the change.
- Unit test suite (`npm test`, Vitest). Tests assert that output is identical
  across several host timezones — the class of bug fixed in this release.

### Changed

- `Update` fails when the event does not exist instead of silently creating it.
- iCalendar is serialised through ical.js, which brings RFC-compliant line
  folding and parameter quoting.

## [2.0.0]

Initial release.
