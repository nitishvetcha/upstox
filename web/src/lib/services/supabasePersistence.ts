// Server-only Supabase/Postgres persistence for automation audit records.
// It is deliberately optional during migration: local ledger storage remains
// authoritative until every legacy store has been migrated and verified.
import { existsSync, readFileSync, statSync } from "node:fs";
import { Pool } from "pg";
import type { PaperTrade, PaperTradeEvent } from "../paperTypes.ts";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";

let pool: Pool | null = null;
let schemaReady: Promise<void> | null = null;
let lastPersistenceIssue: "DATABASE_URL_MISSING" | "AUTH_FAILED" | "TLS_VERIFICATION_FAILED" | "CONNECTION_FAILED" | "DATABASE_OPERATION_FAILED" | null = null;

export function supabaseEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

export function classifyPersistenceError(error: unknown): NonNullable<typeof lastPersistenceIssue> {
  const value = error as { code?: string; message?: string };
  const text = String(value?.message ?? "").toLowerCase();
  if (value?.code === "28P01" || text.includes("password authentication")) return "AUTH_FAILED";
  if (
    text.includes("certificate") ||
    text.includes("self-signed") ||
    text.includes("no start line") ||
    text.includes("unable to verify") ||
    text.includes("issuer") ||
    text.includes("tls") ||
    text.includes("ssl")
  ) {
    return "TLS_VERIFICATION_FAILED";
  }
  if (text.includes("connect") || text.includes("timeout") || text.includes("network")) return "CONNECTION_FAILED";
  return "DATABASE_OPERATION_FAILED";
}

export function supabasePersistenceIssue(): typeof lastPersistenceIssue {
  return supabaseEnabled() ? lastPersistenceIssue : "DATABASE_URL_MISSING";
}

/**
 * Normalizes a PEM certificate string from environment variables or files into
 * valid, OpenSSL-compliant X.509 PEM format.
 *
 * Handles:
 * 1. Standard multiline PEM text.
 * 2. Render / Docker single-line inputs with literal '\n' or '\r\n' escape sequences.
 * 3. Render dashboard single-line inputs where newlines were stripped into spaces.
 * 4. Strings wrapped in leading/trailing single or double quotes.
 * 5. Base64-encoded PEM strings.
 * 6. Raw base64 payload missing PEM header/footer delimiters.
 * 7. Certificate chains/bundles (multiple BEGIN/END blocks).
 * 8. File paths (e.g. Render Secret Files mounted at /etc/secrets/...).
 */
export function normalizePemCertificate(raw?: string): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  let clean = raw.trim();
  if (!clean) return undefined;

  // 1. Strip wrapping quotes if user pasted as "\"content\"" or "'content'"
  if (
    (clean.startsWith('"') && clean.endsWith('"')) ||
    (clean.startsWith("'") && clean.endsWith("'"))
  ) {
    clean = clean.slice(1, -1).trim();
    if (!clean) return undefined;
  }

  // 2. Check if clean represents an existing file path (e.g. Render Secret File)
  if (
    (clean.startsWith("/") || clean.startsWith("./") || clean.endsWith(".crt") || clean.endsWith(".pem")) &&
    existsSync(clean)
  ) {
    try {
      if (statSync(clean).isFile()) {
        clean = readFileSync(clean, "utf8").trim();
      }
    } catch {
      // Fall through and treat clean as certificate text
    }
  }

  // 3. Unescape literal \n or \r\n characters commonly produced by CLI/env serializers
  clean = clean.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\r\n/g, "\n");

  // 4. Handle base64-encoded PEM file content
  if (!clean.includes("-----BEGIN") && clean.length > 50) {
    try {
      const decoded = Buffer.from(clean, "base64").toString("utf8");
      if (decoded.includes("-----BEGIN")) {
        clean = decoded;
      }
    } catch {
      // Ignore decoding failure
    }
  }

  // 5. Extract all certificate blocks (supporting single certificate or a bundle/chain)
  const certPattern = /-----BEGIN\s+([A-Z0-9_\s]+)-----([\s\S]*?)-----END\s+\1-----/g;
  const matches = [...clean.matchAll(certPattern)];

  if (matches.length > 0) {
    const formattedCerts = matches.map((m) => {
      const type = m[1].trim();
      // Remove internal whitespace (including spaces introduced when newlines were stripped)
      const body = m[2].replace(/\s+/g, "");
      // Chunk into standard 64-character PEM lines
      const chunked = body.match(/.{1,64}/g)?.join("\n") ?? body;
      return `-----BEGIN ${type}-----\n${chunked}\n-----END ${type}-----`;
    });
    return formattedCerts.join("\n\n");
  }

  // 6. Delimiters smashed or flattened with spaces into a single line
  const flattened = clean.replace(/\s+/g, " ");
  const fallbackMatch = flattened.match(
    /-----BEGIN\s+([A-Z0-9_\s]+)-----\s*([A-Za-z0-9+/= ]+)\s*-----END\s+\1-----/
  );
  if (fallbackMatch) {
    const type = fallbackMatch[1].trim();
    const body = fallbackMatch[2].replace(/\s+/g, "");
    const chunked = body.match(/.{1,64}/g)?.join("\n") ?? body;
    return `-----BEGIN ${type}-----\n${chunked}\n-----END ${type}-----`;
  }

  // 7. Raw base64 string without delimiters
  const pureBase64 = clean.replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/=]+$/.test(pureBase64) && pureBase64.length >= 64) {
    const chunked = pureBase64.match(/.{1,64}/g)?.join("\n") ?? pureBase64;
    return `-----BEGIN CERTIFICATE-----\n${chunked}\n-----END CERTIFICATE-----`;
  }

  return clean;
}

