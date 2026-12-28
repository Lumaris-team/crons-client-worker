# crons-client-worker

Internal cron and maintenance worker for Lumaris. It has no public URL and is reached through Cloudflare Cron Triggers and service bindings.

## Triggers

| Schedule | Job |
| --- | --- |
| `0 0 * * *` | Purge expired items from the trash |
| `0 * * * *` | Purge completed tasks and run security notifications |
| `0 2 * * *` | Trigger `update-client-account` |

ÉcoleDirecte sync runs when the site or app imports filtered feeds. This worker does not poll ÉcoleDirecte and no longer owns its D1 tables. The ED mirror worker sends push notifications through the internal `notify` route after a successful device import.

## Maintenance

The hourly task purge removes tasks and events whose reminder date is more than seven days old. Recurring definitions are preserved. The midnight trash purge removes entries older than thirty days.

At 02:00 the worker POSTs the updater's internal trigger and waits for the full
deployment report. The scheduled handler returns its promise directly, so the
job uses the Cron Trigger's 15-minute window instead of a 30-second
`waitUntil` continuation.

## Bindings

| Binding | Type | Target |
| --- | --- | --- |
| `UPDATER` | service | `update-client-account` |
| `AI_CLIENT` | service | `ai-client-worker` |
| `TIMETABLE` | D1 | `timetable` |
| `SUBJECTS_DATA` | D1 | `subjects_data` |
| `settings` | D1 | `settings` |

D1 IDs are resolved for the target account by `update-client-account` at deployment time.

## Manual runs

Through an internal service binding, the `/run` route accepts `purge`, `trash`, `notify`, `ai-models`, `security`, `update` or `all`. Retired `grades` and `homeworks` polling jobs return `404` and cannot call ÉcoleDirecte.
