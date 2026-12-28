#!/usr/bin/env node
/**
 * MCP server for the Vega Discover (Bibliocommons) white-label library
 * catalog. Default customer: Metuchen Public Library
 * (https://met.search.stellanj.org/portal), a Bibliocommons white-label
 * catalog backed by na4.iiivega.com.
 *
 * Auth: Keycloak password grant with the library barcode/PIN.
 * Env overrides: LIBRARY_BARCODE, LIBRARY_PIN. Defaults are read from
 * ~/.config/metuchen-library/creds (key=value lines); keep that file out of git.
 */
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const API = "https://na4.iiivega.com/api/search-result";
const AUTH_URL =
  "https://auth.na4.iiivega.com/auth/realms/stella/protocol/openid-connect/token";
const ORIGIN = "https://met.search.stellanj.org";
const CUSTOMER_DOMAIN = "met-stella.na4.iiivega.com";
const HOST_DOMAIN = "met.search.stellanj.org";
const CLIENT_ID = "convergence";

// ---------------------------------------------------------------- credentials

const CREDS_FILE = join(homedir(), ".config", "vega-mcp", "creds");

function loadCreds() {
  let barcode = process.env.LIBRARY_BARCODE;
  let pin = process.env.LIBRARY_PIN;
  if ((!barcode || !pin) && existsSync(CREDS_FILE)) {
    try {
      for (const line of readFileSync(CREDS_FILE, "utf8").split("\n")) {
        const m = line.match(/^\s*([A-Za-z_]+)\s*=\s*(.*)\s*$/);
        if (!m) continue;
        const key = m[1].toLowerCase();
        if (key === "username" && !barcode) barcode = m[2];
        if ((key === "pin" || key === "password") && !pin) pin = m[2];
      }
    } catch { /* fall through */ }
  }
  if (!barcode || !pin) {
    console.error(
      `library-mcp: no credentials. Set LIBRARY_BARCODE/LIBRARY_PIN or provide ${CREDS_FILE}`
    );
    process.exit(1);
  }
  return { barcode, pin };
}

const CREDS = loadCreds();

// ---------------------------------------------------------------- token cache

const tokenCache = { access: null, expiresAt: 0 };