export function getCaCertificate(): string | undefined {
  const directCa = process.env.SUPABASE_DB_CA;
  const fileCa = process.env.SUPABASE_DB_CA_FILE;
  if (directCa) {
    return normalizePemCertificate(directCa);
  }
  if (fileCa) {
    return normalizePemCertificate(fileCa);
  }
  return undefined;
}

export function _resetPoolForTesting(): void {
  pool = null;
  schemaReady = null;
  lastPersistenceIssue = null;
}

// Tests only: routes every query to a fake client, so the persistence rules can be exercised without a database.
export function _setPoolForTesting(client: unknown): void {
  pool = client as Pool;
  schemaReady = null;
  lastPersistenceIssue = null;
}

function db(): Pool | null {
  if (!supabaseEnabled()) return null;
  if (pool) return pool;
  // Supabase exposes its database root certificate in Database Settings. Render
  // stores multiline secrets with literal \n escapes or spaces in single-line inputs,
  // so normalize those into valid PEM before giving the CA to node-postgres.
  const ca = getCaCertificate();
  // Timeouts bound every call: a hung socket fails the call instead of blocking every checkpoint queued behind it.
  const created = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 3,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    ssl: ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true },
  });
  // An idle pooled connection can fail (network drop, server restart). Without a listener that error is raised on the
  // process and can crash it mid-write. Record it and drop the pool, so the next call builds a fresh one.
  created.on("error", (error) => {
    lastPersistenceIssue = classifyPersistenceError(error);
    if (pool === created) {
      pool = null;
      schemaReady = null;
    }
    void created.end().catch(() => undefined);
  });
  pool = created;
  return created;
}

async function ensureSchema(): Promise<void> {
  const client = db();
  if (!client) return;
  schemaReady ??= client.query(`
    CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      payload JSONB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS automation_runs_kind_created_idx ON automation_runs (kind, created_at DESC);
    CREATE TABLE IF NOT EXISTS paper_validation_state (
      state_key TEXT PRIMARY KEY,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      trades JSONB NOT NULL,
      events JSONB NOT NULL,
      opportunities JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS saved_picks_state (
      state_key TEXT PRIMARY KEY,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      picks JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS long_term_state (
      state_key TEXT PRIMARY KEY,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      snapshot JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS long_term_saved_state (
      state_key TEXT PRIMARY KEY,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      holdings JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS durable_state (
      name TEXT PRIMARY KEY,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      payload JSONB
    );
  `).then(
    () => undefined,
    (error) => {
      // A failed bootstrap must not stay cached: the next call runs it again instead of failing until restart.
      schemaReady = null;
      throw error;
    },
  );
  await schemaReady;
}

export interface PaperValidationSnapshot {
  updatedAt: string;
  // Postgres's own text form of updated_at: the version token for optimistic concurrency. It keeps microseconds,
  // which a JavaScript Date drops, so a comparison against it never misses.
  updatedAtRaw: string;
  trades: PaperTrade[];
  events: PaperTradeEvent[];
  opportunities: PaperOpportunity[];
}

const PAPER_VALIDATION_STATE_KEY = "primary";

// Load distinguishes "no row yet" (ok, null) from "unavailable or malformed" (not ok). Treating an error as an empty
// state would let the next checkpoint overwrite the cloud copy with nothing.
export type PaperValidationLoad = { ok: true; snapshot: PaperValidationSnapshot | null } | { ok: false; issue: string };

