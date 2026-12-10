# Deploying the Snackday Worker

The Worker (`apps/web/worker.ts`, config `apps/web/wrangler.jsonc`) serves snackday.app,
dimasciobaseball.com and ballplayer.co from one D1 database. Run these steps in order from
the repo root, logged in with `npx wrangler login` (the only step that needs a Cloudflare
account). Each step says whether it can be undone. Node 22 or later must be on the path:
`d1:migrate` and `worker:proof` run Wrangler under Node, because Bun cannot host it.

Before you start, prove the build locally (no login):

```sh
bun install
bun run worker:proof
```

All checks must say PASS.

The Worker starts with an empty database. No step copies rows from the VM runtime.

## 1. Create the D1 database — reversible (`wrangler d1 delete snackday`)

```sh
cd apps/web
npx wrangler d1 create snackday
```

Copy the `database_id` it prints into `apps/web/wrangler.jsonc`
(`d1_databases[0].database_id`, now `00000000-0000-0000-0000-000000000000`), commit it.

## 2. Fill the deploy values — reversible (edit and redeploy)

In `apps/web/wrangler.jsonc`, `vars`:

- `SNACKDAY_EMAIL_FROM`: the sender, on the domain you onboard in step 6.
- `SNACKDAY_COACH_REQUEST_TO`: where lesson requests go.
- `SNACKDAY_PUBLIC_BASE_URL`: keep `https://snackday.app/`.
- Optional `SNACKDAY_APPLE_CLIENT_ID`: set it to turn on Sign in with Apple.
- `SNACKDAY_LESSONS`: committed as `"true"`. It turns on the Coach Blooper lesson path, lesson answers and player cards. The Worker reads the Reel catalog from `https://learn.dimasciobaseball.com/episodes.json`. Set it to `"false"` and redeploy to turn them off; any other value fails boot.

The committed addresses end in `.invalid`, and the Worker refuses them: until you replace
both, every request answers 503. The two `ratelimits` `namespace_id` values (`1001`, `1002`)
only need to be unique in the account. A missing or bad value makes every request answer
503 and logs one line `worker.boot_failed` with the names of the bad entries (never their
values).

## 3. Apply the migrations — not reversible in place; Time Travel restores it

```sh
npx wrangler d1 time-travel info snackday   # note the bookmark (empty database)
bun run d1:migrate -- --remote             # from apps/web
```

`d1:migrate` runs the app's own migrator against the remote D1 binding through Wrangler's
platform proxy. Every `worker:proof` (and so CI) runs the same script with `--fresh`, on an
in-memory local D1, and fails unless every migration applies. D1 has no
transaction around one migration, so a migration that fails halfway stays half applied:
restore with `npx wrangler d1 time-travel restore snackday --bookmark=<bookmark>` and run
it again. Run it again before each deploy that adds a migration; a run with nothing to do
applies nothing. The Worker never migrates per request.

## 4. Set the secret — reversible (`wrangler secret delete`)

```sh
openssl rand -base64 32 | npx wrangler secret put SNACKDAY_INVITATION_OUTBOX_KEY
```

This key seals pending invitation emails. Keep it: a new key makes every pending payload
unreadable.

## 5. Move DNS to Cloudflare, with no change to what the hosts serve — reversible (switch the nameservers back)

Email Service sends only from a domain whose zone is active in this Cloudflare account,
so the zones move before step 6. Nothing points at the Worker yet.

For each of snackday.app, dimasciobaseball.com and ballplayer.co: lower the TTLs a day
ahead, add the zone to Cloudflare, copy every existing record (including the Namecheap mail
forwarding MX records and the one root SPF record), set every copied A, AAAA and CNAME
record to **DNS only** (grey cloud), then switch the nameservers at the registrar. Wait until the zone shows **Active**. Each host still serves what it served
before.

## 6. Onboard the email sender domain — reversible (remove the domain and its records)

Dashboard: **Compute > Email Service > Email Sending > Onboard Domain**, pick the domain of
`SNACKDAY_EMAIL_FROM`.

- Cloudflare adds MX, SPF and DKIM records on `cf-bounce.<domain>` and
  `cf-bounce._domainkey.<domain>`. These are separate names from the root.
- Keep exactly one SPF record on the root name. For dimasciobaseball.com that is the
  Namecheap forwarding record `v=spf1 include:spf.efwd.registrar-servers.com ~all`. Do
  not add a second root SPF record; if you ever need Cloudflare on the root, merge it into
  that one record (`v=spf1 include:spf.efwd.registrar-servers.com include:_spf.mx.cloudflare.net ~all`).
