# Testing

The provider tests are from 30 December 2026 and cover 4.3.1. The other results are from the day before and cover 4.3.0. The [provider workflow](../.github/workflows/providers.yml) repeats the provider tests, the invitation test and the update in n8n on pull requests. See the run for the specific commit for results.

The [IMAP AI integration suite](https://github.com/Daisytwo/n8n-nodes-imap-ai/blob/main/scripts/caldav.mjs) uses a local GreenMail mailbox and a separate Radicale store. It checks approvals with simulated decisions. No external accounts are required.

## Provider tests

The provider test runs the compiled node and trigger with an n8n context adapter and real HTTP requests. It creates two uniquely named calendars on a disposable loopback instance, then removes only those collections. It does not use a production account. No account at iCloud, SOGo or Infomaniak was used. What is special about their answers is covered by unit tests with a simulated server.

| Operation | Radicale 3.9.3 | Nextcloud 32.0.15 and 35.0.4 |
| --- | --- | --- |
| Discover and list calendars | Passed | Passed |
| Upsert, update by UID and read back | Passed | Passed |
| Check availability across two calendars | Passed | Passed |
| Poll creation, modification and deletion | Passed | Passed |
| Move a single event between collections | Passed | Passed |
| Update and move one occurrence across the Berlin DST change | Passed | Passed |
| Preview a deletion, duplicate a series and transfer ICS | Passed | Passed |
| Create and read an HTTPS attachment | Passed | Passed |
| Create, list, edit, complete and delete a task | Passed | Passed |
| Preview, approve, update and cancel an invitation | Passed | Passed |
| Reject a series shift with exceptions | Passed | Passed |
| Check availability across departure and arrival time zones | Passed | Passed |
| Apply the workflow time zone and poll multiple changes | Passed | Passed |
| Update an event in its stored time zone | Passed | Passed |
| Keep a new series at its local time across the Berlin DST change | Passed | Passed |
| Find, update and delete an event by its complete UID | Passed | Passed |
| Select all-day events by the local day | Passed | Passed |
| Refuse a calendar address as an event | Passed | Passed |
| Import several events from one file | Passed | Passed |
| Include the last date of a series that ends in UTC and has no VTIMEZONE | Passed | Passed |
| Read times without a zone in the workflow zone | Passed | Passed |
| Write nothing for an update that changes nothing | Passed | Passed |
| Move an event with its attendees, their answers and unknown properties | Passed | Passed |
| Refuse an Event URL from another calendar (node version 3) | Passed | Passed |
| Store categories, status, free time and reminders after the start | Passed | Passed |
| Store a task with description and priority, filter by status, remove the due date | Passed | Passed |
| Move a reminder of an iPhone with its start and alarm | Passed | Passed |
| Import a change that only affects the definition of a time zone | Passed | Passed |
| Take a copy back if the server cannot move and refuses to delete the original | Passed | Passed |

## Invitations

[`scripts/scheduling.sh`](../scripts/scheduling.sh) starts the calendar server library that Nextcloud is built on (sabre/dav 4.7.1) with its scheduling plugin. A stand-in for the mail server records who would get an email. The same steps were repeated by hand on Nextcloud 32.0.15 and 35.0.4 with a local mail server, with the same results.

| Step | Emails |
| --- | --- |
| Create with attendees, without Send Invitations or with it turned off | None |
| Create a single event or a series with Send Invitations | One invitation |
| Change the time | One update |
| Change the time with Send Invitations turned off | None |
| Update that changes nothing | None |
| Move or duplicate an event, move one date of a series, import a backup | None |
| Delete | One cancellation |
| Move a meeting or an accepted invitation, also on a server without MOVE | None, and it stays accepted |
| Change the time after these moves | One update, which finds the moved invitation |

## Update in n8n

[`scripts/n8n.mjs`](../scripts/n8n.mjs) installs the published version in n8n 2.50.20 and runs saved workflows with node versions 1 and 2. It then installs the new build and runs the same workflows again, and one with node version 3. In a running n8n, the calendar lists, the test of both credentials, a self-signed certificate, a server that does not answer, the ICS feed and the trigger were checked as well.

The package was also installed in n8n 3.7.6, in an isolated instance with its own Radicale calendars.

| Check in n8n 3.7.6 | Result |
| --- | --- |
| Update from 4.2.3 and 4.2.4 through the same calls as in the editor | Passed |
| Saved workflows return the same after the update and after a restart | Passed |
| A trigger that is active during the update and the restart reports every change once | Passed |
| Create, update, move and import events, check availability and edit tasks with node version 3 | Passed |
| An AI Agent creates, lists and checks events, and corrects a date after the error message | Passed, with a stand-in for the language model |
| Test of the credential, calendar list in the editor, self-signed certificate, timeout | Passed |
| A redirect to another host does not get the password | Passed |

4.3.0 also ran there with real test accounts on iCloud and on a Nextcloud 35.0.4 behind a reverse proxy. Create, update, move, import, all-day events, series, single dates, availability and the trigger passed on both, tasks on Nextcloud. Three limits belong to the servers and are described in the manual: iCloud does not find additional dates (RDATE) when it searches a period, Nextcloud refuses additional dates with their own length, and iCloud calendars take no tasks.

## Reading compared with another library

Random series were stored on sabre/dav and expanded by the server and by the node. Of 1,896 series with a rule, 7 differed, all with an event that lasts across a clock change. There the node follows RFC 5545, where such an event keeps its exact duration. Of 2,100 series with cancelled and moved dates, none differed. Series that combine a rule with additional dates could not be compared there, because the server ignores the rule. Instead, 3,000 series with additional dates, some of them with a length of their own or in another zone, were compared with the Python library recurring-ical-events. 12 differed. In 7, the event lasts across a clock change. In 5, the library mixed up two dates with the same local time in different zones, or two different lengths were given for the same date. Generated VTIMEZONE definitions were read back with Python's dateutil for all 418 time zones without a difference.

## Requests of the trigger

The automated batch test counts four requests for 300 changed events on a simulated server with sync and multiget support, and two for the first poll of a calendar with 3,000 events. Another test covers individual reads when the server declines multiget. Actual request counts depend on server support.

[`test/triggerModel.test.ts`](../test/triggerModel.test.ts) lets events come, change and go at random while the server refuses requests, cuts off lists or withholds single events. The trigger must never report a deletion that did not happen, and in the end it has to know exactly what is in the calendar.

## Earlier manual tests

During testing of 4.1.0-rc.1, the local n8n 2.50.11 editor ran Find Free Slots with two Radicale calendars. The [screenshot](screens/slots-result.png) shows the actual response. All six JSON workflows imported with the n8n CLI. The example IMAP and model integrations were not connected.

## Reproduce the checks

Use Node.js 22 or 24 at the repository root.

```bash
npm ci
npm run build
npm run lint:selftest
npm run lint
npm run format:check
npm test
npm run smoke:dryrun
npm run check:package
(cd editor-regression && npm ci && npm test)
```

Run `npm test` with another `TZ`, such as `TZ=America/New_York npm test`, to repeat the unit tests as if n8n ran in that time zone.

For Radicale, install `radicale==3.9.3` in an isolated Python environment and run `bash scripts/radicale.sh`. Port 5232 must be free. `N8N_BIN=<path to n8n> bash scripts/radicale.sh scripts/n8n.mjs` runs the update test, which needs the Node.js version that your n8n demands. For invitations, run `composer require --prefer-source sabre/dav:4.7.1` in an empty folder and then `bash scripts/scheduling.sh <folder>/vendor`. The local Nextcloud run used PHP 8.3 with SQLite. The [CI workflow](../.github/workflows/providers.yml) provisions a disposable Nextcloud container on port 8080 and calls `node scripts/provider.mjs --nextcloud`. All jobs also support manual dispatch.
