# metuchen-library-mcp

MCP server for the Metuchen Public Library portal
(https://met.search.stellanj.org/portal), a Bibliocommons/"Vega Discover"
white-label catalog backed by Innovative Interface's na4.iiivega.com.

Purpose: alert when books are due, overdue, or ready for pickup.

## Tools

- `library_due_alerts` — overdue / due-soon / not-due-yet buckets (`within_days`, default 7)
- `library_checkouts` — all loans with due dates, renewal status, renewable flag
- `library_holds` — split into READY FOR PICKUP vs in-progress
- `library_account` — patron summary (name, fines total, counts)
- `library_fines` — itemized fines/fees
- `library_renew` — renew a checkout by id

## Auth

Keycloak password grant (barcode = library card number, PIN). Tokens are
cached in-process with ~60s early expiry and re-auth on 401. Patron endpoints
require `api-version: 1` plus `iii-customer-domain` / `iii-host-domain`
headers; the API rejects requests "without domain" otherwise.

Credentials are read from, in order:

1. `LIBRARY_BARCODE` / `LIBRARY_PIN` environment variables
2. `~/.config/metuchen-library/creds` (lines like `username=...`, `pin=...`; keep it mode 600)

The creds file is intentionally not committed.

## Setup

```bash
npm install
pi mcp add metuchen-library -- node /path/to/library-mcp/server.mjs
```

Then `/reload` in pi and check with `/mcp`.

## Implementation notes

- Base API: `https://na4.iiivega.com/api/search-result`
- Auth: `https://auth.na4.iiivega.com/auth/realms/stella/protocol/openid-connect/token`
  (client_id `convergence`, scope `profile email`, grant_type `password`)
- Patron endpoints: `/patrons/me`, `/patrons/me/checkouts`, `/patrons/me/holds`,
  `/gates/patrons/me/fines`
- Checkout JSON: `dueDate` is UTC end-of-day; `canItemBeRenewed`,
  `renewalCount`/`renewalLimit`, `resource.title`/`materialType`.
- Catalog search is deferred; the SPA uses a non-obvious search path that
  still needs reversing.