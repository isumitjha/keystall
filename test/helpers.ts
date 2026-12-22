import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type App, openApp } from "../src/app.ts";
import { base32Decode, hotp, totpStep } from "../src/auth.ts";
import type { Principal, Shop } from "../src/core/context.ts";
import { signWebhook } from "../src/stripe.ts";

export const BASE = "https://shop.example.com";
export const WHSEC = "whsec_keystall_tests_only";
export const SECRET_KEY = "sk_test_fakekeyfortests";
export const OPERATOR: Principal = { kind: "operator" };
export const ANON: Principal = { kind: "anonymous" };

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
export type Answer = any;
type Obj = Record<string, unknown>;

/**
 * Stripe's API, in memory: the endpoints keystall calls, and the events a real account would
 * send, signed with the webhook secret. Objects change as they would in Stripe, so a test can
 * deliver events in any order and keystall reads back the current state.
 */
export class FakeStripe {
    readonly now: () => number;
    readonly objects = new Map<string, Obj>();
    readonly requests: { method: string; path: string; form: URLSearchParams; headers: Headers }[] =
        [];
    readonly invoicePayments: { invoice: string; pi: string }[] = [];
    /** Set to make every request fail as if Stripe were down. */
    down = false;
    /** Set to act as a live-mode account: sessions and events carry livemode: true. */
    live = false;
    /** Where Checkout pages are: Stripe's domain, or a custom domain set up in Stripe. */
    checkoutHost = "checkout.stripe.com";
    private seq = 0;
    private readonly idempotency = new Map<string, Obj>();

    constructor(now: () => number) {
        this.now = now;
    }

    id(prefix: string): string {
        return `${prefix}_test_${String(++this.seq).padStart(10, "0")}`;
    }

    private secs = () => Math.floor(this.now() / 1000);

    get(id: string): Obj {
        const o = this.objects.get(id);
        if (!o) throw new Error(`no fake object ${id}`);
        return o;
    }

