# Durable reservation acceptance

## Confirming trial receipts in the official LINE chat

The reservation and waitlist forms save once under the original request ID. The
close button appears only after a signed LINE message for the same venue, person
and receipt number reaches the Worker. An SDK success alone does not confirm it.
If sending stalls or permission is denied, the applicant can open the selected
venue's official chat with a prefilled receipt and tap Send. They can also copy
the detailed receipt. The link contains no child names, referrals or notes. On
reopening, the same browser can recover an outstanding receipt for seven days
using the stored request ID, after verifying the LINE identity on the server.

After the booking syncs, the outbox links the first confirmed LINE message ID
to column AJ in the existing intake sheet through the GAS receipt handler.
At the five-minute deadline, the booking's durable alarm asks the intake GAS to
email the designated operations mailbox. The subject starts with
`【要確認】体験申込みのLINE控えが5分未着`. It includes the venue, time, receipt number
and intake-sheet link. GAS acknowledges accepted mail under the same receipt on retries.
An on-time chat cancels the alert. A late receipt still links to the booking;
the email reports its status at the deadline. Delivery can be delayed by GAS or mail service outages.
The hourly GitHub health workflow also reports the incident for 24 hours. Open the
14_LINE体験受付 tab and check recent form rows with empty AJ against the venue's chat.
Never submit another booking to repair a missing receipt. This monitor starts
with new bookings. The signed webhook confirms receipt by the official account;
the staff phone's notification and read status are separate.

The reservation outbox stores each authenticated reservation and its retry alarm
in one SQLite Durable Object transaction. It acknowledges only after commit.
Every GAS attempt carries the original `reservation_form` payload and request ID;
the GAS receiver's existing request-ID deduplication handles a lost response.
Only explicit `{ok:true}` removes the temporary personal-data copy. A receipt/hash
tombstone remains so a retry cannot create another reservation.

The next alarm is committed before calling GAS. Failed attempts back off from
30 seconds to one hour, without discarding an accepted reservation. The Worker
logs `reservation_sync_retry` and `reservation_synced` with only receipt ID,
route and attempt count. Investigate repeated failures in Workers Logs; retain
the Durable Object export and alarm handler in every deployment until pending
reservations are synced. Do not delete the namespace or roll back to a version
which lacks this class. Fixing the forwarding configuration/backend allows the
persisted alarm to recover without the reservation holder repeating the form.

If GAS still fails on an attempt at least five minutes after acceptance, the
outbox stores the time of that incident in the fixed diagnostic object. It stores
no booking identifiers there. `GET /health/reservation-delivery` returns HTTP 503
for two hours after the latest overdue failure, even if a later retry succeeds.
This lets the hourly Production health monitor report an incident that recovered
between checks. Look for `reservation_sync_retry` and `reservation_synced` in
Workers Logs to confirm delivery or recovery. The monitor reads the marker only.
It does not submit a test reservation or check the sheet before a real attempt.
Deploy the Worker endpoint before enabling this check on the default branch.

The foundation release was deployed before switching the reservation handler.
To check the infrastructure, POST `/health/reservation-storage`, then GET it after the
alarm runs. This uses one fixed synthetic marker, never GAS or LINE. A `synced`
marker proves durable storage and scheduled execution in production, without
creating a real reservation. This endpoint exposes no booking data.

The active reservation handler verifies a route-bound signed LINE session and
the signed daily availability policy, then commits to the outbox. The browser
prepares the LINE session while the person types. The session expires within
15 minutes and never later than the verified LINE ID token; it stays in memory
only. The reservation POST persists neither tokens nor session/policy proofs.
Legacy HTML still verifies LINE directly, with a six-second bounded request.

Successful acceptance immediately shows the receipt number while the chat delivery is pending.
The LINE chat copy is independent. Its receipt number allows the signed LINE
webhook handler to recognize a copy of an already accepted reservation, avoiding
an intake race while GAS is still syncing. Only known receipts from the matching
LINE user and venue are filtered; normal chat and older messages are forwarded.

Recovery: `reservation_sync_retry` includes the Durable Object ID for locating
its storage in Cloudflare's object inspector. Restore the GAS connection/backend
first, then allow its retained alarm to retry. Do not manually insert an extra
booking with a new ID. The pre-activation foundation commit is
`3ee369aaa9e1f1864ea5c693953d393f7152d821`; it preserves the class and retry handler
if the HTTP/UI changes need to be reverted. Do not roll back before that release.

Validation: `npm test` runs browser/policy regression tests and actual workerd
SQLite Durable Object tests, with all outbound requests mocked. `npm run check`
checks production bundling. Real LINE device latency is a separate measurement.
