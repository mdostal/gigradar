# GigRadar by its own local name (PANT-4783)

Contract: `docs/local-names.md` in mdostal/vulcan. First adopter: Sosia.

## Design

1. **Library.** `vendor/local-names/` is an unchanged copy of Vulcan's
   `lib/local-names` (no dependencies). A test pins its checksums. GigRadar
   writes no front door of its own.
2. **One start.** `server/start.mjs` replaces `next dev` and `next start` in
   npm, systemd, Electron and the packaged app. Order: listen on 127.0.0.1
   with the Host check on, prepare Next, take the name, make sure the front
   door runs, print the addresses. It is plain JavaScript because the
   packaged app has no tsx.
3. **Host check first.** The start owns the HTTP server. Next gets requests
   and upgrades only after the check. Next is given a dummy server so it
   cannot attach its own upgrade listener.
4. **Health.** `/healthz` is answered by the start itself, only after Next is
   ready, so a slow first compile in dev is not read as a dead app.
5. **Ready line.** The start prints `GIGRADAR_READY {json}`. Desktop shells
   read it instead of choosing a port and probing it.
6. **Saved state.** `local-address.json` in the install's data directory:
   the name, the running servers, the old port and when its redirect ends.
7. **Fixed port on purpose.** `PORT`, `--port`, `GIGRADAR_PORT`.
   `GIGRADAR_DASHBOARD_PORT` names the *old* port of a systemd install.
8. **Moving over.** First start with data but no saved name: redirect
   listener on the old port for 30 days (307, `no-store`, path and query
   kept, Host checked).
9. **Google sign-in.** Web-application clients are registered with the exact
   old address. A moved install keeps that redirect URI and opens the old
   port only while a sign-in is pending, once the 30 days are over. New
   installs use a "Desktop app" client, which takes any loopback port.
10. **Front door.** Started through a small helper with a clean environment,
    so it gets neither secrets nor the desktop app's parent-liveness guard.

## Not in scope

No HTTPS, no other device, no port 80 set-up (Vulcan's one-time installer).