- When the zone has no DMARC record, Cloudflare adds one with `p=reject`. If anything else
  sends mail as the domain (for example Gmail "send as"), change it to `p=none` first.
- New accounts start with a low daily quota. Until the domain is onboarded, sends fail,
  rows stay `pending`, and after `MAX_EMAIL_ATTEMPTS` they become `failed`. Do not take
  live bookings or send invitations before this step is done.

## 7. Deploy to workers.dev — reversible (`wrangler rollback`, or delete the Worker)

```sh
cd apps/web
bun run build
bun run worker:assets
npx wrangler deploy
```

This also creates the Cron Trigger (`* * * * *`) that retries pending email.

## 8. Smoke checks on preview hosts — reversible (delete the rows)

The Worker answers only hosts in `organization_hostnames`, so the workers.dev host itself
answers 404. That 404 proves boot, config and a hostname read that answered: when the read
fails, a host outside the seeded three answers 503 instead.

```sh
curl -si https://snackday.<your-subdomain>.workers.dev/ | head -1    # HTTP/2 404
```

To see each brand before the cutover, upload preview versions under one alias per brand and
map those preview hosts to their organizations for the length of the check:

```sh
npx wrangler versions upload --preview-alias app
npx wrangler versions upload --preview-alias coach
npx wrangler versions upload --preview-alias cards
npx wrangler d1 execute snackday --remote --command "INSERT INTO organization_hostnames (hostname, organization_id, kind, status, cf_custom_hostname_id, is_primary, created_at, updated_at) VALUES ('app-snackday.<sub>.workers.dev', 'org_snackday', 'custom', 'active', NULL, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')), ('coach-snackday.<sub>.workers.dev', 'org_coach', 'custom', 'active', NULL, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')), ('cards-snackday.<sub>.workers.dev', 'org_ballplayer', 'custom', 'active', NULL, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))"
```

For each preview host check: `GET /` is 200 with the brand's page, the
`content-security-policy` header equals the one in `apps/web/test/support/frozen-csp.ts`,
`/styles.css` is 200, and on the coach host `/fonts/inter-latin-wght-normal.woff2` is 200
and one test `POST /book` lands as one `lesson_requests` row that becomes `sent`:

```sh
npx wrangler d1 execute snackday --remote --command "SELECT email_status, email_attempts, email_last_error FROM lesson_requests"
```

A row with `E_SENDER_*` in `email_last_error` means step 6 is not done. It stays `pending`
with a retry up to an hour away, and becomes `failed` after 8 attempts. After you fix step
6, queue those lesson requests now (the Cron run sends them within a minute):

```sh
npx wrangler d1 execute snackday --remote --command "UPDATE lesson_requests SET email_status = 'pending', email_attempts = 0, email_last_error = NULL, email_next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE email_status IN ('pending', 'failed') AND email_last_error IS NOT NULL"
```

A failed invitation has no payload left; resend it from the team page.

Then remove the preview rows:

```sh
npx wrangler d1 execute snackday --remote --command "DELETE FROM organization_hostnames WHERE hostname LIKE '%.workers.dev'"
```

## 9. Cut over — reversible (remove the Custom Domains and put the saved records back)

Attach each hostname to the Worker as a Custom Domain (`snackday.app`, `www.snackday.app`,
`dimasciobaseball.com`, `www.dimasciobaseball.com`, `ballplayer.co`, `www.ballplayer.co`).
A Custom Domain cannot be created on a hostname that has a CNAME record, so save and
delete that hostname's A, AAAA or CNAME record from step 5 first. Leave the MX and TXT
records. Repeat the step 8 checks on the real hosts.

## Local development

```sh
cd apps/web
echo "SNACKDAY_INVITATION_OUTBOX_KEY=$(openssl rand -base64 32)" > .dev.vars
echo "SNACKDAY_EMAIL_FROM=team@mail.snackday.test" >> .dev.vars        # replaces the .invalid placeholder
echo "SNACKDAY_COACH_REQUEST_TO=coach@snackday.test" >> .dev.vars
bun run d1:migrate          # local D1 in .wrangler/state
bun run worker:dev          # wrangler dev --local
curl -H "Host: dimasciobaseball.com" http://127.0.0.1:8787/
curl http://127.0.0.1:8787/cdn-cgi/local/scheduled   # runs the Cron handler once
```
