# n8n-nodes-caldav-pro

[![CI](https://github.com/Daisytwo/n8n-nodes-caldav-pro/actions/workflows/ci.yml/badge.svg)](https://github.com/Daisytwo/n8n-nodes-caldav-pro/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/n8n-nodes-caldav-pro)](https://www.npmjs.com/package/n8n-nodes-caldav-pro)

A community node for [n8n](https://n8n.io) that connects your workflows to any **CalDAV calendar** — Infomaniak, NextCloud, iCloud, Fastmail, Synology, SOGo, Radicale, and any other RFC 4791-compliant server.

Drop it into a workflow to read, create, update, or delete calendar events — or let an **AI Agent** use it as a tool and manage your calendar from a chat prompt.

[Deutsche Anleitung](README.de.md) · [Six example workflows](examples/) · [Editor screenshots](docs/screens.md) · [Test matrix](docs/testing.md)

### Upgrading to 4.3.0

**Dates such as 04.05.2027 now stop with an error.** They ended up on another day before. Write them in ISO 8601, such as 2027-05-04 or 2027-05-04T14:00:00. The error message tells an AI Agent the same. **Update** sends nothing if nothing would change, and then returns `updated: false` and `unchanged: true`. A request ends after 60 seconds instead of 300, unless you raise **Timeout** in the credential. New nodes use [version 3](#node-versions). The [changelog](CHANGELOG.md) lists everything else.

Check the **workflow time zone** before upgrading. An event time without a UTC offset or an explicit time zone now uses the workflow zone. For example, 14:00 in Europe/Berlin in July corresponds to 12:00 UTC. Supply both Start and End when changing Timezone or All Day. When reading a flight, the departure and arrival can use different time zones.

For **all-day events** over several days, give the day after the last day as End. A holiday from the 24th to the 26th ends on the 27th. Earlier versions stored it the same way but described the field differently, so check the instructions of your AI Agents. Get Many and Search now select all-day events by the local day.

**Update** reads a time without an offset in the zone stored with the event and uses the workflow zone only if the event has none. **Create or Update** always uses the workflow zone.

Set **Timezone** for recurring events. With an offset alone, such as `2027-03-24T10:00:00+01:00`, a new series is stored in the workflow zone if that zone has the same offset on the start date. Otherwise it is stored in UTC, and its local time shifts when the clocks change. Series that are already stored in UTC are not converted. Update Start, End and Timezone together to move one to a time zone.

If a recurring event has exceptions or extra dates, changing the series start or recurrence rule could detach those dates. Edit one occurrence or reconcile the exceptions before changing the schedule. You can still update the series title.

Install [CalDAV Pro](https://www.npmjs.com/package/n8n-nodes-caldav-pro) from [Community Nodes](#installation). For your first writes, use a test calendar and check the proposed changes with **Dry Run**.

### Node versions

A workflow keeps the version of the node it was built with. This version is independent of the package version. Add the node again to get the newest one. All versions raise an error if every calendar fails and require an explicit scope for recurring moves.

| Version | What it changes |
| --- | --- |
| 1 | Get Many, Get Next and Search skip a calendar that fails. |
| 2 | They continue and add a warning to the result. |
| 3 | **Event URL has to belong to the selected calendar.** If the events come from several calendars, use the `calendarUrl` field of the read operation as an expression in Calendar: `{{ $json.calendarUrl }}`. Event URL and Event UID have to name the same event if you fill in both. An added but empty Attendees or Reminders field removes all entries on Update. |

## What this node does

This node gives n8n a full CRUD interface to CalDAV calendars. In practical terms:

- **List your calendars** — auto-discovers every calendar on the server via CalDAV's well-known endpoints. No hard-coded URLs. Calendars you cannot write to — ones shared with you, or subscribed feeds like holiday calendars — are reported as `readOnly` and marked 🔒 in the dropdown, so a write does not fail with an unexplained 403.
- **Create events** with title, start/end (ISO 8601 with timezone), description, location, categories, attendees, recurrence (RRULE), and multiple reminders (VALARM).
- **Send invitations** if your server can do that. Nobody gets an email unless you ask for it. See [Attendees and invitations](#attendees-and-invitations).
- **Fetch events** for any time window via server-side `REPORT` queries — fast even on calendars with thousands of events.
- **Expand recurring series** — a weekly meeting is returned as the individual occurrences that fall inside your window, with `EXDATE` exclusions and moved instances (`RECURRENCE-ID`) applied.
- **Update events** — change time, location, reminders, attendees. Updates are applied as a patch: fields you don't supply keep their stored value, including properties this node doesn't model (custom `X-` properties). An update that would change nothing is not sent.
- **Delete events** by UID or URL.
- **Change or cancel a single occurrence** of a recurring series — pass the `recurrenceId` a read returned. Cancelling adds an `EXDATE`; changing writes a `RECURRENCE-ID` override. The rest of the series is untouched.
- **Address events written by other clients** — Get / Update / Delete / Move accept either the event's URL (as returned by every read operation) or its UID, which is resolved against the server. Events created in Thunderbird, Apple Calendar, or a web UI are stored under a filename the server chose, not under their UID.
- **Round-trip iCalendar** — events you write come back correctly parsed, including RRULE, TZID, and alarms.
- **Use it as an AI Agent tool** — every field has an LLM-readable description with examples. Connect one tool node per action with Resource and Operation fixed; the agent fills the value parameters. See [AI Agent Usage](#ai-agent-usage).

### Typical use cases

- **Telegram / Slack → Calendar**: a chat bot powered by an AI Agent creates meetings from natural-language messages ("Kickoff morgen 14 Uhr mit Alice und Bob, erinnere mich 15min vorher").
- **Form submission → Booking**: a customer form in n8n creates an appointment event and sends a confirmation email.
- **CRM sync**: mirror deal-related meetings into a shared CalDAV calendar.
- **Reminder automation**: daily query of tomorrow's events, then send a summary via email / Slack / Telegram.
- **Cross-calendar migration**: read events from one server and write them to another.

## Supported operations

| Resource | Operations                                | Notes                                               |
| -------- | ----------------------------------------- | --------------------------------------------------- |
| Calendar | Get Many                                                        | Lists every calendar available to the user                          |
| Event | Create, Create or Update, Get, Get Many, Get Next, Search, Update, Move, Duplicate, Delete | Address by UID or URL. Use Occurrence or Entire Series for recurring changes. |
| Event | Preview Invitation, Apply Invitation | Inspect an invitation and apply a reviewed change. |
| Event | Import ICS, Export ICS, Respond | Import reads files with one or more events. Respond changes an existing attendee’s PARTSTAT. |
| Availability | Check Availability, Find Conflicts, Find Free Slots, Get Busy Times | Evaluate a selected calendar, additional calendars or all visible calendars. |
| Task | Create, Get Many, Update, Complete, Delete | Non-recurring VTODO writes with due date, description and priority. Select a collection supporting VTODO. |
| ICS Feed | Get Many, Get Next, Search | Read-only subscriptions. |
| CalDAV Trigger | Calendar Changed, Event Created, Event Updated, Event Deleted, Event Starts Soon, Event Ends Soon | A separate polling node for one calendar. |

### Review an IMAP invitation

Use the [IMAP AI review workflow](https://github.com/Daisytwo/n8n-nodes-imap-ai/blob/main/examples/calendar.json) with [CalDAV Pro 4.3.1](https://www.npmjs.com/package/n8n-nodes-caldav-pro) and [IMAP Agent 1.0.2](https://www.npmjs.com/package/n8n-nodes-imap-agent) or later. Install both packages from npm.

1. Choose a visible, writable target calendar. Use the same credentials and calendar in both event operations. IMAP **Prepare CalDAV Sync** supplies one `invitationIcs` per UID, including detached instances.
2. **Preview Invitation** searches all calendars visible to the credential by exact UID. It reports the proposed change, existing event, conflicts, checked slot count and `reviewId`. Duplicate UIDs across calendars, missing strong ETags on existing entries and unrelated events are skipped.
3. Review the action, the organizer, changes and dates. The organizer field is a claim in the invitation. Verify it independently. Pass the original ICS and review ID to **Apply Invitation** and map **Approved** to a trusted human decision. Keep this decision outside AI tools. The review ID detects changed input and calendar state. It cannot authenticate the reviewer.
4. Approval causes a fresh check. A changed preview needs a new review. Writes use `If-None-Match` on create and `If-Match` on update or delete. A whole-series change requires **Entire Series**. Removing a resource requires **Allow Delete**. Conflicts block writes unless **Allow Conflicts** is explicitly set. Separate calendars cannot be updated in one transaction.

For a rehearsal, enable **Dry Run** on **Apply Invitation**. After approval, the node repeats the checks and returns `changesApplied: false` without modifying the calendar. **Return Full Event** reads the new state after a successful write, except on delete. If this readback fails, check the calendar before retrying.

**Scope.** The node stores personal copies, omitting attendees and incoming alarms. It sends no scheduling replies. Only copies marked by this integration with a matching organizer can be updated or removed. Newer SEQUENCE wins. At an equal sequence a newer DTSTAMP can replace a request. Cancellation of one occurrence produces an EXDATE. After an approved deletion, successful active executions remember the cancelled sequence for 366 days in workflow static data.

**Limits.** Supply a single UID, a mailto organizer and REQUEST, PUBLISH or CANCEL in an ICS file of at most 2 MiB and 250 VEVENTs. Daily, weekly, monthly and yearly series are checked for 366 days starting at the first event or today (UTC), whichever is later. Single exceptions are checked at their new times. Conflicts use calendar-query results, ignore transparent and cancelled events, and treat end times as exclusive. Set the workflow time zone for all-day or floating times. Review high-frequency rules, THISANDFUTURE changes, series changes that would orphan exceptions and unmatched calendars manually. No free/busy service or attendee availability lookup is involved.

### Availability and time windows

Select Next Week, a 60-minute duration and a 15-minute grid to find alternative appointments. Slots can overlap each other. Set working days, working hours and excluded dates (YYYY-MM-DD, comma separated). The workflow timezone is the default. Weeks start on Monday. Next 7 Days starts at local midnight today. Slot searches exclude the past and cover at most 367 days.

Check, conflicts and busy times include events that overlap the requested interval. End times are exclusive. Buffers extend each busy interval before merging. Cancelled events are excluded. All-day events are busy by default, transparent events are ignored by default. This is a client-side query of selected calendars. Recheck availability before booking.

![Find Free Slots in the n8n editor](docs/screens/slots-result.png)

### Partial results and output profiles

- Max Concurrent Requests defaults to four per input item. A calendar selected twice is queried once.
- Stop Workflow propagates errors. Continue with Warning adds a calendarReport to partial results, including a warning-only item if there are no matching events. Skip Calendar keeps the older best-effort output. All three fail if there is no successful calendar.
- Summarize Results produces one item with events, complete, warnings, calendar counts and truncated. Check both complete and truncated before assuming you received all events.
- A series is expanded up to 10,000 dates per query. Beyond that, reads report `RECURRENCE_LIMIT_REACHED` as a warning, and availability checks and ICS feeds stop with an error.
- If the server returns only part of the events, reads report `RESULT_INCOMPLETE` and availability checks stop with an error. A shorter period helps.
- Nextcloud and other servers built on sabre/dav do not find most dates of a series that has both a rule and additional dates (RDATE) when they search a period. Older versions, such as Nextcloud 32, also miss the additional dates of a series without a rule. iCloud never finds additional dates this way. The node cannot notice that, so such a time can look free. Few calendar apps create these series. Nextcloud 35 refuses additional dates that have their own length with error 500.
- Availability never recommends slots from partial data. Check, conflicts and slots return available=null when incomplete. Get Busy Times reports coverage together with observed intervals.
- Compact returns short titles, local times, UID and occurrence identifiers. Standard omits raw data. Full includes iCalendar data. Use Simplify Setting preserves the previous behavior.

### Writing and retrying

Use a stable source identifier for Create or Update. Create also accepts a UID in Additional Fields. Duplicate Handling uses exact UID matches. Allow uses a conditional create, Skip emits no item, Return Existing Event reads the stored event, Throw Error stops and Update Existing Event requires a strong ETag. Regular updates patch only supplied fields. If nothing would change, the node writes nothing and returns `updated: false` and `unchanged: true`.

Import ICS stores every event of a file and returns one item for each. Tasks in the file are ignored. Files with METHOD:PUBLISH are fine, invitations belong to Preview Invitation. If one event fails, the error says how many were stored before it. Run the import again with Duplicate Handling set to Skip or Update. Updating replaces the entire stored object.

Dry Run previews a change without PUT, MOVE or DELETE. Return Full Event reads back the committed resource. A WRITE_SUCCEEDED_READBACK_FAILED warning means the write succeeded. Check the URL with Get before retrying.

Move lets the server move the event, so everything in it stays as it is. If the server cannot do that, the node creates a copy and deletes the original. Either way, it asks the server to notify nobody. If deleting is refused, it removes the copy again, unless somebody has changed the copy in the meantime. Moving a single occurrence creates a detached event with a fresh UID, then excludes its original slot from the source. A whole-series move preserves the UID. Duplicate always creates a fresh UID.

The node uses the ETag of an event so that it never overwrites a change that somebody else made in the meantime. Some servers send no strong ETag. Turn on Require Strong ETag for Update, Delete, Move and Respond to stop in that case.

### Dates and time zones

Give dates as ISO 8601, such as `2027-05-04`, `2027-05-04T14:00:00` or `2027-05-04T14:00:00+02:00`. Anything ambiguous like `04.05.2027` and days that do not exist are refused. In an expression, `{{ DateTime.fromFormat($json.date, 'dd.MM.yyyy HH:mm').toISO() }}` converts a German date.

A time that is stored without any zone counts in the zone that the calendar names, or else in the workflow time zone. The time zone of the computer that runs n8n does not matter. An hour that occurs twice when the clocks go back means the first one.

### Attendees and invitations

Adding attendees alone notifies nobody. To invite them, add **Send Invitations** in Additional Fields and turn it on. The server then sends the emails, so it has to support that, as Nextcloud does. The invitation comes from the address that the server lists for your account. If it lists none, enter yours in **Organizer Email**.

| Send Invitations | What happens |
| --- | --- |
| On | The server invites new attendees and tells the others about changes. |
| Added and left off | The node asks the server to notify nobody. |
| Not added | The server decides. Usually it notifies the attendees of events that already have an organizer. |

Deleting a meeting that you organize cancels it for everybody, as in any calendar app. Move, Duplicate and Import ICS ask the server to notify nobody. Nextcloud and sabre/dav do so. The standard does not demand it from other servers. Get returns every answer in `attendeeDetails`.

### CalDAV Trigger

Select a calendar and a poll interval. Changes use sync-collection where supported and fall back to an ETag listing. The trigger fetches up to 100 changed resources per calendar-multiget request. It falls back to individual reads for missing data or unsupported servers. An unreadable event produces a warning and is retried when its ETag changes. An event the server lists but refuses to return (403, 404 or 410) produces one warning, does not hold back other changes and is retried on every poll. Log messages name the file, not the full URL. The initial poll establishes a baseline unless Emit Existing Events is enabled. It usually needs two requests, however many events there are. If the server lists only part of the calendar, the poll stops with an error, because the missing events would look deleted. Manual runs preview up to ten existing events and never advance the saved snapshot. n8n stops a poll after 45 seconds, so the trigger waits 35 seconds at most for one answer. Changes refer to resources, including entire series. Deletions carry the previous UID and URL.

For Starts Soon and Ends Soon, poll more frequently than the configured lead time. Each reminder is keyed by UID, original slot and boundary time. The state lives in workflow static data. Missed intervals and failed workflow executions can cause lost or repeated notifications.

### Event output format

Read operations (`Get`, `Get Many`, `Get Next`, `Search`) return:

| Field                  | Value                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| `start` / `end`        | All-day: `2026-04-20`. Timed: an ISO 8601 UTC instant, `2026-04-20T12:00:00.000Z`. Use for sorting and arithmetic. |
| `startLocal` / `endLocal` | The same moment as the event's own local time, offset applied: `2026-04-20T14:00:00+02:00`. Use for display. |
| `timezone`             | The `TZID` the event is stored under, when it has one (e.g. `Europe/Berlin`).                |
| `allDay`               | `true` for date-only events.                                                                 |
| `recurrenceId`         | Present only on an occurrence of a recurring series, identifying which slot it is.           |
| `uid` / `url`          | Shared by every occurrence of a series.                                                      |
| `rrule`                | The series rule, repeated on each occurrence.                                                |
| `status` / `transparency` | `CONFIRMED`, `TENTATIVE` or `CANCELLED`, and `TRANSPARENT` for an event that blocks no time. |
| `categories`           | A list of names.                                                                             |
| `organizer`            | `email` and `name` of the person who invites.                                                |
| `attendees` / `attendeeDetails` | The addresses alone, and for each one also `name`, `response` (such as `ACCEPTED`), `role` and `scheduleStatus`. |
| `reminders`            | `minutesBefore` and `action` of each reminder. A negative number is after the start.         |
| `raw`                  | The full `VCALENDAR` source — with **Full** or the legacy **Simplify** toggle turned off.                          |

> Added in 3.2.0: `startLocal` / `endLocal`. Reading a local time off a UTC
> instant means knowing the offset in force on that date, and language models
> get that wrong — asked to show a 19:00Z summer event in Berlin, one reported
> 23:00 and, on a later run, 20:00. These fields do the arithmetic so the agent
> does not have to. Events stored in plain UTC are rendered in the workflow's
> timezone.

> Changed in 2.9.0: read operations have a **Simplify** toggle, on by default, which omits `raw`. A recurring series repeats the same full `VCALENDAR` on every expanded occurrence, so leaving it in bloats the output and — when the node is used as an AI Agent tool — burns context. Turn Simplify off to get the old payload back.

> Changed in 2.8.0: timed events previously reported `start` as a local wall clock with no offset (`2026-04-20T14:00:00`), which downstream nodes re-read in the n8n host's timezone. Times are now emitted as explicit UTC instants and sort correctly.

### Event fields supported

- **Core**: summary, start, end, all-day
- **Details**: description, location, categories, status, and whether the event blocks time (**Show As**)
- **Timezone**: IANA TZID (e.g. `Europe/Berlin`) attached to DTSTART/DTEND for correct display across clients
- **Attendees**: multiple email + optional name per event. An update keeps the answers of those who stay.
- **Recurrence**: RRULE (RFC 5545 string, e.g. `FREQ=WEEKLY;BYDAY=MO`)
- **Reminders (VALARM)**: multiple alarms per event, configurable minutes-before and action (Display / Email). A negative number is after the start: -540 reminds at 9:00 on an all-day event.
- **Custom UID**: override the auto-generated UUID on create if you need a deterministic identifier

## Upgrading from 2.6.x

3.0.0 fixes several bugs that silently produced wrong data, so events are now
written and reported differently. Read
[CHANGELOG.md](CHANGELOG.md) before upgrading a live workflow — in short:

- `start` / `end` are now UTC instants (`2026-04-20T12:00:00.000Z`) or bare
  dates for all-day events, not offsetless local times.
- `raw` is omitted unless you turn **Simplify** off.
- **Update** no longer creates an event that does not exist.
- Events with a **Timezone** were previously written shifted by the n8n host's
  UTC offset, and all-day events one day early. Both are fixed — if you worked
  around either by adjusting your input, remove that adjustment.

## Installation

### n8n Community Nodes (recommended)

In n8n → **Settings → Community Nodes → Install**, enter:

```
n8n-nodes-caldav-pro
```

### Local development / `npm link`

```bash
# Build the node package
cd n8n-nodes-caldav-pro
npm install
npm run build
npm link

# Link it into your n8n custom folder
mkdir -p ~/.n8n/custom
cd ~/.n8n/custom
npm link n8n-nodes-caldav-pro

# Restart n8n — the node appears as "CalDAV"
n8n start
```

## Infomaniak Quickstart

> Verified against **Infomaniak Workspace** on `sync.infomaniak.com` — see [Tested with](#tested-with).

### Step 1 — Find your short username

Infomaniak's CalDAV username is **NOT** your email address. Go to
**https://config.infomaniak.com/** → scroll to *Thunderbird* or *Apple profile*.
You'll see your short username, e.g. `abc12345`.


### Step 2 — Generate an app password (only if 2FA is enabled)

If you have 2FA enabled, regular login passwords are rejected for CalDAV. Create an app password at
**https://manager.infomaniak.com** → top-right avatar → **Account management** →
**Security** → **Application passwords** → *Generate new*.
Name it `n8n-caldav`.

### Step 3 — Create the credential in n8n

1. In n8n, add a **CalDAV API** credential.
2. **Server URL**: `https://sync.infomaniak.com/`
3. **Username**: your short username from Step 1 (e.g. `abc12345`) — **not the email**.
4. **Password**: the app password from Step 2 (or your regular password if 2FA is off).
5. Click **Test**. A 207 Multi-Status confirms it works.

### Step 4 — Your first event

1. Drop a **CalDAV** node on the canvas.
2. Select **Resource** = `Event`, **Operation** = `Create`.
3. Pick a calendar from the dropdown (loaded dynamically via discovery).
4. Fill **Summary**, **Start**, **End** — set **Timezone** to `Europe/Berlin` for correct display.
5. Execute. You'll get back `{ uid, url, etag, ... }`.
6. Verify in your calendar app (Thunderbird, Apple Calendar, or https://calendar.infomaniak.com/).

### FAQ — Infomaniak specifics

**1. "401 Unauthorized"** — the Username field contains your email address. Use the short username from https://config.infomaniak.com/ (format: letters + digits, e.g. `abc12345`).

**2. "No calendars found"** — wrong or mistyped Server URL. Must be exactly `https://sync.infomaniak.com/` with trailing slash.

**3. "2FA blocks login"** — regular passwords are refused when 2FA is active. Create an app password at https://manager.infomaniak.com → Security → Application passwords.

**4. "Event shows in wrong timezone (UTC / GMT+00:00)"** — set the **Timezone** field on the event (e.g. `Europe/Berlin`). Otherwise the event is stored as UTC and some clients display it literally.

> Versions before 2.7.0 additionally shifted timed events by the *n8n host's* UTC offset whenever **Timezone** was set, and wrote all-day events on the wrong calendar date. If you created events with an older version, re-check their times.

## Connection settings

The CalDAV credential has two settings for unusual servers.

- **Timeout (Seconds)** is how long the node waits for one answer, 60 seconds by default. Raise it if a large calendar needs longer.
- **Ignore SSL Issues (Insecure)** accepts a certificate that is not trusted. Use it only for your own server with a self-signed certificate.

On iCloud, enter `https://caldav.icloud.com/`. Every account has its own server there, such as `p42-caldav.icloud.com`. The node accepts these addresses and sends your password to no other host.

## External ICS / WebCal Feeds (Read-Only)

Use **Resource** = `ICS Feed (Read-Only)` for subscribed calendars that are not
exposed as CalDAV collections — for example Foodsharing, school holidays,
club schedules, or public holiday feeds. It supports **Get Many**, **Get Next**,
and **Search**; writing, moving, or deleting a feed event is intentionally not
available.

1. Create an **ICS Feed API** credential.
2. Paste the subscription link into **Feed URL**. `https://`, `webcal://`, and
   `webcals://` links are supported; `webcal` is retrieved via HTTPS.
3. Optionally set **Feed Name** (for example `Foodsharing`). It is returned as
   `feedName` with every event, while the subscription URL is never exposed in
   output or error messages.
4. Select the `ICS Feed (Read-Only)` resource and one of the read operations.

> Treat the subscription link like a password: it commonly contains a personal
> token that grants read access to the whole calendar. It belongs only in the
> ICS Feed credential, never in a node field, workflow JSON, log, or chat.
>
> For SSRF safety, the node accepts public HTTPS hostnames on port 443 only and
> rejects local/private names, IP addresses, custom ports, and redirects to a
> different origin. DNS rebinding cannot be fully prevented in a Node.js client;
> restrict outbound network access from your n8n host if untrusted users can
> edit feed credentials.

## AI Agent Usage

The node is declared `usableAsTool: true`. Connect a **separate tool node for each
action** you want the agent to use, for example `Find events` (Event → Search),
`Create event` (Event → Create), and `Read feed` (ICS Feed → Get Many).
**Resource and Operation must remain fixed** in each tool: these routing fields
have `noDataExpression: true`. Do not put `$fromAI()` or other expressions in them.
The agent chooses among the connected tools, not a dynamic resource/operation.

Configure each tool in the editor:

1. Select its fixed Resource and Operation and give it a clear name/description.
2. For Calendar/Event select **CalDAV API**; **ICS Feed API** can be empty.
   For ICS Feed select **ICS Feed API**; **CalDAV API** can be empty.
3. For Event, select a specific Calendar, or choose **Default Calendar** and
   configure the credential's **Default Calendar** hint. This is not the first
   dropdown entry or the first discovered calendar. `getCalendars` loads editor
   options; it is not a tool the agent can call. If needed, expose a separate
   Calendar → Get Many tool for calendar discovery.
4. Use the editor's **Let the model define this parameter** option or `$fromAI()`
   only on supported, expression-capable **value parameters** of the selected
   action. Keep credentials, URLs and routing under your control. Do not assume
   an entire collection (attendees, reminders, or additional fields) can be
   AI-filled: configure its structure in the editor and use supported leaf fields.

For a fixed **Event → Create** tool, example value expressions are:

```javascript
// Summary
{{ $fromAI('summary', 'Event title confirmed by the user', 'string') }}
// Start
{{ $fromAI('start', 'Confirmed start as ISO 8601 with timezone offset', 'string') }}
// End
{{ $fromAI('end', 'Confirmed end as ISO 8601 with timezone offset, after start', 'string') }}
```

Set Calendar and, for example, Additional Fields → Timezone = `Europe/Berlin`
yourself. Configure optional attendee/reminder fields explicitly if needed.
For Search or Get Many supply a valid Time Min/Time Max window; do not replace
missing or invalid dates with silent defaults. For Update, leave both Start and
End unset when changing only the title; supply both when moving the appointment.

### Recommended system prompt

```
You are a calendar assistant with separate tools for specific calendar actions.

- Choose the tool whose fixed action matches the request.
- Convert confirmed dates to ISO 8601 with the correct Europe/Berlin offset.
  Current time: {{ $now.toISO() }}.
- Use startLocal/endLocal from read results when displaying event times.
- Before creating: confirm title, start and end in one short sentence.
- Before deleting: confirm the event and whether one occurrence or the series.
- If the date or intended calendar is unclear, ask rather than guess.
- Use the calendar configured in the tool. Do not invent calendar URLs.
```

## Tested with

| Provider                 | Status               | Notes                                                                                                                                                              |
| ------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Infomaniak Workspace** | ✅ Verified          | Full smoke test passes against a live account (SabreDAV backend) — see below.                                                                                       |
| **Fastmail**             | ✅ Community-reported | Confirmed working in [#3](https://github.com/Daisytwo/n8n-nodes-caldav-pro/issues/3). Base URL `https://caldav.fastmail.com/dav` — no trailing slash. App password required; a read-only one works for reading, and read-only calendars show as 🔒. |
| Radicale                 | ✅ Community-reported | Connecting and creating events confirmed in [#2](https://github.com/Daisytwo/n8n-nodes-caldav-pro/issues/2).                                                        |
| NextCloud                | ✅ Verified          | The [provider tests](docs/testing.md) run against a disposable Nextcloud. Base URL typically `https://<host>/remote.php/dav/`.                                       |
| iCloud                   | 🟡 Expected          | Requires app-specific password. Base URL `https://caldav.icloud.com/`. Tested with a simulated server that answers from another host as iCloud does.               |
| Synology Calendar        | 🟡 Expected          | Base URL `https://<nas-host>:5006/caldav.php/`.                                                                                                                    |

### Verified run against Infomaniak Workspace (3.0.0)

`smoke-test.js`, run against a live account. Every object it creates is removed
afterwards.

```
[1] Create with an explicit timezone
    ✓ PUT accepted (201)
    ✓ event is readable
    ✓ start round-trips to the correct instant
    ✓ timezone reported
[2] Get Next and Search
    ✓ seeded event appears among upcoming
    ✓ keyword search finds exactly one
[3] Update preserves fields it was not given
    ✓ description / location / unmodelled CATEGORIES preserved
    ✓ SEQUENCE incremented
    ✓ stale If-Match is rejected with 412
[4] Locate an event whose filename is not its UID
    ✓ UID resolved to the real resource
[5] Recurring series expansion
    ✓ four occurrences, one week apart, distinct recurrenceIds
[6] Move between calendars
    – skipped, no second writable calendar on the test account

═══ ALL SMOKE TESTS PASSED ═══
```

This historical Infomaniak run skipped Move. The [provider tests](docs/testing.md) exercise Move with two disposable calendars.

## Known limitations / TODOs

1. **No OAuth2** — only HTTP Basic. Infomaniak / NextCloud / iCloud / Fastmail don't need it; if you're targeting Google Calendar use the official Google Calendar node instead.
2. **Availability** uses calendar-query and local interval calculations. Native server-side free-busy reports are not required.
3. **Attachments** use HTTPS URI references. Binary upload and managed attachments are unsupported.
4. **Scheduling** depends on the provider. The node itself sends no email. Respond updates a matching attendee on the master event. Delivery of invitation or reply email is not guaranteed.
5. **A recurring series lives in one resource** — every occurrence shares one UID and one URL. Delete and Update therefore refuse to touch a recurring event unless you say which: set **Occurrence** to a `recurrenceId` for a single date, or **Entire Series** for all of them.

## Built with AI

This node was designed, coded, and tested end-to-end with the help of **Anthropic Claude** via [Claude Code](https://claude.com/claude-code). The AI agent:

- Analysed the official n8n Google Calendar node as a structural reference.
- Designed the resource/operation layout, credential flow, and discovery cascade.
- Wrote every file — TypeScript sources, iCalendar builder/parser, XML parsing, UI descriptions, eslint config.
- Ran a live end-to-end test against a real Infomaniak Workspace account and iterated until all 7 protocol stages passed (auth → discovery → list → create → REPORT → delete → verify).
- Hardened the code: removed hard-coded secrets, sanitised logs, scrubbed personal data before publishing.

If you find a bug or want a feature, open an issue — I'll fix it the same way.

## Development

```bash
npm run dev           # tsc --watch
npm run build         # tsc + bundle the libraries + copy node icons into dist/
npm run lint          # eslint (flat config, eslint.config.mjs)
npm run lint:selftest # assert the n8n lint presets actually enforce
npm run check:package # assert the tarball has what it should and nothing more
npm run format        # prettier
npm test              # vitest — unit tests, no server needed
npm run test:watch    # vitest in watch mode
npm run smoke:dryrun  # smoke test against an in-memory server
```

CI runs all of these on pull requests, together with tests against Radicale,
Nextcloud, a server that sends invitations, and a real n8n. The live smoke test
is not part of it — it needs credentials and writes to a real calendar.

Development requires Node 22: `n8n-workflow`, a dev dependency, pulls in
`isolated-vm`, which declares `engines >=22.0.0` and fails to install on Node
20. The published package is unaffected: it has no dependencies and supports
Node 20.15+.

The build bundles `fast-xml-parser` and `ical.js` into
`dist/nodes/CalDav/vendor.js` and lists their licenses in
`THIRD_PARTY_LICENSES.txt`. Import libraries only through
`nodes/CalDav/vendor.ts` and keep them under `devDependencies`. The package
check rejects runtime dependencies.

The tests cover iCalendar generation, the update merge, recurrence expansion,
event lookup, and the read operations end to end against a fake CalDAV server —
no network and no credentials required.

They run the
same input under several host timezones (`UTC`, `Europe/Berlin`,
`America/New_York`, `Asia/Tokyo`) and assert the output is identical — the
timezone bugs fixed in 2.7.0 were only visible when the host's zone differed
from the event's, which is the normal case in Docker. CI also runs the whole
suite once in each of these zones.

### Manual testing against your CalDAV server

`smoke-test.js` exercises a real server end to end: discovery, create, read,
update with `If-Match`, UID lookup, recurrence expansion, and move. It removes
everything it creates, and lists anything it could not remove.

Put your credentials in a `.env` next to it — see `.env.example`. That file is
gitignored and cannot reach the npm package, which ships only `dist/`. Use an
app password and revoke it when you are done.

```bash
CALDAV_TEST_CALENDARS=Test1,Test2 node smoke-test.js
```

`CALDAV_TEST_CALENDARS` picks which writable calendars to use. Set it: the
script creates, moves, and deletes events, so it should not run loose in a
calendar you actually use. Without it, the first two writable calendars are
taken — read-only ones are skipped automatically, since shared calendars and
subscribed feeds reject writes.

Run `npm run smoke:dryrun` first. It executes the same script against an
in-memory CalDAV server, so a scripting error surfaces before anything touches
a real calendar.

## License

MIT
