# Scheduled session health (PANT-3195, #603)

Use the scheduler's ten-minute keepalive and per-source backoff. Preserve the three existing refresh checks. Other catalogue sessions get an unattended, read-only snapshot check. Never attach to the desktop. Skip disabled sources and absent vault entries. An inbox-only vault entry needs no scan configuration.

Require an allowed HTTPS destination and positive signed-in evidence. A public landing page alone proves nothing. Treat verification walls separately from rejected logins. Keep only the latest status and timestamp per platform. Never persist page text, errors or cookie values in health records.

Set source settings.sessionWarningDays (default 7, zero disables advance warning) or GIGRADAR_SESSION_WARNING_DAYS for the scheduler and dashboard. Set settings.sessionExpiryCookieNames to the site's authentication cookies to include their deadlines alongside vault expiry. Unrelated cookies must not trigger renewal.

Verify with fixture pages, isolated storage and simulated failures. Check dashboard, issues and daily brief recovery links. Guided capture requires an explicit owner click.
