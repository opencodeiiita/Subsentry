# Renewal alerts

Run the job from the server directory after configuring `MONGO_URI`:

```sh
node src/jobs/renewalAlertJob.js
```

Run it periodically using your scheduler. The job evaluates enabled, persisted
rules against active subscriptions from the start of the current UTC day
through the end of the day `daysBefore` days ahead. Each renewal date and
channel has its own delivery record. Failed deliveries are retried on later
runs up to three attempts. The CLI exits nonzero when a delivery or query fails.

In-app notifications are available through `GET /api/alerts/notifications`.
Use `PATCH /api/alerts/notifications/:id/read` to mark one as read.
Both endpoints require a valid bearer token. The feed accepts
`unreadOnly=true` and a `limit` from 1 to 100.

Email delivery uses a verified primary Clerk email address. Configure
`CLERK_SECRET_KEY`, `RESEND_API_KEY`, and `NOTIFICATION_FROM_EMAIL` with a
sender verified by Resend. In development or test, missing email provider
configuration uses a no-send mock. Production reports missing configuration
as a failed delivery. A custom transport can be supplied to
`runRenewalAlertJob` for other providers.

The unique index and atomic claims prevent concurrent deliveries of the same
record. Expired claims can be retried. Resend retains idempotency keys for
24 hours, so a crash after provider acceptance and a retry beyond that window
can still require manual reconciliation. A final expired claim is recorded
as having an unknown outcome.