    fetch = async (url: URL, init: RequestInit): Promise<Response> => {
        const headers = new Headers(init.headers);
        const method = init.method ?? "GET";
        const form = new URLSearchParams(method === "GET" ? url.search : String(init.body ?? ""));
        this.requests.push({ method, path: url.pathname, form, headers });
        const answer = (status: number, body: unknown) =>
            new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
            });
        if (this.down) return answer(500, { error: { message: "fake outage" } });
        if (headers.get("authorization") !== `Bearer ${SECRET_KEY}`)
            return answer(401, { error: { message: "bad key" } });
        if (!headers.get("stripe-version"))
            return answer(400, { error: { message: "no version" } });
        if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
            const key = headers.get("idempotency-key") ?? "";
            const again = this.idempotency.get(key);
            if (again) return answer(200, again);
            const session = this.createSession(form);
            this.idempotency.set(key, session);
            return answer(200, session);
        }
        if (method === "GET" && url.pathname === "/v1/invoice_payments") {
            const pi = form.get("payment[payment_intent]");
            const data = this.invoicePayments
                .filter((p) => p.pi === pi)
                .map((p) => ({
                    object: "invoice_payment",
                    invoice: p.invoice,
                    payment: { type: "payment_intent", payment_intent: p.pi },
                }));
            return answer(200, { object: "list", data, has_more: false });
        }
        const m =
            /^\/v1\/(?:checkout\/sessions|subscriptions|charges|payment_intents|disputes|invoices)\/([\w]+)$/.exec(
                url.pathname,
            );
        if (method === "GET" && m) {
            const o = this.objects.get(m[1] as string);
            return o
                ? answer(200, structuredClone(o))
                : answer(404, { error: { message: `No such object: '${m[1]}'` } });
        }
        return answer(404, { error: { message: `unknown route ${method} ${url.pathname}` } });
    };

    private createSession(form: URLSearchParams): Obj {
        const id = this.id("cs");
        const amount = Number(form.get("line_items[0][price_data][unit_amount]"));
        const meta = (prefix: string) =>
            Object.fromEntries(
                [...form]
                    .filter(([k]) => k.startsWith(`${prefix}[`))
                    .map(([k, v]) => [k.slice(prefix.length + 1, -1), v]),
            );
        const session: Obj = {
            id,
            object: "checkout.session",
            url: `https://${this.checkoutHost}/c/pay/${id}`,
            status: "open",
            payment_status: "unpaid",
            mode: form.get("mode"),
            amount_subtotal: amount,
            amount_total: amount,
            currency: form.get("line_items[0][price_data][currency]"),
            client_reference_id: form.get("client_reference_id"),
            customer_email: form.get("customer_email"),
            customer_details: null,
            metadata: meta("metadata"),
            livemode: this.live,
            payment_intent: null,
            subscription: null,
            invoice: null,
            total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0 },
            _pi_metadata: meta("payment_intent_data[metadata]"),
            _sub_metadata: meta("subscription_data[metadata]"),
            _interval: form.get("line_items[0][price_data][recurring][interval]"),
        };
        this.objects.set(id, session);
        return session;
    }

    event(type: string, object: Obj): Obj {
        return {
            id: this.id("evt"),
            object: "event",
            type,
            livemode: this.live,
            created: this.secs(),
            data: { object: structuredClone(object) },
        };
    }

    private charge(pi: Obj, amount: number): Obj {
        const ch: Obj = {
            id: this.id("ch"),
            object: "charge",
            amount,
            amount_refunded: 0,
            refunded: false,
            disputed: false,
            payment_intent: pi.id,
        };
        this.objects.set(ch.id as string, ch);
        pi.latest_charge = ch.id;
        return ch;
    }

    private intent(amount: number, metadata: Obj): Obj {
        const pi: Obj = {
            id: this.id("pi"),
            object: "payment_intent",
            amount,
            status: "succeeded",
            metadata,
            latest_charge: null,
        };
        this.objects.set(pi.id as string, pi);
        return pi;
    }

    private invoice(sub: string, amount: number, reason: string): { invoice: Obj; charge: Obj } {
        const pi = this.intent(amount, {});
        const charge = this.charge(pi, amount);
        const invoice: Obj = {
            id: this.id("in"),
            object: "invoice",
            billing_reason: reason,
            amount_paid: amount,
            status: "paid",
            parent: { type: "subscription_details", subscription_details: { subscription: sub } },
        };
        this.objects.set(invoice.id as string, invoice);
        this.invoicePayments.push({ invoice: invoice.id as string, pi: pi.id as string });
        return { invoice, charge };
    }

    /** The buyer pays on the Checkout page. Returns the checkout.session.completed event. */
    pay(
        sessionId: string,
        buyer = { email: "buyer@example.org", name: "Buyer" },
        o: { tax?: number; asyncPending?: boolean } = {},
    ): Obj {
        const s = this.get(sessionId);
        const tax = o.tax ?? 0;
        s.status = "complete";
        s.customer_details = buyer;
        s.amount_total = (s.amount_subtotal as number) + tax;
        s.total_details = { amount_discount: 0, amount_shipping: 0, amount_tax: tax };
        if (s.mode === "payment") {
            const pi = this.intent(s.amount_total as number, s._pi_metadata as Obj);
            s.payment_intent = pi.id;
            if (o.asyncPending) pi.status = "processing";
            else this.charge(pi, s.amount_total as number);
        } else {
            const sub: Obj = {
                id: this.id("sub"),
                object: "subscription",
                status: "active",
                metadata: s._sub_metadata,
                cancel_at: null,
                ended_at: null,
                items: { data: [{ current_period_end: this.secs() + 30 * 86_400 }] },
            };
            this.objects.set(sub.id as string, sub);
            const { invoice } = this.invoice(
                sub.id as string,
                s.amount_total as number,
                "subscription_create",
            );
            s.subscription = sub.id;
            s.invoice = invoice.id;
        }
        s.payment_status = o.asyncPending ? "unpaid" : "paid";
        return this.event("checkout.session.completed", s);
    }

    asyncSucceeded(sessionId: string): Obj {
        const s = this.get(sessionId);
        s.payment_status = "paid";
        const pi = this.get(s.payment_intent as string);
        pi.status = "succeeded";
        this.charge(pi, s.amount_total as number);
        return this.event("checkout.session.async_payment_succeeded", s);
    }

    asyncFailed(sessionId: string): Obj {
        const s = this.get(sessionId);
        (this.get(s.payment_intent as string) as Obj).status = "requires_payment_method";
        return this.event("checkout.session.async_payment_failed", s);
    }

    expire(sessionId: string): Obj {
        const s = this.get(sessionId);
        s.status = "expired";
        return this.event("checkout.session.expired", s);
    }

    chargeOf(sessionId: string): string {
        const s = this.get(sessionId);
        if (s.payment_intent) return this.get(s.payment_intent as string).latest_charge as string;
        const pi = this.invoicePayments.find((p) => p.invoice === s.invoice)?.pi as string;
        return this.get(pi).latest_charge as string;
    }

    refund(chargeId: string, amount?: number): Obj {
        const ch = this.get(chargeId);
        ch.amount_refunded = Math.min(
            ch.amount as number,
            (ch.amount_refunded as number) + (amount ?? (ch.amount as number)),
        );
        ch.refunded = ch.amount_refunded === ch.amount;
        return this.event("charge.refunded", ch);
    }

    dispute(chargeId: string): Obj {
        const ch = this.get(chargeId);
        ch.disputed = true;
        const dp: Obj = {
            id: this.id("dp"),
            object: "dispute",
            charge: chargeId,
            payment_intent: ch.payment_intent,
            status: "needs_response",
        };
        this.objects.set(dp.id as string, dp);
        return this.event("charge.dispute.created", dp);
    }

    closeDispute(disputeId: string, status: "won" | "lost"): Obj {
        const dp = this.get(disputeId);
        dp.status = status;
        return this.event("charge.dispute.closed", dp);
    }

    renew(subId: string): { paid: Obj; charge: string } {
        const sub = this.get(subId);
        const items = (sub.items as { data: Obj[] }).data;
        (items[0] as Obj).current_period_end =
            ((items[0] as Obj).current_period_end as number) + 30 * 86_400;
        sub.status = "active";
        const { invoice, charge } = this.invoice(subId, 9900, "subscription_cycle");
        return { paid: this.event("invoice.paid", invoice), charge: charge.id as string };
    }

    failRenewal(subId: string): Obj {
        const sub = this.get(subId);
        sub.status = "past_due";
        return this.event("invoice.payment_failed", {
            id: this.id("in"),
            object: "invoice",
            parent: { subscription_details: { subscription: subId } },
        });
    }

    cancel(subId: string): Obj {
        const sub = this.get(subId);
        sub.status = "canceled";
        sub.ended_at = this.secs();
        return this.event("customer.subscription.deleted", sub);
    }

    signed(event: Obj, t = this.secs(), secret = WHSEC): { body: string; signature: string } {
        const body = JSON.stringify(event);
        return { body, signature: signWebhook(body, secret, t) };
    }
}