export async function loadPaperValidationSnapshot(): Promise<PaperValidationLoad> {
  try {
    const client = db();
    if (!client) return { ok: false, issue: "DATABASE_URL_MISSING" };
    await ensureSchema();
    const result = await client.query<{
      updated_at: Date;
      updated_at_raw: string;
      trades: unknown;
      events: unknown;
      opportunities: unknown;
    }>(
      `SELECT updated_at, updated_at::text AS updated_at_raw, trades, events, opportunities
       FROM paper_validation_state WHERE state_key = $1`,
      [PAPER_VALIDATION_STATE_KEY],
    );
    lastPersistenceIssue = null;
    const row = result.rows[0];
    if (!row) return { ok: true, snapshot: null };
    if (!Array.isArray(row.trades) || !Array.isArray(row.events) || !Array.isArray(row.opportunities)) {
      return { ok: false, issue: "PAPER_STATE_MALFORMED" };
    }
    return {
      ok: true,
      snapshot: {
        updatedAt: row.updated_at.toISOString(),
        updatedAtRaw: row.updated_at_raw,
        trades: row.trades as PaperTrade[],
        events: row.events as PaperTradeEvent[],
        opportunities: row.opportunities as PaperOpportunity[],
      },
    };
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return { ok: false, issue: lastPersistenceIssue };
  }
}

// The version token alone (updated_at as Postgres text). A restored process uses it to decide whether the full row is due.
export type PaperValidationVersion = { ok: true; updatedAtRaw: string | null } | { ok: false; issue: string };

export async function loadPaperValidationVersion(): Promise<PaperValidationVersion> {
  try {
    const client = db();
    if (!client) return { ok: false, issue: "DATABASE_URL_MISSING" };
    await ensureSchema();
    const result = await client.query<{ updated_at_raw: string }>(
      `SELECT updated_at::text AS updated_at_raw FROM paper_validation_state WHERE state_key = $1`,
      [PAPER_VALIDATION_STATE_KEY],
    );
    lastPersistenceIssue = null;
    return { ok: true, updatedAtRaw: result.rows[0]?.updated_at_raw ?? null };
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return { ok: false, issue: lastPersistenceIssue };
  }
}

export type PaperValidationSave = { ok: true; updatedAtRaw: string; bytes: number } | { ok: false; reason: "CONFLICT" | "UNAVAILABLE" };

// A complete, versioned snapshot is written as one statement. expectedUpdatedAtRaw is the version this write replaces,
// null when the row must not exist yet. The write is a compare-and-swap: if another writer changed the row since, nothing
// is written and the result is CONFLICT. The local ledger stays the process cache; Postgres is the recovery source.
export async function savePaperValidationSnapshot(
  trades: PaperTrade[],
  events: PaperTradeEvent[],
  opportunities: PaperOpportunity[],
  expectedUpdatedAtRaw: string | null,
): Promise<PaperValidationSave> {
  try {
    const client = db();
    if (!client) return { ok: false, reason: "UNAVAILABLE" };
    await ensureSchema();
    const values = [PAPER_VALIDATION_STATE_KEY, JSON.stringify(trades), JSON.stringify(events), JSON.stringify(opportunities)];
    const result = expectedUpdatedAtRaw === null
      ? await client.query<{ updated_at_raw: string }>(
          `INSERT INTO paper_validation_state (state_key, trades, events, opportunities)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (state_key) DO NOTHING
           RETURNING updated_at::text AS updated_at_raw`,
          values,
        )
      : await client.query<{ updated_at_raw: string }>(
          `UPDATE paper_validation_state
           SET updated_at = now(), trades = $2, events = $3, opportunities = $4
           WHERE state_key = $1 AND updated_at = $5::timestamptz
           RETURNING updated_at::text AS updated_at_raw`,
          [...values, expectedUpdatedAtRaw],
        );
    lastPersistenceIssue = null;
    const written = result.rows[0]?.updated_at_raw;
    if (!written) return { ok: false, reason: "CONFLICT" };
    // Payload size of the three JSON columns, for the cycle's per-cycle telemetry.
    const bytes = values.slice(1).reduce((n, json) => n + Buffer.byteLength(json), 0);
    return { ok: true, updatedAtRaw: written, bytes };
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return { ok: false, reason: "UNAVAILABLE" };
  }
}

export async function saveSavedPicksSnapshot(picks: unknown[]): Promise<boolean> {
  try {
    const client = db();
    if (!client) return false;
    await ensureSchema();
    await client.query(
      `INSERT INTO saved_picks_state (state_key, picks)
       VALUES ($1, $2)
       ON CONFLICT (state_key) DO UPDATE SET
         updated_at = now(),
         picks = EXCLUDED.picks`,
      [PAPER_VALIDATION_STATE_KEY, JSON.stringify(picks)],
    );
    lastPersistenceIssue = null;
    return true;
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return false;
  }
}

