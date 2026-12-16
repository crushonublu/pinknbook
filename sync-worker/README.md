# pntome-sync

The optional sync server of pntome: reading positions, page-by-page reading
time and stats shared between a user's devices. Cloudflare Workers + D1 (+ KV
as a token cache). Design: `docs/ba-dong-bo-doc-cloudflare.md`.

Deployed at `https://pntome-sync.pnote-sync.workers.dev` (the app's default,
`sync::DEFAULT_URL` in `app/src-tauri/src/sync.rs`).

## Everyday commands

```powershell
npm test                      # 20 tests in the Workers runtime (local D1/KV)
npm run typecheck
npx wrangler dev --local      # http://127.0.0.1:8787 with a local D1
npm run migrate:local         # schema into the local D1
npm run migrate:remote        # schema into the real D1 (new migrations only)
npx wrangler deploy
```

## Accounts

Invite code + recovery phrase (no email, no Google). The first account is the
owner's; nobody can make an invite in the app before it exists, so the first
invite is written straight into D1:

```powershell
node scripts/create-invite.mjs                    # owner invite, 7 days, prints the code once
node scripts/create-invite.mjs --role user --note "Lan" --days 3
node scripts/create-invite.mjs --local            # for wrangler dev
```

Then in the app: Account → Sync between devices → I have an invite code. After
that the owner makes invites in the app.

A user who lost both the recovery phrase and every device: check who they are
yourself, then give them a new phrase by hand (SHA-256 of the 12 words joined
by single spaces, lower case):

```powershell
npx wrangler d1 execute pntome --remote --command "UPDATE user SET recovery_hash = '<sha256>' WHERE id = '<user id>'"
```

## End-to-end test of the app's sync code

With `wrangler dev --local` running and a fresh local invite:

```powershell
cd ..\app\src-tauri
$env:SYNC_TEST_URL = "http://127.0.0.1:8787"; $env:SYNC_TEST_INVITE = "<code>"
cargo test --lib end_to_end -- --ignored
```

Two simulated devices: A joins, sends history, a page span, a position and a
Kindle estimate; B pairs, pulls, and sees A's reading in its stats.