export interface World {
    app: App;
    now: { ms: number };
    stripe: FakeStripe;
    files: string;
    /** Calls an API operation as `who`, from `ip`. */
    call: (
        who: Principal,
        op: string,
        params?: Record<string, unknown>,
        ip?: string,
    ) => Promise<{ status: number; data: Answer; retryAfter?: number }>;
    /** Delivers a signed Stripe event to the webhook endpoint. */
    deliver: (
        event: Obj,
        o?: { t?: number; secret?: string; body?: string },
    ) => Promise<{ status: number; data: Answer }>;
    /** Starts a checkout through the API, as a buyer would. */
    checkout: (
        params: Record<string, unknown>,
        ip?: string,
    ) => Promise<{ session: string; ref: string }>;
    outbox: () => { to_addr: string; subject: string; body: string }[];
}

/**
 * A shop with a fake Stripe and files in a temporary directory:
 * - "app": licence keys; variants "personal" (one-time, $29, 2 activations, 3 downloads)
 *   and "team" (monthly subscription, $99, 5 activations), and a file app.zip
 * - "ebook": pay what you want, at least $5, suggested $10, no keys, a file book.pdf
 */
export async function world(shop: Partial<Shop> = {}): Promise<World> {
    const now = { ms: Date.UTC(2026, 11, 1, 12) };
    const stripe = new FakeStripe(() => now.ms);
    const files = mkdtempSync(join(tmpdir(), "keystall-files-"));
    mkdirSync(join(files, "app"));
    writeFileSync(join(files, "app", "app.zip"), "ZIPDATA-app");
    writeFileSync(join(files, "book.pdf"), "%PDF-book");
    const app = openApp({
        dbPath: ":memory:",
        baseUrl: BASE,
        now: () => now.ms,
        stripe: { secretKey: SECRET_KEY, apiBase: "https://api.stripe.com", fetch: stripe.fetch },
        shop: { name: "Acme Apps", webhookSecret: WHSEC, filesDir: files, ...shop },
    });
    const call: World["call"] = (who, op, params = {}, ip = "203.0.113.9") =>
        app.api.call(who, ip, op, params) as Promise<{
            status: number;
            data: Answer;
            retryAfter?: number;
        }>;
    const ok = async (op: string, params: Record<string, unknown>) => {
        const r = await call(OPERATOR, op, params);
        if (r.status >= 400) throw new Error(`setup ${op} failed: ${JSON.stringify(r.data)}`);
        return r.data;
    };
    await ok("createProduct", {
        name: "App",
        slug: "app",
        licenceKeys: true,
        status: "published",
        description: "A desktop app.",
    });
    await ok("createVariant", {
        product: "app",
        name: "Personal",
        slug: "personal",
        amount: 2900,
        activationLimit: 2,
        downloadLimit: 3,
    });
    await ok("createVariant", {
        product: "app",
        name: "Team",
        slug: "team",
        amount: 9900,
        interval: "month",
        activationLimit: 5,
    });
    await ok("addFile", { product: "app", location: "app/app.zip" });
    await ok("createProduct", { name: "Ebook", slug: "ebook", status: "published" });
    await ok("createVariant", {
        product: "ebook",
        name: "Default",
        slug: "default",
        priceType: "pwyw",
        amount: 1000,
        minAmount: 500,
    });
    await ok("addFile", { product: "ebook", location: "book.pdf" });
    const deliver: World["deliver"] = async (event, o = {}) => {
        const signed = stripe.signed(event, o.t, o.secret);
        const res = await app.web.handle(
            new Request(`${BASE}/stripe/webhook`, {
                method: "POST",
                headers: {
                    "stripe-signature": signed.signature,
                    "content-type": "application/json",
                },
                body: o.body ?? signed.body,
            }),
            "198.51.100.200",
        );
        return { status: res.status, data: await res.json() };
    };
    const checkout: World["checkout"] = async (params, ip) => {
        const r = await call(ANON, "createCheckout", params, ip);
        if (r.status !== 201) throw new Error(`checkout failed: ${JSON.stringify(r.data)}`);
        const session = /\/pay\/(cs_\w+)$/.exec(r.data.url)?.[1] as string;
        return { session, ref: r.data.order.ref };
    };
    return {
        app,
        now,
        stripe,
        files,
        call,
        deliver,
        checkout,
        outbox: () =>
            app.db.all(
                "SELECT to_addr, subject, body FROM outbox WHERE sent_at IS NULL ORDER BY id",
            ),
    };
}