async function getAccessToken(force = false) {
  if (!force && tokenCache.access && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.access;
  }
  const res = await fetch(AUTH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: ORIGIN,
      Referer: ORIGIN + "/",
    },
    body: new URLSearchParams({
      grant_type: "password",
      username: CREDS.barcode,
      password: CREDS.pin,
      client_id: CLIENT_ID,
      scope: "profile email",
    }).toString(),
  });
  if (!res.ok) {
    throw new Error(`login failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const j = await res.json();
  tokenCache.access = j.access_token;
  tokenCache.expiresAt = Date.now() + (j.expires_in ?? 600) * 1000;
  return tokenCache.access;
}

async function api(path, { method = "GET", body, retry = true } = {}) {
  const token = await getAccessToken(false);
  const res = await fetch(`${API}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "api-version": "1",
      "iii-customer-domain": CUSTOMER_DOMAIN,
      "iii-host-domain": HOST_DOMAIN,
      Origin: ORIGIN,
      Referer: ORIGIN + "/",
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && retry) {
    await getAccessToken(true);
    return api(path, { method, body, retry: false });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`API ${method} /${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res.text();
}

// ---------------------------------------------------------------- formatting

const LIBRARY_TZ = "America/New_York";

// Timestamps are UTC (a due date is 23:59:59 library time, so 04:59:59Z the
// next day). Convert to library time before taking the date.
function fmtDate(iso) {
  if (!iso) return "?";
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "?";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: LIBRARY_TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
}

// Whole calendar days in library time: 0 is due today, negative is overdue.
function daysUntil(iso) {
  const due = fmtDate(iso);
  if (due === "?") return null;
  const today = fmtDate(new Date().toISOString());
  return Math.round((Date.parse(due) - Date.parse(today)) / 86_400_000);
}

function titleOf(r) {
  return r?.title || r?.resource?.title || "?";
}

function formatCheckout(c) {
  const r = c.resource || {};
  const days = daysUntil(c.dueDate);
  let urgency = "";
  if (days !== null) {
    if (days < 0) urgency = ` OVERDUE by ${-days} day(s)`;
    else if (days <= 3) urgency = " DUE SOON";
  }
  return [
    titleOf(r),
    `(${r.materialType || r.type || "?"})`,
    c.copyNumber ? `copy ${c.copyNumber}` : "",
    `due ${fmtDate(c.dueDate)}${urgency}`,
    `renewals ${c.renewalCount ?? 0}/${c.renewalLimit ?? "?"}`,
  ].filter(Boolean).join(" ");
}

function formatHold(h) {
  const r = h.resource || {};
  const ready = h.readyForPickupDate || /ready/i.test(h.status || h.holdStatus || "");
  return [
    titleOf(r),
    `(${r.materialType || r.type || "?"})`,
    h.pickupLocationName ? `pickup: ${h.pickupLocationName}` : "",
    ready ? "READY FOR PICKUP" : (h.status || h.holdStatus || ""),
    h.readyForPickupDate ? `ready ${fmtDate(h.readyForPickupDate)}` : "",
    h.availableDate ? `available ${fmtDate(h.availableDate)}` : "",
  ].filter(Boolean).join(" ");
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function jsonResult(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

// ---------------------------------------------------------------- tools

const TOOLS = [
  {
    name: "library_account",
    description:
      "Summary of the library account: name, fines/fees total, checkouts with due dates, holds.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "library_checkouts",
    description:
      "List currently checked-out books/media with due dates, overdue flags, and renewal counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "library_due_alerts",
    description:
      "Alert-style report of checked-out items: overdue now, due within N days (default 7), and renewal status.",
    inputSchema: {
      type: "object",
      properties: {
        within_days: { type: "number", description: "Alert window in days (default 7)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "library_holds",
    description: "List active holds/placed requests and their status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "library_fines",
    description: "List fines and fees on the account.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "library_renew",
    description: "Renew an outstanding checkout. Use the checkout id from library_checkouts.",
    inputSchema: {
      type: "object",
      properties: {
        checkout_id: { type: "string", description: "Checkout id (the 'id' field on a checkout)" },
      },
      required: ["checkout_id"],
      additionalProperties: false,
    },
  },
];

async function handleTool(name, args = {}) {
  switch (name) {
    case "library_account": {
      const me = await api("patrons/me?listsPrefetch=10&showcasesPrefetch=10");
      const fines = await api("gates/patrons/me/fines").catch(() => null);
      const co = await api("patrons/me/checkouts").catch(() => []);
      const holds = await api("patrons/me/holds").catch(() => []);
      const lines = [
        `Patron: ${me.name ?? "?"} (card ${me.cardNumber ?? "?"})`,
        `Fines/fees: $${fines?.totalOutstandingAmount ?? "?"}`,
        `Checkouts: ${Array.isArray(co) ? co.length : "?"}`,
        `Holds: ${Array.isArray(holds) ? holds.length : "?"}`,
      ];
      if (Array.isArray(co) && co.length) {
        lines.push("", "Checked out:");
        for (const c of co) lines.push("  - " + formatCheckout(c));
      }
      return textResult(lines.join("\n"));
    }
    case "library_checkouts": {
      const co = await api("patrons/me/checkouts");
      if (!Array.isArray(co) || co.length === 0) return textResult("No items currently checked out.");
      const lines = co.map((c) => {
        const days = daysUntil(c.dueDate);
        const tag = days === null ? "" : days < 0 ? " [OVERDUE]" : days <= 3 ? " [DUE SOON]" : "";
        return `- ${formatCheckout(c)}${tag}  (id: ${c.id}${c.canItemBeRenewed ? ", renewable" : ""})`;
      });
      return textResult(lines.join("\n"));
    }
    case "library_due_alerts": {
      const within = Number(args.within_days ?? 7);
      const co = await api("patrons/me/checkouts");
      if (!Array.isArray(co)) return textResult("Unexpected response from checkouts endpoint.");
      const overdue = [], soon = [], later = [];
      for (const c of co) {
        const days = daysUntil(c.dueDate);
        if (days === null) continue;
        if (days < 0) overdue.push(c);
        else if (days <= within) soon.push(c);
        else later.push(c);
      }
      const lines = [];
      if (overdue.length) {
        lines.push(`OVERDUE (${overdue.length}):`);
        for (const c of overdue) lines.push("  - " + formatCheckout(c));
      }
      if (soon.length) {
        lines.push(`DUE WITHIN ${within} DAY(S) (${soon.length}):`);
        for (const c of soon) lines.push("  - " + formatCheckout(c));
      }
      if (later.length) {
        lines.push(`Not due yet (${later.length}):`);
        for (const c of later) lines.push("  - " + formatCheckout(c));
      }
      if (!lines.length) lines.push("Nothing overdue or due within the window.");
      return textResult(lines.join("\n"));
    }
    case "library_holds": {
      const holds = await api("patrons/me/holds");
      if (!Array.isArray(holds) || holds.length === 0) return textResult("No active holds.");
      const ready = holds.filter((h) => h.readyForPickupDate || h.status === "READY_FOR_PICKUP" || h.holdStatus === "READY_FOR_PICKUP");
      const other = holds.filter((h) => !ready.includes(h));
      const lines = [];
      if (ready.length) {
        lines.push(`READY FOR PICKUP (${ready.length}):`);
        for (const h of ready) lines.push("  - " + formatHold(h));
      }
      if (other.length) {
        lines.push(`In progress (${other.length}):`);
        for (const h of other) lines.push("  - " + formatHold(h));
      }
      return textResult(lines.join("\n"));
    }
    case "library_fines": {
      const fines = await api("gates/patrons/me/fines");
      if (!fines || fines.totalOutstandingAmount === 0) return textResult("No outstanding fines.");
      const lines = [`Total outstanding: $${fines.totalOutstandingAmount}`];
      for (const f of fines.data || []) {
        lines.push(`- ${f.description ?? f.type} $${f.outstandingAmount} (${f.creationDate ?? "?"})${f.resource?.title ? ": " + titleOf(f.resource) : ""}`);
      }
      return textResult(lines.join("\n"));
    }
    case "library_renew": {
      const j = await api(
        `patrons/me/checkouts/${encodeURIComponent(args.checkout_id)}/renew`,
        { method: "POST", body: {} }
      );
      return jsonResult(j ?? { renewed: true });
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------- server

const server = new Server(
  { name: "vega-mcp", version: "0.1.0" },
  {
    capabilities: { tools: {} },
    instructions:
      "Tools for the Vega Discover white-label library catalog: account summary, checkouts with due-date alerts, holds ready for pickup, fines, and renewal.",
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  try {
    return await handleTool(name, args || {});
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${err?.message ?? err}` }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("vega-mcp server running on stdio");