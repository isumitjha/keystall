import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

// node:sqlite is still marked experimental in Node 24 and 26; this module is the only place
// that touches it. Money is always an integer in the currency's smallest unit. Card data and
// Stripe keys are never stored: Stripe holds the card, the environment holds the keys.

export const APP_ID = "keystall";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sellers (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    totp_secret TEXT NOT NULL,
    -- The last 30-second step a code was accepted for, so a code works only once.
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    seller_id INTEGER NOT NULL REFERENCES sellers (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY,
    seller_id INTEGER NOT NULL REFERENCES sellers (id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    licence_keys INTEGER NOT NULL DEFAULT 0,
    key_format TEXT NOT NULL DEFAULT 'XXXXX-XXXXX-XXXXX-XXXXX-XXXXX',
    source TEXT NOT NULL DEFAULT 'keystall',
    external_id TEXT,
    -- IDs the product had elsewhere, returned by the compatible licence endpoints.
    ls_product_id INTEGER,
    gumroad_id TEXT,
    gumroad_permalink TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS products_external ON products (source, external_id)
    WHERE external_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS variants (
    id INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products (id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    price_type TEXT NOT NULL CHECK (price_type IN ('fixed', 'pwyw')),
    amount INTEGER NOT NULL CHECK (amount >= 0),
    min_amount INTEGER NOT NULL DEFAULT 0 CHECK (min_amount >= 0),
    currency TEXT NOT NULL,
    -- NULL for a one-time price; otherwise a subscription billed every interval_count intervals.
    interval TEXT CHECK (interval IN ('day', 'week', 'month', 'year')),
    interval_count INTEGER NOT NULL DEFAULT 1,
    activation_limit INTEGER CHECK (activation_limit IS NULL OR activation_limit > 0),
    licence_days INTEGER CHECK (licence_days IS NULL OR licence_days > 0),
    download_limit INTEGER CHECK (download_limit IS NULL OR download_limit > 0),
    archived INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'keystall',
    external_id TEXT,
    ls_variant_id INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (product_id, slug)
);
CREATE UNIQUE INDEX IF NOT EXISTS variants_external ON variants (source, external_id)
    WHERE external_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    storage TEXT NOT NULL CHECK (storage IN ('disk', 's3')),
    -- A path inside the files directory, or an object key in the bucket.
    location TEXT NOT NULL,
    size INTEGER,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS discounts (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL UNIQUE COLLATE NOCASE,
    kind TEXT NOT NULL CHECK (kind IN ('percent', 'amount')),
    value INTEGER NOT NULL CHECK (value > 0),
    currency TEXT,
    product_id INTEGER REFERENCES products (id) ON DELETE CASCADE,
    max_redemptions INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
    expires_at INTEGER,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    CHECK (kind = 'amount' OR value <= 100),
    CHECK (kind = 'percent' OR currency IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT,
    ls_customer_id INTEGER,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY,
    -- The public reference: random, so order numbers can't be guessed from each other.
    ref TEXT NOT NULL UNIQUE,
    customer_id INTEGER REFERENCES customers (id) ON DELETE SET NULL,
    product_id INTEGER REFERENCES products (id) ON DELETE SET NULL,
    variant_id INTEGER REFERENCES variants (id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'failed', 'expired')),
    currency TEXT NOT NULL,
    -- What keystall asked Stripe to charge, before tax; Stripe's own totals once paid.
    amount_subtotal INTEGER NOT NULL,
    amount_discount INTEGER NOT NULL DEFAULT 0,
    amount_tax INTEGER NOT NULL DEFAULT 0,
    amount_total INTEGER NOT NULL,
    amount_refunded INTEGER NOT NULL DEFAULT 0,
    -- The first payment was refunded in full: licences and downloads stop working.
    fully_refunded INTEGER NOT NULL DEFAULT 0,
    -- Stripe's dispute status while a dispute exists (needs_response, won, lost, ...).
    dispute_status TEXT,
    discount_id INTEGER REFERENCES discounts (id) ON DELETE SET NULL,
    stripe_session TEXT UNIQUE,
    stripe_payment_intent TEXT,
    stripe_subscription TEXT,
    stripe_invoice TEXT,
    livemode INTEGER NOT NULL DEFAULT 0,
    downloads INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'stripe',
    external_id TEXT,
    ls_order_id INTEGER,
    ls_order_item_id INTEGER,
    created_at INTEGER NOT NULL,
    paid_at INTEGER,
    fulfilled_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS orders_external ON orders (source, external_id)
    WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, created_at);
CREATE INDEX IF NOT EXISTS orders_subscription ON orders (stripe_subscription);
-- Every Stripe payment that belongs to an order: the first one and each renewal.
CREATE TABLE IF NOT EXISTS payments (
    payment_intent TEXT PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    first INTEGER NOT NULL DEFAULT 0,
    amount INTEGER NOT NULL DEFAULT 0,
    refunded INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS subscriptions (
    stripe_id TEXT PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    cancel_at INTEGER,
    ended_at INTEGER,
    current_period_end INTEGER,
    updated_at INTEGER NOT NULL
);
-- Every Stripe dispute on an order's payments; the order shows the worst of them.
CREATE TABLE IF NOT EXISTS disputes (
    stripe_id TEXT PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS licences (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE COLLATE NOCASE,
    order_id INTEGER REFERENCES orders (id) ON DELETE SET NULL,
    product_id INTEGER REFERENCES products (id) ON DELETE SET NULL,
    variant_id INTEGER REFERENCES variants (id) ON DELETE SET NULL,
    customer_id INTEGER REFERENCES customers (id) ON DELETE SET NULL,
    -- NULL means unlimited activations.
    activation_limit INTEGER CHECK (activation_limit IS NULL OR activation_limit > 0),
    disabled INTEGER NOT NULL DEFAULT 0,
    -- refunded and disputed follow the order; seller is a choice only a seller can undo.
    disabled_reason TEXT CHECK (disabled_reason IN ('refunded', 'disputed', 'seller')),
    expires_at INTEGER,
    -- Gumroad counts verifications instead of activations.
    uses INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'keystall',
    external_id TEXT,
    ls_key_id INTEGER,
    created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS licences_external ON licences (source, external_id)
    WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS licences_order ON licences (order_id);
CREATE TABLE IF NOT EXISTS activations (
    id INTEGER PRIMARY KEY,
    licence_id INTEGER NOT NULL REFERENCES licences (id) ON DELETE CASCADE,
    instance_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activations_licence ON activations (licence_id);
-- Stripe events already handled, so a delivery that arrives twice is handled once.
CREATE TABLE IF NOT EXISTS stripe_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    result TEXT NOT NULL,
    processed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS magic_links (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE TABLE IF NOT EXISTS customer_sessions (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    send_after INTEGER NOT NULL,
    sent_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (sent_at, send_after);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT ''
);
`;

export type Params = Record<string, SQLInputValue>;

/** A SQLite database with statement caching and nestable transactions. */
export class Db {
    readonly sql: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private depth = 0;

    constructor(path: string) {
        this.sql = new DatabaseSync(path);
        this.sql.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
        if (path !== ":memory:") {
            // It holds buyers' addresses, licence keys and the signing key: owner only. SQLite
            // gives its WAL and shared-memory files the same permissions.
            chmodSync(path, 0o600);
            this.sql.exec("PRAGMA journal_mode = WAL;");
        }
        this.sql.exec(SCHEMA);
        const app = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'app'");
        if (app === undefined) {
            this.run("INSERT INTO meta (key, value) VALUES ('app', $app), ('schema', '1')", {
                app: APP_ID,
            });
        } else if (app.value !== APP_ID) {
            throw new Error(`${path} belongs to another application`);
        }
        if (this.meta("secret") === null) this.setMeta("secret", randomBytes(32).toString("hex"));
    }

    private prepare(sql: string): StatementSync {
        let stmt = this.statements.get(sql);
        if (stmt === undefined) {
            stmt = this.sql.prepare(sql);
            this.statements.set(sql, stmt);
        }
        return stmt;
    }

    get<T>(sql: string, params: Params = {}): T | undefined {
        return this.prepare(sql).get(params) as T | undefined;
    }

    all<T>(sql: string, params: Params = {}): T[] {
        return this.prepare(sql).all(params) as T[];
    }

    run(sql: string, params: Params = {}): { changes: number; id: number } {
        const r = this.prepare(sql).run(params);
        return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
    }

    meta(key: string): string | null {
        return (
            this.get<{ value: string }>("SELECT value FROM meta WHERE key = $key", { key })
                ?.value ?? null
        );
    }

    setMeta(key: string, value: string): void {
        this.run(
            "INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            { key, value },
        );
    }

    /** Runs `fn` in a transaction (a savepoint when nested): all of it happens or none of it. */
    tx<T>(fn: () => T): T {
        return this.scoped(fn, false);
    }

    /** Runs `fn` and then undoes every change it made: a dry run with real validation. */
    rollback<T>(fn: () => T): T {
        return this.scoped(fn, true);
    }

    private scoped<T>(fn: () => T, undo: boolean): T {
        const name = `sp${this.depth}`;
        this.sql.exec(this.depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
        this.depth++;
        let result: T;
        try {
            result = fn();
            if (result instanceof Promise) throw new Error("a transaction can't wait for I/O");
        } catch (err) {
            this.depth--;
            this.abort(name);
            throw err;
        }
        this.depth--;
        if (undo) {
            this.abort(name);
            return result;
        }
        try {
            this.sql.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${name}`);
        } catch (err) {
            if (this.sql.isTransaction) this.abort(name);
            throw err;
        }
        return result;
    }

    private abort(name: string): void {
        if (this.depth === 0) this.sql.exec("ROLLBACK");
        else this.sql.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    }

    close(): void {
        this.statements.clear();
        this.sql.close();
    }
}
