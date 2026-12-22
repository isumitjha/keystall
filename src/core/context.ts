import type { Auth } from "../auth.ts";
import type { S3Config } from "../config.ts";
import type { Db } from "../db.ts";
import { ApiError, badRequest } from "../errors.ts";
import { ipKey, type Limiter, type LimitName } from "../limits.ts";
import type { StripeApi } from "../stripe.ts";
import { cleanLine, cleanText, normalizeEmail } from "../text.ts";

export interface Shop {
    name: string;
    /** Live mode takes real payments; anything else is Stripe's test mode. */
    live: boolean;
    tax: "exclusive" | "inclusive" | null;
    /** A custom domain for Stripe Checkout, which the buy form may also lead to. */
    checkoutDomain: string | null;
    downloadLinkHours: number;
    filesDir: string;
    s3: S3Config | null;
    webhookSecret: string | null;
}

export interface Ctx {
    db: Db;
    auth: Auth;
    limiter: Limiter;
    /** The server's public origin, for links in emails and Stripe redirects. */
    baseUrl: string;
    now: () => number;
    /** null until a Stripe key is configured: the shop shows products but can't sell. */
    stripe: StripeApi | null;
    shop: Shop;
    log: (message: string) => void;
}

/** Who is calling. The local CLI is the operator and may do anything a seller can. */
export type Principal =
    | { kind: "operator" }
    | { kind: "anonymous" }
    | { kind: "seller"; sellerId: number; via: "session" | "token" }
    | { kind: "customer"; email: string };

export interface SellerRow {
    id: number;
    email: string;
    password_hash: string;
    totp_secret: string;
    totp_last_step: number;
    created_at: number;
}

export interface Viewer {
    principal: Principal;
    seller: SellerRow | null;
    ip: string;
}

export type P = Record<string, unknown>;

export const isSeller = (v: Viewer) => v.principal.kind === "operator" || v.seller !== null;

export function customerEmail(v: Viewer): string {
    if (v.principal.kind !== "customer")
        throw new ApiError(401, "open the link from your email first");
    return v.principal.email;
}

/** Who did it, for the audit log. */
export function actor(v: Viewer): string {
    if (v.principal.kind === "operator") return "operator";
    if (v.seller) return `seller:${v.seller.email}`;
    if (v.principal.kind === "customer") return `customer:${v.principal.email}`;
    return "anonymous";
}

export function audit(ctx: Ctx, who: string, action: string, subject = "", detail: unknown = "") {
    ctx.db.run(
        "INSERT INTO audit (at, actor, action, subject, detail) VALUES ($at, $actor, $action, $subject, $detail)",
        {
            at: ctx.now(),
            actor: who,
            action,
            subject,
            detail: typeof detail === "string" ? detail : JSON.stringify(detail),
        },
    );
}

/** Rate limits apply to everyone except sellers and the local CLI. */
export function limit(ctx: Ctx, v: Viewer, name: LimitName, key = ipKey(v.ip)): void {
    if (isSeller(v)) return;
    ctx.limiter.take(name, key);
}

export const iso = (ms: number | null | undefined) =>
    ms === null || ms === undefined ? null : new Date(ms).toISOString();

/** A one-line field: trimmed, whitespace collapsed, within its length limits. */
export function line(value: unknown, field: string, min: number, max: number): string {
    const s = cleanLine(String(value ?? ""));
    if (s.length < min)
        throw badRequest(
            min <= 1 ? `${field} is required` : `${field} must be at least ${min} characters`,
        );
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

/** A multi-line field. */
export function text(value: unknown, field: string, max: number): string {
    const s = cleanText(String(value ?? ""));
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

export function email(value: unknown): string {
    const e = normalizeEmail(String(value ?? ""));
    if (e === null) throw badRequest("email is not a valid address");
    return e;
}

/** The customer with this address, created if needed. */
export function customerId(ctx: Ctx, address: string, name: string | null): number {
    const found = ctx.db.get<{ id: number; name: string | null }>(
        "SELECT id, name FROM customers WHERE email = $e",
        { e: address },
    );
    if (found) {
        if (name && !found.name)
            ctx.db.run("UPDATE customers SET name = $n WHERE id = $id", { n: name, id: found.id });
        return found.id;
    }
    return ctx.db.run("INSERT INTO customers (email, name, created_at) VALUES ($e, $n, $now)", {
        e: address,
        n: name,
        now: ctx.now(),
    }).id;
}
