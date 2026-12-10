# PlaylistSyncer

An open-source service that allows users to sync their playlists among multiple music providers. All sync features are free; optional PRO payments help support the service.

- Two-way sync: changes made to a playlist on one service will also update the playlist on the other service.
- One-way sync: one provider acts as the master, and the playlist on the other provider is a mirror of the master.
- Full sync: all playlists from one provider are synced to the other provider.
- Automatic sync: background jobs will sync the playlists automatically every few hours / days, depending on settings.
  Supported providers: Spotify, YouTube Music, TIDAL, SoundCloud, Apple Music, and Last.fm.

## Stack

- TypeScript + Nuxt 4 running on Bun
- MongoDB-compatible database
- Platform agnostic, should run anywhere using Docker or PM2

## Architecture and persistence

MongoDB-compatible database hold:

- users and their notification preferences
- encrypted provider credentials and provider account identities
- opaque sessions and short-lived OAuth transactions
- synchronization tasks, account-level playlist mappings, leases, and next-run times
- playlist baselines and synchronization run history

Indexes enforce unique users, provider identities, sessions, OAuth states, and snapshots. TTL indexes remove sessions, OAuth transactions, and search misses when `expiresAt` passes, and sync runs after 180 days. The `sync-cleanup` job deletes sync runs sooner (after 3 months by default), deletes those same expired documents on its schedule, and removes inactive accounts without sync tasks, see [Scheduled jobs](#scheduled-jobs). When the database user cannot create TTL indexes, that job is what removes the expired documents.

## Synchronization Steps

### Two-way sync

- A change made on only one side is propagated to the other.
- The same change made on both sides is accepted.
- Contradictory changes preserve the larger occurrence count, are recorded as conflicts, and flag the task with `needs_attention`.
- Duplicate track occurrences are counted and preserved where the provider permits them.
- Tracks that cannot be matched in the other provider's catalog are skipped. In this case, users can use the frontend to find and match the track manually.
- Tasks store a snapshot alias between the unmatched song and manually selected tracks, so later syncs keep both copies instead of removing the manual choice.

### One-way sync

- The first selected playlist is always master. Sync tasks will mirror changes made to the second playlist.
- Tracks added or removed from the second playlist are never synced back to the master, and might be overwritten.
- If the source playlist is deleted, the failed run can restore it once by copying the target playlist back. That restore does not change the task's usual direction.

### Full sync

- If the user selects `ALL Playlists` as the source, a full sync will consider the first provider the master and the second provider the mirror.
- Each source playlist is matched to its durable destination mapping, then by an unclaimed playlist with the same name, or created as a new playlist if it doesn't exist.
- When a previously mapped source playlist disappears, its destination and mapping are retained. That destination is not reused for another source playlist with the same name, and synchronization resumes if the original source returns.
- Every execution acquires a database lease and records additions, removals, conflicts, skipped tracks, and failures. A single playlist starts with 15 minutes. A full sync starts with 15 minutes plus 5 minutes for each additional playlist. While the run is still working, the lease is extended by 5 minutes at a time. This prevents overlapping manual and scheduled runs of the same task.

## Access and scheduling

Every account has unlimited playlist-pair and whole-account tasks, scheduled every 720 minutes (12 hours) by default, with no manual-run cooldown. All users can browse the most recent 50 runs and their added, removed, and unmatched tracks. An optional weekly email lists playlists and tracks added or removed, and is sent only when there were changes. Provider rate limits and protections against overlapping playlist writers still apply.

## Authentication and security

### Independent admin website

The `admin/` directory is a separate Nuxt application with its own routes, Google authentication, build output and container. It is not a page or layer of the consumer website. The consumer Nuxt configuration ignores it and the consumer Docker build context excludes it. No admin service is added to the consumer PM2 or Compose deployment.

After the normal root dependency installation, run `bun run admin:dev` to serve only the admin at `http://localhost:3009`, or `make admin` to also start Cloudflare Tunnel. For the user website at `http://localhost:3007`, `bun run dev` starts only the website, while `make dev` also starts Cloudflare Tunnel. The Make targets stop both processes when either exits or you press Ctrl+C. Run `bun run admin:typecheck` and `bun run admin:build` independently of consumer checks/builds. `HOST=127.0.0.1 PORT=3009 bun run admin:start` serves the compiled admin. The root commands use the existing Bun/Infisical preload and root environment settings.

Admin settings are server-only:

| Variable                        | Description                                                                         | Default                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `PLS_admin_url`                 | Exact external origin; HTTPS is required in production                              | `http://localhost:3009` in development; empty in production (required) |
| `PLS_admin_google_clientId`     | Google OAuth web client ID for staff login                                          | Unset                                                                  |
| `PLS_admin_google_clientSecret` | Corresponding Google client secret                                                  | Unset                                                                  |
| `PLS_admin_allowedEmails`       | Comma-separated verified Google email addresses permitted to administer the service | Empty; nobody allowed                                                  |
| `PLS_admin_sessionHours`        | Absolute session lifetime, from 1 to 24 hours                                       | `8`                                                                    |

Set `PLS_admin_url` and `PLS_admin_allowedEmails` in production (for example `PLS_admin_allowedEmails=admin@example.com`). Create a Google OAuth **Web application** client, enable the `openid email profile` scopes, and register these exact authorized redirect URIs for the relevant environments:

- `http://localhost:3009/api/auth/callback`

Staff login is independent from consumer music-provider accounts. Admin sessions are opaque database-backed, host-only HTTP-only cookies; production cookies use the `__Host-` prefix. Every protected request rechecks the configured email allowlist. Mutation requests must carry the exact configured admin origin. Keep Google MFA enabled on staff accounts; an identity-aware proxy can add another access boundary.

Use **Settings** to edit consumer provider credentials, SMTP, rate limits, and other application settings. Configure the admin, website, and jobs worker to read the same Infisical project, environment, and path. The admin identity also needs permission to create and update secrets there. The editor writes only changed settings to Infisical, not to MongoDB. The admin still uses MongoDB for sessions and audit records.

Environment variables override Infisical values. Secret references are not expanded; use literal values or import secrets under their intended setting names. To fall back to the settings.json default, remove both the unprefixed and any `PLS_`-prefixed setting in Infisical (including any imported value). **Clear value** stores an empty value for a secret instead. Existing secrets are never returned to the browser, and the admin audit records which settings changed without recording their values. The website and jobs worker read Infisical only at startup, so restart them to apply saved changes. Update provider redirect registrations separately when changing the public site origin or provider applications.

MongoDB connection settings, the token encryption key, session and scheduler secrets, and admin sign-in settings remain deployment-only.

Build a **separate** image from the repository root with `docker build -f admin/Dockerfile -t playlistsyncer-admin .`. Its Dockerfile-specific ignore file includes admin sources while excluding local credentials and generated files. The independent Admin CI workflow validates the admin and publishes `ghcr.io/<owner>/<repository>-admin` on relevant master pushes. Admin-only source changes do not trigger the consumer CI/image workflow; shared server/domain changes trigger both. Supply the shared MongoDB and admin settings to this service. An Infisical machine identity can supply these settings just as it does for the consumer service.

Route the admin service's port 3009 behind an HTTPS reverse proxy. Preserve the external origin and the `Origin` header; do not route admin APIs through the consumer hostname. The image does not run the consumer site or scheduler. Admin code/configuration changes should trigger the admin build pipeline; shared server/domain changes should validate both apps. Configuring DNS and creating Google credentials remain explicit operational steps. The Admin CI workflow can redeploy the published image through Dokploy, see [Auto-deploy to Dokploy](#auto-deploy-to-dokploy).

Capabilities and semantics:

- User edits cover display name, confirmed email and weekly-summary preference. Changing confirmed email is a privileged verification override: pending confirmation tokens are cleared and existing consumer sessions are revoked. Weekly summaries require a confirmed email.
- Task edits cover status, direction and next-run time. Running tasks cannot be changed. Cancellation pauses future runs, retains configuration/history and can later be reversed by activating the task. It does not abort an in-flight provider write. Playlist identities cannot be replaced in place. Direction edits maintain playlist writer claims.
- Users and sync tasks can be deleted from the admin. User deletion reuses the consumer account-deletion logic, removing tasks, runs, snapshots, provider accounts and sessions; it is blocked while a task is running. Task deletion permanently removes the task's run history and snapshots, unlike cancellation, which retains them. Both deletions are recorded in `adminAudit`.
- Statistics cover users, tasks, provider connections, tracked playlists, and operational health. Provider totals count distinct connected users. Playlist totals count distinct account/playlist pairs referenced by tasks and full-sync mappings, not all playlists in users' libraries. Run health uses retained run history from the last 24 hours.
- Email counters begin with the first instrumented send and count SMTP-accepted messages and failed attempts, not guaranteed inbox delivery. Historical sends cannot be reconstructed. Metrics storage failures are logged and do not cause a successfully sent email to be retried.
- The `adminAudit` collection records the staff actor, target, intent and completion status of mutations. A failed or pending record may require reconciliation after a provider or database interruption. Protect this collection and the admin database credentials as privileged operational data.

### Consumer authentication

The service has no manual registration process. Instead, users are registered as soon as they login with an account from any of the available music providers. If the provider does not share a verified email, the user is signed in and sent to the account page to enter (and then confirm) an email address.

An already authenticated user may explicitly link another provider account, but only one account per provider. Sessions are opaque, server-stored, and delivered in secure HTTP-only cookies.

## Rate limits

The music providers have strict rate limits, and these are set via environment variables per provider.

Provider API requests retry rate limits up to 5 times and honor cooldowns up to 5 minutes; longer cooldowns fail with 429 instead of queueing. The limiter is in memory for each process. The website and the jobs process do not share it, so running both, or more than one instance of either, might trigger 429 more often.

## Logging

Development logging output is timestamped and includes `INFO`, `WARN`, or `ERROR` plus a component name / reference such as `OAuth.finish` or `Sync.run`.

Secrets will be masked automatically, except for `DEBUG` which might contain the full response or request trail.

## Settings

Settings are loaded with SetMeUp. `settings.json` holds the production defaults (no credentials or other secrets), and `settings.development.json` only the overrides for local development; `settings.<NODE_ENV>.json` is loaded over `settings.json`. Any setting can be overridden by an environment variable named `PLS_` plus its path in `settings.json`, with `_` between levels: `smtp.password` is `PLS_smtp_password`, `admin.google.clientId` is `PLS_admin_google_clientId`. Infisical secrets use the same path, with or without the prefix (`smtp_password` or `PLS_smtp_password`); when both exist, the unprefixed secret wins. Precedence: environment variables, then Infisical, then the settings files. An empty variable is ignored, so the settings files keep providing that default. List settings take comma-separated values in a variable. `CLOUDFLARE_API_TOKEN` is the one shared variable without the prefix.

## Environment variables

| Variable                              | Description                                                                                                                                 | Default when unset                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `NODE_ENV`                            | Runtime mode; production enables secure cookies and production logging.                                                                     | `development` locally; PM2 sets `production`                                        |
| `HOST`                                | Address the production HTTP server binds to.                                                                                                | `localhost` in dev; PM2 sets `0.0.0.0` for the website                              |
| `PORT`                                | Port the production HTTP server listens on.                                                                                                 | `3007`                                                                              |
| `PLS_jobs_port`                       | Port the separate scheduled-jobs HTTP server listens on.                                                                                    | `3008`                                                                              |
| `NITRO_BUN_IDLE_TIMEOUT`              | Seconds the website keeps an idle request open (Bun's maximum is 255).                                                                      | Bun's 10 s; PM2 sets `255` for the website                                          |
| `NITRO_PRESET`                        | Nuxt build output target.                                                                                                                   | `bun` (also set by the build script)                                                |
| `PLS_app_url`                         | Base app URL including http(s); used for OAuth callbacks and origin checks. Production requires a public `https` origin.                    | `http://localhost:3007` in development; `https://playlistsyncer.com/` in production |
| `PLS_app_name`                        | Public application name.                                                                                                                    | `PlaylistSyncer`                                                                    |
| `PLS_app_devtools`                    | Enable Nuxt DevTools only when set to `true`.                                                                                               | `false`                                                                             |
| `PLS_app_supportEmail`                | Public support address.                                                                                                                     | `info@playlistsyncer.com`                                                           |
| `PLS_ragpulse_projectId`              | RAGPulse project embedded on the Help page.                                                                                                 | `HsQFz1qqaJtB0P1G`                                                                  |
| `PLS_ragpulse_url`                    | RAGPulse chat origin, without a path; also added to CSP `frame-src` when a project is configured.                                           | `https://chat.ragpulse.dev`                                                         |
| `PLS_logging_json`                    | Emit JSON severity logs instead of plain text                                                                                               | `false`; PM2 sets `true` for the website                                            |
| `PLS_app_shutdownTimeoutSeconds`      | Seconds a stopping process waits for its in-flight sync runs before marking them failed; keep it below PM2's kill grace period.             | `8`                                                                                 |
| `PLS_app_safeMode`                    | Block writes to music providers and log the intended changes.                                                                               | `false`                                                                             |
| `PLS_security_sessionSecret`          | Secret used for server-side session and email-confirmation tokens.                                                                          | Unset; required for sessions and for a production website start                     |
| `PLS_security_tokenEncryptionKey`     | Key material for encrypting provider tokens and OAuth verifiers.                                                                            | Unset; required for OAuth and for a production start                                |
| `PLS_security_schedulerSecret`        | Bearer secret protecting scheduled job endpoints.                                                                                           | Unset; required for jobs and for a production jobs start                            |
| `PLS_mongodb_uri`                     | MongoDB connection URI.                                                                                                                     | Unset                                                                               |
| `PLS_mongodb_database`                | Database name within MongoDB.                                                                                                               | `playlistsyncer`                                                                    |
| `PLS_smtp_host`                       | SMTP server for confirmation and summary emails.                                                                                            | `smtp.mx.cloudflare.net`                                                            |
| `PLS_smtp_port`                       | SMTP server port (465 uses implicit TLS; other ports require STARTTLS).                                                                     | `465`                                                                               |
| `PLS_smtp_user`                       | SMTP authentication username.                                                                                                               | `api_token`                                                                         |
| `PLS_smtp_password`                   | SMTP authentication password. Falls back to `CLOUDFLARE_API_TOKEN` when host and user are the Cloudflare defaults.                          | Unset                                                                               |
| `PLS_smtp_from`                       | Sender name and address for outgoing mail.                                                                                                  | `info@playlistsyncer.com`                                                           |
| `PLS_sync_intervalMinutes`            | Minutes after a successful sync until the next automatic run is due; also controls the public cadence label. Must be a positive integer.    | `720` (12 hours)                                                                    |
| `PLS_spotify_clientId`                | Spotify Web API client ID.                                                                                                                  | Unset                                                                               |
| `PLS_spotify_clientSecret`            | Spotify Web API client secret.                                                                                                              | Unset                                                                               |
| `PLS_google_clientId`                 | Google OAuth client ID for YouTube.                                                                                                         | Unset                                                                               |
| `PLS_google_clientSecret`             | Google OAuth client secret for YouTube.                                                                                                     | Unset                                                                               |
| `PLS_tidal_clientId`                  | TIDAL OAuth client ID.                                                                                                                      | Unset                                                                               |
| `PLS_tidal_clientSecret`              | TIDAL OAuth client secret.                                                                                                                  | Unset                                                                               |
| `PLS_soundcloud_clientId`             | SoundCloud OAuth client ID.                                                                                                                 | Unset                                                                               |
| `PLS_soundcloud_clientSecret`         | SoundCloud OAuth client secret.                                                                                                             | Unset                                                                               |
| `PLS_apple_teamId`                    | Apple Developer Team ID that issues the Sign in with Apple and MusicKit tokens.                                                             | Unset                                                                               |
| `PLS_apple_clientId`                  | Sign in with Apple Services ID.                                                                                                             | Unset                                                                               |
| `PLS_apple_signinKeyId`               | Key ID of the private key with Sign in with Apple and Media Services (MusicKit) enabled.                                                    | Unset                                                                               |
| `PLS_apple_signinPrivateKey`          | Contents of that `.p8` private key; newlines may be written as `\n`.                                                                        | Unset                                                                               |
| `PLS_amazon_clientId`                 | Login with Amazon client ID.                                                                                                                | Unset                                                                               |
| `PLS_amazon_clientSecret`             | Login with Amazon client secret.                                                                                                            | Unset                                                                               |
| `PLS_amazon_musicApiBaseUrl`          | Reserved endpoint for an approved Amazon Music partner API.                                                                                 | Unset                                                                               |
| `PLS_spotify_maxRequestsPerMinute`    | Shared Spotify request pacing; `0` disables pacing.                                                                                         | `120`                                                                               |
| `PLS_youtube_maxRequestsPerMinute`    | Shared YouTube request pacing; `0` disables pacing.                                                                                         | `300`                                                                               |
| `PLS_tidal_maxRequestsPerMinute`      | Shared TIDAL request pacing; `0` disables pacing.                                                                                           | `60`                                                                                |
| `PLS_soundcloud_maxRequestsPerMinute` | Shared SoundCloud request pacing; `0` disables pacing.                                                                                      | `60`                                                                                |
| `PLS_apple_maxRequestsPerMinute`      | Shared Apple Music request pacing; `0` disables pacing.                                                                                     | `120`                                                                               |
| `PLS_amazon_maxRequestsPerMinute`     | Shared Amazon request pacing; `0` disables pacing.                                                                                          | `60`                                                                                |
| `PLS_users_providerRequestsPerMinute` | Requests one user can make per minute, counted separately on each web process, to routes that call music providers; `0` disables the limit. | `30`                                                                                |

## Setup guide

Some of the environment variables are optional, and will dictate which features are enabled or disabled in the service.

- Changing `PLS_security_tokenEncryptionKey` after deployment makes previously encrypted OAuth tokens and credentials unreadable; keep the key stable.
- Cloudflare SMTP is the default (`smtp.mx.cloudflare.net`, user `api_token`, port 465). To send emails, set `CLOUDFLARE_API_TOKEN` (or `PLS_smtp_password`); the sender (`PLS_smtp_from`, default `info@playlistsyncer.com`), host, port, and user can be overridden. `CLOUDFLARE_API_TOKEN` is used only while host and user stay the Cloudflare defaults and `PLS_smtp_password` is unset, so it is never sent to another relay.
- When SMTP is not configured, confirmation emails are skipped. In non-production the account page can expose a development confirmation link.
- Provider API rate limits are configured individually, set to `0` to disable:
    - `PLS_spotify_maxRequestsPerMinute` (default 120)
    - `PLS_youtube_maxRequestsPerMinute` (default 300)
    - `PLS_tidal_maxRequestsPerMinute` (default 60)
    - `PLS_soundcloud_maxRequestsPerMinute` (default 60)
    - `PLS_apple_maxRequestsPerMinute` (default 120)
    - `PLS_amazon_maxRequestsPerMinute` (default 60)
- `PLS_users_providerRequestsPerMinute` (default 40) caps how often one user can load playlists, request match suggestions, or start syncs, so a single account cannot use up the shared provider limits. Each user can also request at most 5 confirmation emails per hour. Both caps are counted in memory on each web process, so another process keeps its own count.

### Spotify

Set `PLS_spotify_clientId` and `PLS_spotify_clientSecret` to the credentials of one Spotify Web API app. Register this exact redirect URI:

```text
${PLS_app_url}/api/auth/spotify/callback
```

If upgrading from a credential pool, use its first app to keep existing authorizations for that app working. Listeners who authorized a different app must sign in with Spotify again (or link it from Account if signed in with a different provider).

Scopes requested: `user-read-email`, `playlist-read-private`, `playlist-read-collaborative`, `playlist-modify-private`, and `playlist-modify-public`. Current Spotify policy may require Premium and development-mode user allowlisting during testing.

### Google / YouTube Music

Enable YouTube Data API v3, configure the OAuth consent screen, create a Web application OAuth client, and supply `PLS_google_clientId` and `PLS_google_clientSecret`.

Register this redirect URI exactly:

```text
${PLS_app_url}/api/auth/youtube/callback
```

Scopes requested: `openid`, `email`, `profile`, and `https://www.googleapis.com/auth/youtube`. Add test users while the consent screen is in testing mode.

### TIDAL

Create a TIDAL Developer Platform app and supply `PLS_tidal_clientId` and `PLS_tidal_clientSecret`.

Register this redirect URI exactly:

```text
${PLS_app_url}/api/auth/tidal/callback
```

Scopes requested: `user.read`, `playlists.read`, `playlists.write`, and `search.read`.

### SoundCloud

Create a SoundCloud app and supply `PLS_soundcloud_clientId` and `PLS_soundcloud_clientSecret`. SoundCloud currently requires an Artist Pro account to register an application. PlaylistSyncer does not ship with SoundCloud credentials.

Register this redirect URI exactly:

```text
${PLS_app_url}/api/auth/soundcloud/callback
```

SoundCloud's authorization-code flow does not use OAuth scopes. The app sends PKCE (`S256`) and exchanges the code with the client id, client secret, and code verifier. `/me` does not include an email address, so a first login continues on the account page until an email is added and confirmed.

Created playlists are private. SoundCloud updates playlist membership by replacing the full track list (track URNs), not by adding or removing individual items. Replacements of one playlist run one at a time in this process. A queued removal still deletes the track from the earlier read after another write changes its position, and only as many copies as that read asked to remove. A replacement is refused when an entry has no track URN so that entry is not deleted. Tracks that SoundCloud rejects with `422` cannot be added. SoundCloud does not publish an aggregate request cap for these playlist calls; `PLS_soundcloud_maxRequestsPerMinute` still paces this app (default 60). Their published limit applies to play streams, which PlaylistSyncer does not request.

### Last.fm

Register a [Last.fm API account](https://www.last.fm/api/account/create) with the callback `https://playlistsyncer.com/api/auth/lastfm/callback` (replace the origin with your public `PLS_app_url`). Set `PLS_lastfm_apiKey` and `PLS_lastfm_sharedSecret`, or use the equivalent fields in Admin or Infisical (`lastfm_apiKey` and `lastfm_sharedSecret`, with optional `PLS_` prefixes). Last.fm does not supply an email address, so new users confirm one under Account. Revoking access in Last.fm requires reconnecting the account here.

Last.fm exposes one virtual playlist called **Loved Tracks**. It supports adding and removing tracks (love and unlove) but not creating, renaming, deleting, or reordering playlists. It can be the source of a full-account sync, but not the destination. In a playlist sync, use one-way or two-way sync with the existing Loved Tracks playlist. A one-way sync into Last.fm replaces existing loves with the matched source tracks. Matching uses artist and title; loved tracks are stored once per song. In two-way sync, removing one of several copies on the other service does not unlove the song while another copy remains.

`PLS_lastfm_maxRequestsPerMinute` sets shared request pacing (default `60`; `0` disables pacing). Last.fm asks commercial users to [contact them about API use](https://www.last.fm/api/intro).

### Apple Music

Apple Music needs an Apple Developer Program membership. Login uses Sign in with Apple, and playlist access uses a MusicKit user token that the browser obtains with MusicKit JS. In the Apple Developer portal:

1. Create an App ID with **Sign in with Apple** enabled, then a **Services ID** for the website. Its identifier is `PLS_apple_clientId`.
2. Configure the Services ID for Sign in with Apple: add the domain of `PLS_app_url` and register this return URL exactly:

```text
${PLS_app_url}/api/auth/apple/callback
```

3. Create a **Media ID** with **MusicKit** enabled.
4. Create one private key. Enable **Sign in with Apple** and associate the primary App ID, and enable **Media Services** (MusicKit) and associate the Media ID. Apple's key form takes the services that key may sign for, so one `.p8` covers both.
5. Supply `PLS_apple_teamId`, `PLS_apple_clientId`, `PLS_apple_signinKeyId`, and `PLS_apple_signinPrivateKey`. Apple Music stays hidden until these are set.

Sign in with Apple requests the `name` and `email` scopes with `response_mode=form_post`, so Apple posts the callback. That POST only forwards the code to the same URL as a GET, where the usual OAuth checks run. Apple documents no PKCE for websites, so the PKCE challenge is sent as the OpenID `nonce` and checked in the returned ID token. Apple sends the user's name only on the first authorization; later logins keep the stored name.

Those scopes do not include Apple Music, and the token response does not include a Music User Token. Login with Apple opens MusicKit's window in that same click, then continues through Sign in with Apple. When sign-in returns and the account has no music user token, the account page continues into MusicKit in the window the click already opened. The user confirms library access there, and the music user token is stored encrypted together with the account's storefront. If that window did not stay open, **Authorize** on the account page asks again. The same control is used when Apple later rejects a token. The browser receives a developer token restricted to the `PLS_app_url` origin. Apple music user tokens cannot be refreshed by the server. Reading a library requires an active Apple Music subscription.

Limitations of the Apple Music API:

- Apps can create playlists and add songs, but cannot remove songs, rename playlists, or delete playlists.
- A one-way sync to Apple Music does not clear the target playlist. Existing songs are paired with the master, and songs removed from the master stay in Apple Music.
- In a two-way sync, songs removed on the other side stay in Apple Music. They are stored on both sides of the snapshot, so they are not copied back on the next run. Removals made in Apple Music are synchronized to the other side as usual.
- Created playlists are private. Only songs are synchronized; music videos in a playlist are ignored.
- Library playlists report no track count, so the playlist pickers omit it.

Apple does not publish a request cap; `PLS_apple_maxRequestsPerMinute` paces this app (default 120).

### Amazon

**Amazon Music is currently not approving new integrations via the API, so this has NOT been tested with PlaylistSyncer yet!**

Supply Login with Amazon values in `PLS_amazon_clientId` and `PLS_amazon_clientSecret`, with this exact return URL:

```text
${PLS_app_url}/api/auth/amazon/callback
```

## Running locally

Prerequisites: Bun 1.4+, optionally Docker Compose for a local MongoDB container, and the provider credentials described below.

```bash
cp .env.example .env
docker compose up -d mongodb
bun install --frozen-lockfile
bun run dev
```

Start the scheduled-jobs process in a second terminal. It listens on `PLS_jobs_port` (`3008` by default) and is not part of the website process:

```bash
bun run jobs
```

Open the origin configured in `PLS_app_url` (`http://localhost:3007` by default). The app can render public pages without credentials; authentication and playlist APIs require their respective environment values.

Please note that `nuxt dev` does not run a persistent TypeScript checker and has the DevTools disabled to minimize memory usage. Use `bun run typecheck` or `bun run check`, and the `PLS_app_devtools=true` env variable setting if you want to enable those. Local MongoDB is started with a 256MB WiredTiger cache, also to minimize memory usage.

Run checks:

```bash
bun run check
bun run format:check
bun run build
```

## Running in production

Prerequisites: Bun 1.4+ on the host, and a managed MongoDB (or MongoDB-compatible) database deployed, and the secrets from `.env.example`.

### Docker

**Image file: `ghcr.io/ramadasnet/playlistsyncer:latest`**

The `Dockerfile` builds one image for both processes. It sets `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=3007` and `NITRO_BUN_IDLE_TIMEOUT=255`. The default command starts the website and the jobs process in one container with `pm2-runtime` and `ecosystem.config.cjs`; PM2 restarts either process if it crashes. To run them in separate containers instead, override the command with `bun run start` (website) or `bun run jobs` (jobs).

On the server, copy `.env.example` to `.env` and fill in production values (`PLS_app_url` must be a public `https` origin). Docker reads `.env` literally, so do not put quotes around values.

When deploying it standalone, make sure to set `PLS_mongodb_uri` in `.env` to an address that the containers can reach. `localhost` in a container is the container itself, not the host.

```bash
docker build -t playlistsyncer .
docker run -d --name playlistsyncer --restart unless-stopped \
	--env-file .env -p 3007:3007 -p 127.0.0.1:3008:3008 playlistsyncer
```

Or as two containers, so each process can be restarted independently:

```bash
docker run -d --name playlistsyncer-app --restart unless-stopped \
	--env-file .env -p 3007:3007 playlistsyncer bun run start
docker run -d --name playlistsyncer-jobs --restart unless-stopped \
	--env-file .env -e PLS_jobs_port=3008 -p 127.0.0.1:3008:3008 playlistsyncer bun run jobs
```

To deploy updates manually, pull the changes, build the image again, then remove and run the containers again with the same commands. In a single container, the website and jobs process share CPU and memory limits, and a container health check on port `3007` does not cover the jobs process.

### Auto-deploy to Dokploy

On relevant pushes to `master`, the CI workflow builds and pushes the consumer image to GHCR (ignoring admin-only changes in `admin/**`, `tests/admin.test.ts`, and `.github/workflows/admin.yml`), and the Admin CI workflow builds and pushes the admin image (on changes to `admin/**`, `server/**`, `shared/**`, `package.json`, `bun.lock`, `tests/admin.test.ts`, or `.github/workflows/admin.yml`); shared changes trigger both workflows. They can then redeploy the matching applications in [Dokploy](https://dokploy.com). Configure the consumer application with the `ghcr.io/ramadasnet/playlistsyncer:latest` image and its default command (website and jobs in one container), and the admin application with the `ghcr.io/ramadasnet/playlistsyncer-admin:latest` image. Add these under Settings → Secrets and variables → Actions → Secrets:

| Secret                 | Description                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `DOKPLOY_URL`          | Base URL of your Dokploy instance, without a trailing slash                          |
| `DOKPLOY_API_KEY`      | Dokploy API key (Settings → Profile → API/CLI)                                       |
| `DOKPLOY_APP_ID`       | Dokploy `applicationId` of the consumer app (the last segment of its URL in Dokploy) |
| `DOKPLOY_ADMIN_APP_ID` | Dokploy `applicationId` of the admin app (the last segment of its URL in Dokploy)    |

The redeploy steps are skipped unless both `DOKPLOY_URL` and `DOKPLOY_API_KEY` are set; once they are, a missing app ID fails the relevant job. Both workflows can also be started manually with **Run workflow**, for example after a workflow-only change.

### Secrets from Infisical

Instead of putting every secret in `.env`, the processes can load them from Infisical when they start. Create a machine identity with Universal Auth and read access to the project environment, then set only `PLS_infisical_clientId`, `PLS_infisical_clientSecret` and `PLS_infisical_projectId` (plus `PLS_infisical_environment` if it is not `prod`) in `.env`. Store the other settings in Infisical as their path with `_` between levels, with or without the `PLS_` prefix (`smtp_password` or `PLS_smtp_password`); when both names exist, the unprefixed secret wins, so falling back to the settings.json default requires removing both names.

| Variable                     | Description                                                                                    | Default when unset                            |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `PLS_infisical_clientId`     | Infisical Universal Auth client ID; when set, startup loads the other settings from Infisical. | Unset; Infisical is not used                  |
| `PLS_infisical_clientSecret` | Infisical Universal Auth client secret.                                                        | Unset; required with `PLS_infisical_clientId` |
| `PLS_infisical_projectId`    | Infisical project ID.                                                                          | Unset; required with `PLS_infisical_clientId` |
| `PLS_infisical_environment`  | Infisical environment slug.                                                                    | `prod`                                        |
| `PLS_infisical_secretPath`   | Infisical folder path that holds the secrets.                                                  | `/`                                           |
| `PLS_infisical_siteUrl`      | Infisical instance URL, for the EU cloud or a self-hosted instance.                            | `https://app.infisical.com`                   |

The website, jobs worker, and admin use SetMeUp to load Infisical values in `server/preload.ts`. The development and start scripts and PM2 (also used by the default Docker command) pass that preload explicitly. Builds, typechecks, and tests do not contact Infisical. Environment variables, including values from `.env` or `compose.yaml`, override matching Infisical values; Infisical's connection settings must come from the deployment environment. If Infisical cannot be reached at startup, the process exits and the restart policy tries again. Values are read once at startup and not reloaded while the process runs; restart it to apply changes. Secrets are never written to disk or baked into the image.

### Docker Compose

The `compose.yaml` builds the image and runs three services: `app` (website on port `3007`), `jobs` (jobs server on `127.0.0.1:3008`) and `mongodb` (MongoDB with a persistent `mongodb-data` volume). It sets `PLS_mongodb_uri` to the `mongodb` service, so the value in `.env` is not used. The services start in order, after the health check of the earlier service passes: `mongodb`, then `jobs`, then `app`.

```bash
docker compose up -d --build
docker compose logs -f app jobs
```

Deploy updates after pulling changes with `docker compose up -d --build`. Stop everything with `docker compose down`. The MongoDB data stays in the volume.

To use a managed MongoDB instead, remove the `mongodb` service, the `PLS_mongodb_uri` overrides and the `mongodb` entries under `depends_on`, then set `PLS_mongodb_uri` in `.env`. The bundled `mongodb` service publishes port `27017` on all host interfaces without authentication. On a public server, change it to `127.0.0.1:27017:27017` or remove the `ports` entry.

`docker stop` waits 10 seconds before it kills a container, so keep `PLS_app_shutdownTimeoutSeconds` below that. Put a reverse proxy in front of port `3007` and keep port `3008` off the public internet.

### With PM2

Make sure [PM2](https://pm2.keymetrics.io/) is installed globally: `npm install -g pm2`. (The Docker image uses its own copy from `node_modules`.)

On the server, copy `.env.example` to `.env`, fill in production values (`PLS_app_url` must be a public `https` origin), then build and start both processes:

```bash
bun install --frozen-lockfile
bun run build
pm2 start ecosystem.config.cjs
pm2 save
```

`ecosystem.config.cjs` runs the website from `.output/server/index.mjs` on `PORT` (`3007` by default) and the jobs server from `server/jobs/main.ts` on `PLS_jobs_port` (`3008`). It loads `.env`, sets `NODE_ENV=production`, and applies the same defaults as the Docker image for logging and Bun idle timeouts.

Deploy updates after pulling changes:

```bash
make pm2-deploy
```

That runs `bun install --frozen-lockfile`, `bun run build`, and `pm2 reload ecosystem.config.cjs --update-env`. Use `make pm2-stop` and `make pm2-logs` to stop processes or follow logs.

Put a reverse proxy (nginx, Caddy, etc.) in front of the website port. Leave the jobs port on localhost; it serves health checks and manual job triggers.

## Subscriptions (Creem)

Set `PLS_creem_apiKey`, `PLS_creem_webhookSecret`, and `PLS_creem_proProductId` to enable yearly PRO; use the ID of your yearly recurring product. Set `PLS_creem_lifetimeProductId` to the ID of a separate one-time product to also offer lifetime PRO. Set `PLS_creem_server=test` for the sandbox or `prod` for live charges (the defaults in development and production, respectively). These settings are also available in Admin and via Infisical (for example, `creem_lifetimeProductId` or `PLS_creem_lifetimeProductId`).

Set the Creem product's **Return URL** to `https://playlistsyncer.com/account?checkout=success` (use your public `PLS_app_url` on other deployments). PlaylistSyncer also passes a success URL for each checkout it creates. Separately, register the webhook at `https://playlistsyncer.com/api/webhooks/creem` for `checkout.completed` and subscription events, and use its signing secret. Returning from checkout does not activate PRO; the signed webhook does.

Confirmed-email users can purchase PRO from **Account**. Lifetime PRO is granted once and does not expire when a yearly subscription ends. Buying lifetime PRO does not cancel an existing subscription; users can cancel it under **Manage billing**. One checkout can be open at a time; finish it or wait for it to expire before choosing another plan. Lifetime PRO accounts are not deleted for inactivity, but users can still delete their own account once open checkouts and subscriptions are resolved. Both plans are optional and do not gate sync features.

## Scheduled jobs

The `subscription-sync` job reconciles subscription status and payment dates daily at 04:30 UTC. It skips reconciliation when Creem is not configured.

Scheduled work runs inside the jobs process (`bun run jobs`), not in the website process. On startup that process reads `jobs.json` from the project root and runs each entry on its own UTC cron schedule. The same jobs stay available as authenticated HTTP endpoints, so you can still trigger one by hand.

`jobs.json` is an array. Each entry has a `name`, a `schedule`, and optional `parameters`:

| `name`                | What it runs                                                                   | Parameters                             |
| --------------------- | ------------------------------------------------------------------------------ | -------------------------------------- |
| `sync-due`            | Up to `limit` sync tasks whose `nextRunAt` is due (default 10, maximum 100)    | `limit`                                |
| `weekly-sync-summary` | Weekly playlist summaries for up to `limit` accounts (default 25, maximum 100) | `limit`                                |
| `subscription-sync`   | Reconciles Creem subscription status and payment dates                         | None                                   |
| `sync-task`           | One synchronization task                                                       | `id` (required): the task's MongoDB id |
| `sync-cleanup`        | Deletes expired documents, old sync runs, and inactive users without tasks     | See below                              |

`schedule` is a 5-field cron expression (`minute hour day month weekday`) evaluated in UTC, or one of `@hourly`, `@daily`, `@weekly`, and `@monthly`. When both day-of-month and weekday are restricted, the job runs if either matches. A job that is still running when its next tick arrives is skipped until it finishes. The committed file runs `sync-due` at the top of every hour, `weekly-sync-summary` at 15 minutes past every hour, `subscription-sync` daily at 04:30 UTC, and `sync-cleanup` every Sunday and Wednesday at 05:00 UTC.

`PLS_sync_intervalMinutes` sets how long after a successful sync that task becomes due again. The cron expression only decides how often the jobs process looks for due work. Hourly is enough for the default 720-minute interval. Weekly summaries can run hourly too: each opted-in account is due only every seven days, and a call with no changes does not send mail.

If `jobs.json` is missing, the process still serves the HTTP endpoints and does not run jobs on its own. An invalid file stops startup.

`sync-cleanup` deletes expired sessions, OAuth transactions, and search misses, and sync runs older than 180 days even when `runRetentionMonths` is longer. It only warns or deletes users who have no sync tasks. A login updates the user's `lastLoginAt` and cancels a pending deletion. Parameters:

| Parameter            | Default | What it does                                                                                   |
| -------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `runRetentionMonths` | 3       | Deletes sync runs older than this many months, never past 180 days                             |
| `warnAfterMonths`    | 12      | Emails users who have not logged in for this many months that their account will be deleted    |
| `deleteAfterMonths`  | 12      | Deletes users who have not logged in for this many months                                      |
| `deletionGraceDays`  | 30      | Minimum days between the warning email and the deletion. Users without an email are not warned |
| `limit`              | 100     | Maximum users to warn, and maximum users to delete, per call (maximum 100)                     |

### Triggering a job manually

```bash
curl -X POST "http://127.0.0.1:3008/api/jobs/sync-due" \
	-H "Authorization: Bearer $PLS_security_schedulerSecret"
```

```bash
curl -X POST "http://127.0.0.1:3008/api/jobs/weekly-sync-summary" \
	-H "Authorization: Bearer $PLS_security_schedulerSecret"
```

A single task can be run with `POST /api/jobs/sync-task/:id` and the same bearer token. MongoDB leases prevent concurrent runs of the same task. Keep `PLS_jobs_port` (`3008` by default) off the public internet.

## Runtime endpoints

Website process:

- `GET /api/health`: HTTP 200 with `status: "ok"` only when MongoDB accepts a connection check; HTTP 503 with `status: "unhealthy"` otherwise
- `POST /api/billing/checkout` and `POST /api/billing/portal`: authenticated endpoints that open hosted Creem checkout (pass `{"plan":"yearly"}` or `{"plan":"lifetime"}`; defaults to yearly) and billing management
- `POST /api/webhooks/creem`: Creem-signed subscription and lifetime payment updates

Jobs process (`PLS_jobs_port`):

- `GET /api/health`: same MongoDB connection check as the website process
- `POST /api/jobs/sync-due`: authenticated scheduled batch
- `POST /api/jobs/sync-task/:id`: authenticated run of one task
- `POST /api/jobs/weekly-sync-summary`: authenticated weekly sync summary emails
- `POST /api/jobs/sync-cleanup`: authenticated cleanup of old sync runs, other expired documents, and inactive users, with the default parameters
- `POST /api/jobs/subscription-sync`: authenticated Creem subscription reconciliation

## Deployment notes

The website listens on `0.0.0.0:$PORT` and the jobs process on `0.0.0.0:$PLS_jobs_port`. Keep secrets in `.env` on the host (or inject them through your provisioning layer); do not commit them. MongoDB (or whatever MongoDB-compatible database) should be a replica set for production resilience, configured with TLS, authentication, backups, and network access restricted to the service.

With `NODE_ENV=production`, both processes refuse to start (exit code 1) when `PLS_mongodb_uri` or `PLS_security_tokenEncryptionKey` is missing, or when `PLS_app_url` is not a public `https` origin. The website also requires `PLS_security_sessionSecret`, and the jobs process requires `PLS_security_schedulerSecret`. SMTP settings do not block startup; email delivery depends on a configured sender and credentials.

On `SIGTERM` or `SIGINT`, the website answers new requests with 503. The jobs server stops accepting new connections and stops scheduling new jobs from `jobs.json`. A client opening a new connection does not receive that 503. A request that reaches the jobs app on an already open connection does. The jobs process stops starting due tasks. Each process waits up to `PLS_app_shutdownTimeoutSeconds` for the sync runs it started, and the jobs process also waits for scheduled jobs and accepted non-sync requests, such as a weekly summary, before closing MongoDB. Tracked runs still going at the deadline are marked failed. A sync start that has not recorded its run ID by the deadline can remain running.

### Updating an existing installation

Back up the database and stop the website, admin, and jobs processes. Configure the single Spotify app as described above, then run `bun run migrate` from the new source checkout before restarting. The migration pauses tasks tied to removed browser connections, removes their obsolete accounts and authorization data, and clears old Spotify client assignments. It preserves playlists, run history, and Creem billing data. A paused browser task keeps its claim on its provider pair and on the playlists it writes, so a replacement full sync or playlist sync is refused (HTTP 409) while it exists. To replace one, delete the paused task first, then connect the provider through OAuth if available and create a new task. Deleting the task leaves its playlists on the providers but removes its run history.

If a previous release already removed local Creem records, enable the same Creem product and run `subscription-sync` to link existing subscriptions from Creem before accepting new checkouts. The job uses existing customer links, checkout metadata, or a single matching email. Review unmatched subscriptions in Creem; updating the application does not stop recurring charges.

Migrations record completion only after successful writes and can be retried. To roll back, stop all processes, restore the pre-migration database backup (including migration records), and return to the matching application version. Fresh databases do not need this migration.

If using PM2 in production: PM2's `kill_timeout` in `ecosystem.config.cjs` is 10 seconds; keep `PLS_app_shutdownTimeoutSeconds` below that.
