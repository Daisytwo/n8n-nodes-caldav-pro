# Testing 4.2.4

The provider suite now also checks invitation preview, rejected approval, dry runs for creation and deletion, confirmed readback, duplicate handling, update, cancellation and suppression of stale replays. The [provider workflow](../.github/workflows/providers.yml) runs these checks on Radicale and Nextcloud. See the run for the specific commit for results.

The [IMAP AI integration suite](https://github.com/Daisytwo/n8n-nodes-imap-ai/blob/main/scripts/caldav.mjs) uses a local GreenMail mailbox and a separate Radicale store. It checks approvals with simulated decisions. No external accounts are required.

## Provider tests for 4.2.4

The provider test runs the compiled node and trigger with an n8n context adapter and real HTTP requests. It creates two uniquely named calendars on a disposable loopback instance, then removes only those collections. It does not use a production account.

| Operation | Radicale 3.9.3 | Nextcloud 32.0.15 |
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

The automated batch test counts four requests for 300 changed events on a simulated server with sync and multiget support. A second test covers individual reads when the server declines multiget. Actual request counts depend on server support.

During testing of 4.1.0-rc.1, the local n8n 2.50.11 editor ran Find Free Slots with two Radicale calendars. The [screenshot](screens/slots-result.png) shows the actual response. All six JSON workflows imported with the n8n CLI. The example IMAP and model integrations were not connected. RSVP is covered with an attendee fixture. No invitation or reply email was sent. The 4.2.4 provider tests cover Radicale and Nextcloud.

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

For Radicale, install `radicale==3.9.3` in an isolated Python environment and run `bash scripts/radicale.sh`. Port 5232 must be free. The local Nextcloud run used PHP 8.4 with SQLite. The [CI workflow](../.github/workflows/providers.yml) provisions a disposable Nextcloud container on port 8080 and calls `node scripts/provider.mjs --nextcloud`. The two jobs also support manual dispatch.
