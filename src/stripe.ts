import { createHmac, timingSafeEqual } from "node:crypto";

// The parts of Stripe's API that keystall uses, over plain HTTPS with the seller's own secret
// key. Requests pin an API version, so the objects read here keep the shape this code expects
// whatever the account's default version is (docs.stripe.com/api/versioning).

export const STRIPE_VERSION = "2026-11-18.endive";

export type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;
export type StripeObject = Record<string, unknown>;

export class StripeError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/** Stripe object IDs: a prefix, an underscore, then letters, digits and underscores. */
const ID = /^[a-z]{2,8}_[A-Za-z0-9_]{6,250}$/;

export function isStripeId(value: unknown, prefix: string): value is string {
    return typeof value === "string" && ID.test(value) && value.startsWith(`${prefix}_`);
}

/** Stripe's form encoding: nested objects and arrays become a[b][0][c]=value. */
export function formEncode(params: Record<string, unknown>): URLSearchParams {
    const out = new URLSearchParams();
    const walk = (value: unknown, key: string) => {
        if (value === undefined || value === null) return;
        if (Array.isArray(value)) {
            for (const [i, v] of value.entries()) walk(v, `${key}[${i}]`);
        } else if (typeof value === "object")
            for (const [k, v] of Object.entries(value)) walk(v, key ? `${key}[${k}]` : k);
        else out.append(key, String(value));
    };
    walk(params, "");
    return out;
}

export class StripeApi {
    private readonly key: string;
    private readonly base: string;
    private readonly fetch: FetchLike;

    constructor(o: { secretKey: string; apiBase: string; fetch?: FetchLike }) {
        this.key = o.secretKey;
        this.base = o.apiBase.replace(/\/+$/, "");
        this.fetch = o.fetch ?? fetch;
    }

    private async request(
        method: "GET" | "POST",
        path: string,
        params: Record<string, unknown> = {},
        idempotencyKey?: string,
    ): Promise<StripeObject> {
        const url = new URL(this.base + path);
        const form = formEncode(params);
        if (method === "GET") for (const [k, v] of form) url.searchParams.append(k, v);
        const headers: Record<string, string> = {
            authorization: `Bearer ${this.key}`,
            "stripe-version": STRIPE_VERSION,
            accept: "application/json",
        };
        if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
        if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
        let res: Response;
        try {
            res = await this.fetch(url, {
                method,
                headers,
                redirect: "error",
                // Webhook handlers wait for these, and Stripe gives up on a slow endpoint.
                signal: AbortSignal.timeout(10_000),
                ...(method === "POST" ? { body: form.toString() } : {}),
            });
        } catch (err) {
            throw new StripeError(502, `Stripe could not be reached: ${(err as Error).message}`);
        }
        let data: unknown;
        try {
            data = await res.json();
        } catch {
            throw new StripeError(502, `Stripe answered ${res.status} without JSON`);
        }
        if (!res.ok) {
            const message =
                (data as { error?: { message?: unknown } }).error?.message ?? `HTTP ${res.status}`;
            throw new StripeError(res.status, `Stripe: ${String(message).slice(0, 300)}`);
        }
        if (typeof data !== "object" || data === null)
            throw new StripeError(502, "Stripe: bad answer");
        return data as StripeObject;
    }

    private retrieve(kind: string, prefix: string, id: unknown, params = {}) {
        if (!isStripeId(id, prefix)) throw new StripeError(400, `not a Stripe ${kind} ID`);
        return this.request("GET", `/v1/${kind}/${id}`, params);
    }

    createCheckoutSession(params: Record<string, unknown>, idempotencyKey: string) {
        return this.request("POST", "/v1/checkout/sessions", params, idempotencyKey);
    }

    retrieveCheckoutSession(id: unknown) {
        return this.retrieve("checkout/sessions", "cs", id);
    }

    retrieveSubscription(id: unknown) {
        return this.retrieve("subscriptions", "sub", id);
    }

    retrieveCharge(id: unknown) {
        return this.retrieve("charges", "ch", id);
    }

    retrievePaymentIntent(id: unknown) {
        return this.retrieve("payment_intents", "pi", id);
    }

    retrieveDispute(id: unknown) {
        return this.retrieve("disputes", "dp", id);
    }

    retrieveInvoice(id: unknown) {
        return this.retrieve("invoices", "in", id);
    }

    /** The invoice a PaymentIntent paid, if any (subscriptions bill through invoices). */
    async invoiceForPaymentIntent(pi: string): Promise<string | null> {
        if (!isStripeId(pi, "pi")) return null;
        const list = await this.request("GET", "/v1/invoice_payments", {
            payment: { type: "payment_intent", payment_intent: pi },
            limit: 1,
        });
        const first = (list.data as StripeObject[] | undefined)?.[0];
        return typeof first?.invoice === "string" ? first.invoice : null;
    }
}

// --- webhook signatures -------------------------------------------------------------------

export class SignatureError extends Error {}

/** Five minutes, the tolerance Stripe's own libraries use. */
export const TOLERANCE_SECONDS = 300;

/**
 * Checks a Stripe-Signature header against the raw request body, as Stripe describes it
 * (docs.stripe.com/webhooks#verify-manually): HMAC-SHA256 of "t.body" with the endpoint's
 * secret, compared in constant time with every v1 entry, and a timestamp within the tolerance.
 */
export function verifyWebhook(
    payload: Buffer,
    header: string | null,
    secret: string,
    nowMs: number,
): void {
    if (header === null || header.length > 4096) throw new SignatureError("no Stripe-Signature");
    let t: string | null = null;
    const signatures: string[] = [];
    for (const part of header.split(",")) {
        const i = part.indexOf("=");
        if (i < 0) continue;
        const k = part.slice(0, i).trim();
        const v = part.slice(i + 1).trim();
        if (k === "t") t = v;
        else if (k === "v1") signatures.push(v);
    }
    if (t === null || !/^\d{1,12}$/.test(t) || signatures.length === 0) {
        throw new SignatureError("malformed Stripe-Signature");
    }
    const expected = createHmac("sha256", secret)
        .update(Buffer.concat([Buffer.from(`${t}.`), payload]))
        .digest();
    const match = signatures.some((s) => {
        if (!/^[0-9a-f]{64}$/.test(s)) return false;
        return timingSafeEqual(Buffer.from(s, "hex"), expected);
    });
    if (!match) throw new SignatureError("signature does not match");
    if (Math.abs(nowMs / 1000 - Number(t)) > TOLERANCE_SECONDS) {
        throw new SignatureError("timestamp outside the tolerance");
    }
}

/** A Stripe-Signature header for a payload: for tests and for the README's example. */
export function signWebhook(payload: string, secret: string, t: number): string {
    const sig = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
    return `t=${t},v1=${sig}`;
}
