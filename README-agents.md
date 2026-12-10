# PlaylistSyncer — agent briefing

Syncs playlists between music providers (Spotify, YouTube Music, TIDAL, SoundCloud, Apple Music, Last.fm, Amazon). One repo ships three processes: user site, admin site, and scheduled-jobs worker.

## Stack

- TypeScript, Nuxt 4 (Nitro `bun` preset), Vue 3, Pinia, zod — Bun (CI pins 1.4.3), `bun.lock`
- MongoDB-compatible DB (`mongo:9` in compose; Atlas and Firestore-Mongo also supported)
- oauth4webapi for provider OAuth; PM2 runs production (`ecosystem.config.cjs`: `playlistsyncer` + `playlistsyncer-jobs`)
- Tests: `bun test` (`tests/`); typecheck: `nuxt typecheck` (vue-tsc); Prettier via `format`/`format:check`
- `admin/` — separate Nuxt app (own `package.json`, `nuxt.config.ts`, `Dockerfile`); not part of the consumer build

## Commands

- dev site: `make dev` — `scripts/dev.mjs` runs Nuxt on :3007 plus the Cloudflare Tunnel; `bun run dev` = Nuxt only
- dev admin: `make admin` — admin Nuxt on :3009 (separate `.github/workflows/admin.yml` CI)
- jobs worker: `make jobs` — `server/jobs/main.ts` on :3008, schedule defined in `jobs.json`
- verify: `bun run check` (= `make check`: typecheck + tests) — what `ci.yml` runs on PRs/master
- DB only: `make db` — `docker compose up -d mongodb`
- migrations: `bun run migrate` — `scripts/migrate.ts`
- prod (PM2): `make pm2-deploy` (install+build+reload) · `pm2-start` · `pm2-stop` · `pm2-logs`
- deps+version: `make update` — `bun update` + date-version `YY.WWD.1HHMM`

## Conventions

- Every env var is `PLS_`-prefixed except the shared `CLOUDFLARE_API_TOKEN` (default Cloudflare SMTP password fallback); full list with comments in `.env.example`
- Settings: production defaults in `settings.json`, dev overrides in `settings.development.json`, read through `server/utils/settings.ts`; env overrides are `PLS_` + the setting path with `_` (`PLS_smtp_password`); Infisical secrets are the path with an optional `PLS_` prefix (`smtp_password` or `PLS_smtp_password`; unprefixed wins), loaded by SetMeUp `loadFromInfisical` and folded in `server/utils/infisical.ts`. Add a new setting to `settings.json` and `serverConfigPaths`, never as a zod default
- `server/preload.ts` is passed via `bun --preload` by all dev/start/PM2 commands — it loads Infisical settings (kept on globalThis, never written to env) when `PLS_infisical_clientId` is set; always launch through package.json scripts/Make targets, never bare `nuxt`
- `package.json` `reviewAgents`: draft PRs → @greptile, ready PRs → @cubic
- `admin/` is excluded from the root tsconfig, the root `nuxt.config.ts` `ignore`, and the main CI `paths-ignore`
- Bun reads `.env` natively; PM2 additionally passes `env_file: .env`

## Corner cases

- `PLS_app_safeMode=true` blocks all writes to music providers and logs what would change
- Help embeds RAGPulse when `ragpulse.projectId` is set; `ragpulse.url` is mirrored into CSP `frame-src` and `runtimeConfig.public.supportChatUrl`
- Spotify OAuth uses `PLS_spotify_clientId` and `PLS_spotify_clientSecret`.
- Last.fm uses its web authorization flow instead of OAuth. Loved Tracks is a single virtual playlist with set membership.
- Creem PRO payments are optional. Configure the API key, yearly recurring product ID, and webhook signing secret together; add the one-time product ID to offer lifetime PRO. See [Subscriptions](README.md#subscriptions-creem).
- Firestore-with-Mongo-compat URIs need `loadBalanced=true&tls=true&retryWrites=false` (+`authMechanism=MONGODB-OIDC` on GCP) — see `.env.example`
- Keep `PLS_app_shutdownTimeoutSeconds` below PM2 `kill_timeout` (10 s) or in-flight syncs get marked failed
- `nuxt dev` runs with `--no-fork` + preload; forking would skip Infisical loading
- `ci.yml` and `admin.yml` publish the consumer/admin GHCR images on master pushes and manual dispatches, then redeploy Dokploy apps when the `DOKPLOY_URL` and `DOKPLOY_API_KEY` Actions secrets are set; they then require `DOKPLOY_APP_ID` / `DOKPLOY_ADMIN_APP_ID` respectively (all four are secrets)
- `.cloudflared/` holds the named-tunnel material used by `make dev` (git-ignored)

## Pointers

- `README.md` — sync semantics (two-way/one-way/full), TTL/lease model, provider quirks, full env reference · `REVIEW.md` — PR review-bot instructions
