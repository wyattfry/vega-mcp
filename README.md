# vega-mcp

MCP server for **Vega Discover** — the Bibliocommons-based white-label
library catalog. Default customer: Metuchen Public Library, Metuchen, NJ
(portal `https://met.search.stellanj.org/portal`, backend `na4.iiivega.com`).

Purpose: alert when books are due, overdue, or ready for pickup.

## Tools

- `library_due_alerts` — overdue / due-soon / not-due-yet buckets (`within_days`, default 7)
- `library_checkouts` — all loans with due dates, renewal status, renewable flag
- `library_holds` — split into READY FOR PICKUP vs in-progress
- `library_account` — patron summary (name, fines total, counts)
- `library_fines` — itemized fines/fees
- `library_renew` — renew a checkout by id

Customer-specific values (API host, customer domain, credentials) are
declared at the top of `server.mjs`; swap them to point at another
Vega Discover deployment.

## Auth

Keycloak password grant (barcode = library card number, PIN). Tokens are
cached in-process with ~60s early expiry and re-auth on 401. Patron endpoints
require `api-version: 1` plus `iii-customer-domain` / `iii-host-domain`
headers; the API rejects requests "without domain" otherwise.

Credentials are read from, in order:

1. `LIBRARY_BARCODE` / `LIBRARY_PIN` environment variables
2. `~/.config/vega-mcp/creds` (lines like `username=...`, `pin=...`; keep mode 600)

The creds file is intentionally not committed.

## Setup

```bash
npm install
pi mcp add vega -- node /path/to/vega-mcp/server.mjs
```

Then `/reload` in pi and check with `/mcp`.

## Implementation notes

- Base API: `https://na4.iiivega.com/api/search-result`
- Auth: `https://auth.na4.iiivega.com/auth/realms/stella/protocol/openid-connect/token`
  (client_id `convergence`, scope `profile email`, grant_type `password`)
- Patron endpoints: `/patrons/me`, `/patrons/me/checkouts`, `/patrons/me/holds`,
  `/gates/patrons/me/fines`
- Checkout JSON: `dueDate` is end of day in library time, given in UTC
  (so the UTC date is one day late); `canItemBeRenewed`,
  `renewalCount`/`renewalLimit`, `resource.title`/`materialType`.
- Catalog search is deferred; the SPA uses a non-obvious search path that
  still needs reversing.