export async function loadSavedPicksSnapshot(): Promise<unknown[] | null> {
  try {
    const client = db();
    if (!client) return null;
    await ensureSchema();
    const result = await client.query<{ picks: unknown }>(
      `SELECT picks FROM saved_picks_state WHERE state_key = $1`,
      [PAPER_VALIDATION_STATE_KEY],
    );
    const row = result.rows[0];
    if (!row) return []; // no row yet: empty, not unavailable
    if (!Array.isArray(row.picks)) return null;
    lastPersistenceIssue = null;
    return row.picks;
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return null;
  }
}

export async function recordAutomationRun(id: string, kind: string, status: string, payload: unknown): Promise<void> {
  try {
    const client = db();
    if (!client) return;
    await ensureSchema();
    await client.query(
      `INSERT INTO automation_runs (id, kind, status, payload) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, payload = EXCLUDED.payload`,
      [id, kind, status, JSON.stringify(payload)],
    );
  } catch {
    // Automation must fail closed at the caller, but a database-audit failure
    // must never leak DATABASE_URL details into the response or logs.
  }
}

// Long-term weekly scan snapshot. Load distinguishes "no row yet" (ok, null) from "unavailable" (not ok).
export async function loadLongTermSnapshot(): Promise<{ ok: true; snapshot: unknown | null } | { ok: false }> {
  try {
    const client = db();
    if (!client) return { ok: false };
    await ensureSchema();
    const result = await client.query<{ snapshot: unknown }>(
      `SELECT snapshot FROM long_term_state WHERE state_key = $1`,
      [PAPER_VALIDATION_STATE_KEY],
    );
    lastPersistenceIssue = null;
    return { ok: true, snapshot: result.rows[0]?.snapshot ?? null };
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return { ok: false };
  }
}

export async function saveLongTermSnapshot(snapshot: unknown): Promise<boolean> {
  try {
    const client = db();
    if (!client) return false;
    await ensureSchema();
    await client.query(
      `INSERT INTO long_term_state (state_key, snapshot)
       VALUES ($1, $2)
       ON CONFLICT (state_key) DO UPDATE SET
         updated_at = now(),
         snapshot = EXCLUDED.snapshot`,
      [PAPER_VALIDATION_STATE_KEY, JSON.stringify(snapshot)],
    );
    lastPersistenceIssue = null;
    return true;
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return false;
  }
}

// Saved long-term holdings. Load returns null when unavailable; an absent row is an empty list.
export async function loadLongTermSavedHoldings(): Promise<unknown[] | null> {
  try {
    const client = db();
    if (!client) return null;
    await ensureSchema();
    const result = await client.query<{ holdings: unknown }>(
      `SELECT holdings FROM long_term_saved_state WHERE state_key = $1`,
      [PAPER_VALIDATION_STATE_KEY],
    );
    const row = result.rows[0];
    lastPersistenceIssue = null;
    if (!row) return [];
    return Array.isArray(row.holdings) ? row.holdings : null;
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return null;
  }
}

export async function saveLongTermSavedHoldings(holdings: unknown[]): Promise<boolean> {
  try {
    const client = db();
    if (!client) return false;
    await ensureSchema();
    await client.query(
      `INSERT INTO long_term_saved_state (state_key, holdings)
       VALUES ($1, $2)
       ON CONFLICT (state_key) DO UPDATE SET
         updated_at = now(),
         holdings = EXCLUDED.holdings`,
      [PAPER_VALIDATION_STATE_KEY, JSON.stringify(holdings)],
    );
    lastPersistenceIssue = null;
    return true;
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return false;
  }
}

// Generic durable JSON state (Upstox token, tracked picks, settlement evidence, run markers).
// Load: { ok: true, value: null } when no row exists; { ok: false } when the database cannot be read.
export async function loadDurableState(name: string): Promise<{ ok: true; value: unknown | null } | { ok: false }> {
  try {
    const client = db();
    if (!client) return { ok: false };
    await ensureSchema();
    const result = await client.query<{ payload: unknown }>(`SELECT payload FROM durable_state WHERE name = $1`, [name]);
    lastPersistenceIssue = null;
    return { ok: true, value: result.rows[0]?.payload ?? null };
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return { ok: false };
  }
}

export async function saveDurableState(name: string, value: unknown): Promise<boolean> {
  try {
    const client = db();
    if (!client) return false;
    await ensureSchema();
    await client.query(
      `INSERT INTO durable_state (name, payload)
       VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET updated_at = now(), payload = EXCLUDED.payload`,
      [name, value === null ? null : JSON.stringify(value)],
    );
    lastPersistenceIssue = null;
    return true;
  } catch (error) {
    lastPersistenceIssue = classifyPersistenceError(error);
    return false;
  }
}