/** Buys `variant` of "app" and delivers the payment event; returns the order and its key. */
export async function buy(w: World, variant = "personal", email = "buyer@example.org") {
    const { session, ref } = await w.checkout({ product: "app", variant });
    const r = await w.deliver(w.stripe.pay(session, { email, name: "Buyer" }));
    if (r.status !== 200) throw new Error(`payment event failed: ${JSON.stringify(r.data)}`);
    const order = (await w.call(OPERATOR, "getOrder", { order: ref })).data.order;
    return { session, ref, order, key: order.licences[0]?.key as string };
}

/** POSTs to a licence endpoint the way apps do: form-encoded. */
export async function licenceCall(
    w: World,
    path: string,
    fields: Record<string, string>,
    ip = "192.0.2.10",
) {
    const res = await w.app.web.handle(
        new Request(`${BASE}${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/x-www-form-urlencoded",
                accept: "application/json",
            },
            body: new URLSearchParams(fields).toString(),
        }),
        ip,
    );
    return { status: res.status, body: (await res.json()) as Answer, headers: res.headers };
}

/** The current code from a TOTP secret, as an authenticator app shows it. */
export const totpNow = (secret: string, ms: number) => hotp(base32Decode(secret), totpStep(ms));

/** A browser with a cookie jar, talking to the server's handler directly (no port is bound). */
export class Browser {
    readonly cookies = new Map<string, string>();
    readonly app: App;
    readonly ip: string;
    lastHtml = "";

    constructor(app: App, ip = "198.51.100.7") {
        this.app = app;
        this.ip = ip;
    }

    async request(path: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);
        if (this.cookies.size > 0)
            headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
        const res = await this.app.web.handle(
            new Request(`${BASE}${path}`, { ...init, headers }),
            this.ip,
        );
        for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(";");
            const [name, value] = (pair as string).split("=") as [string, string];
            if (/Max-Age=0/.test(c)) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
        return res;
    }

    async get(path: string): Promise<Response> {
        const res = await this.request(path);
        if ((res.headers.get("content-type") ?? "").startsWith("text/html"))
            this.lastHtml = await res.clone().text();
        return res;
    }

    csrf(): string {
        const m = /name="_csrf" value="([^"]+)"/.exec(this.lastHtml);
        if (!m) throw new Error("no CSRF token on the last page");
        return m[1] as string;
    }

    post(path: string, form: Record<string, string>, headers: Record<string, string> = {}) {
        return this.request(path, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: new URLSearchParams(form).toString(),
        });
    }
}

/** Creates a seller and signs a browser in with password and TOTP; returns the credentials. */
export async function sellerBrowser(w: World, email = "seller@example.com") {
    const creds = (await w.call(OPERATOR, "createSeller", { email })).data;
    const b = new Browser(w.app);
    await b.get("/admin/login");
    const res = await b.post("/admin/login", {
        _csrf: b.csrf(),
        email,
        password: creds.password,
        code: totpNow(creds.totpSecret, w.now.ms),
    });
    if (res.status !== 303) throw new Error(`seller sign-in failed: ${res.status}`);
    // The next code: a TOTP step can only be used once.
    w.now.ms += 30_000;
    return { b, creds };
}
