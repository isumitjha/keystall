import { createReadStream, statSync } from "node:fs";
import { Readable } from "node:stream";
import type { Api, CallResult } from "./api.ts";
import { localPath, newSecret } from "./auth.ts";
import type { Principal } from "./core/context.ts";
import { authorizeDownload } from "./core/delivery.ts";
import { type GumroadAction, gumroadManage, gumroadVerify, lsLicence } from "./core/licences.ts";
import { orderByRef, ordersCsv, purchasesJson, syncSession } from "./core/orders.ts";
import { signIn } from "./core/sellers.ts";
import { receiveWebhook } from "./core/webhooks.ts";
import { ApiError } from "./errors.ts";
import { ipKey } from "./limits.ts";
import { parseMoney } from "./money.ts";
import { buildOpenApi } from "./openapi.ts";
import { BY_NAME, isChange, ORDER_STATUS } from "./operations.ts";
import * as pages from "./pages.ts";
import { isStripeId } from "./stripe.ts";
import { STYLE } from "./style.ts";

// No scripts at all; styles only from this server; forms post here, and the buy form's answer
// may redirect to Stripe's hosted Checkout, on Stripe's domain or the shop's own Checkout domain
// (form-action applies to that redirect too).
const securityHeaders = (checkoutOrigins: string[]): Record<string, string> => ({
    "content-security-policy": `default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self' ${checkoutOrigins.join(" ")}; frame-ancestors 'none'; base-uri 'none'`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
});

// Apps call the licence endpoints from anywhere, browsers included; no cookies are involved.
const CORS: Record<string, string> = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type, accept",
    "access-control-max-age": "600",
};

export interface WebOptions {
    api: Api;
    /** The public origin, such as https://shop.example.com. https turns on secure cookies. */
    baseUrl: string;
    log?: (message: string) => void;
}

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    cookies: Map<string, string>;
    setCookies: string[];
    csrfSeed: string;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });

const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const redirect = (to: string, status = 303) =>
    new Response(null, { status, headers: { location: to } });

const notAllowed = (allow: string) =>
    new Response("Method not allowed", { status: 405, headers: { allow } });

/**
 * Every route: the JSON API, the licence endpoints apps call, the Stripe webhook, downloads,
 * the storefront, the buyer's account pages and the seller's pages. Pages and forms call the
 * same API operations as any other client.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly baseUrl: string;
    private readonly log: (message: string) => void;
    private readonly openapi: string;
    private readonly checkoutOrigins: string[];
    private readonly securityHeaders: Record<string, string>;

    constructor(o: WebOptions) {
        this.api = o.api;
        this.baseUrl = o.baseUrl;
        this.origin = new URL(o.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.log = o.log ?? (() => {});
        this.openapi = JSON.stringify(buildOpenApi(o.baseUrl), null, 2);
        const domain = o.api.ctx.shop.checkoutDomain;
        this.checkoutOrigins = [
            "https://checkout.stripe.com",
            ...(domain === null ? [] : [`https://${domain}`]),
        ];
        this.securityHeaders = securityHeaders(this.checkoutOrigins);
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAgeSeconds: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        let res: Response;
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("ks_csrf"));
        const visit: Visit = {
            req,
            url: new URL(req.url),
            ip,
            cookies,
            setCookies: [],
            csrfSeed: seed && /^[\w-]{20,100}$/.test(seed) ? seed : "",
        };
        try {
            res = await this.route(visit);
        } catch (err) {
            if (err instanceof ApiError) {
                res = page(
                    err.status,
                    pages.messagePage(this.chrome(visit), "That didn't work", err.message),
                );
                if (err.retryAfter !== null) res.headers.set("retry-after", String(err.retryAfter));
            } else {
                this.log(
                    `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
                );
                res = new Response("Something went wrong.", {
                    status: 500,
                    headers: { "content-type": "text/plain" },
                });
            }
        }
        for (const [k, val] of Object.entries(this.securityHeaders)) res.headers.set(k, val);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of visit.setCookies) res.headers.append("set-cookie", c);
        return res;
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const method = v.req.method === "HEAD" ? "GET" : v.req.method;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css")
            return new Response(STYLE, {
                headers: {
                    "content-type": "text/css; charset=utf-8",
                    "cache-control": "public, max-age=3600",
                },
            });
        if (path === "/openapi.json")
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        if (path === "/api/orders.csv") return this.ordersCsv(v, method);
        if (path.startsWith("/api/")) return this.apiRequest(v, method, path);
        if (path === "/stripe/webhook")
            return method === "POST" ? this.webhook(v) : notAllowed("POST");
        const licence = /^\/v1\/licenses\/(activate|validate|deactivate)$/.exec(path);
        if (licence) return this.compat(v, licence[1] as "activate" | "validate" | "deactivate");
        if (path === "/v2/licenses/verify") return this.compat(v, "gumroad");
        const manage = /^\/v2\/licenses\/(enable|disable|decrement_uses_count)$/.exec(path);
        if (manage) return this.gumroadManage(v, manage[1] as GumroadAction);
        let segments: string[];
        try {
            segments = path.split("/").filter(Boolean).map(decodeURIComponent);
        } catch {
            return page(
                400,
                pages.messagePage(this.chrome(v), "Bad request", "That address is malformed."),
            );
        }
        const [first, second, third, ...more] = segments;
        if (first === "d" && second && third && more.length === 0) {
            // HEAD would count as a download, so only GET is served.
            return v.req.method === "GET" ? this.download(v, second, third) : notAllowed("GET");
        }
        if (first === "account") return this.account(v, method, segments.slice(1));
        if (first === "admin") return this.admin(v, method, segments.slice(1));
        if (first === "buy" && second && !third)
            return method === "POST" ? this.buy(v, second) : redirect(`/p/${second}`);
        if (method !== "GET") return notAllowed("GET");
        if (segments.length === 0) {
            const r = await this.call(v, { kind: "anonymous" }, "listProducts", {});
            return page(
                200,
                pages.homePage(
                    this.chrome(v),
                    (r.data as { products: pages.ProductJson[] }).products,
                ),
            );
        }
        if (first === "p" && second && !third) return this.productPage(v, second, null, 200);
        if (first === "thanks" && !second) return this.thanks(v);
        return page(404, pages.messagePage(this.chrome(v), "Not found", "There is no such page."));
    }

    private health(): Response {
        try {
            this.ctx.db.get("SELECT 1");
            return json(200, { status: "ok" });
        } catch {
            return json(503, { status: "unavailable" });
        }
    }

    // --- callers and CSRF -------------------------------------------------------------------

    private sellerToken = (v: Visit) => v.cookies.get(this.cookieName("ks_seller"));
    private customerToken = (v: Visit) => v.cookies.get(this.cookieName("ks_customer"));

    private seller(v: Visit): Principal | null {
        const id = this.ctx.auth.sessionSeller(this.sellerToken(v));
        return id === null ? null : { kind: "seller", sellerId: id, via: "session" };
    }

    private customer(v: Visit): Principal | null {
        const address = this.ctx.auth.customerEmail(this.customerToken(v));
        return address === null ? null : { kind: "customer", email: address };
    }

    private csrfData(v: Visit): string {
        return `${v.csrfSeed}\u0000${this.sellerToken(v) ?? ""}\u0000${this.customerToken(v) ?? ""}`;
    }

    /** A token for this browser's forms, bound to its CSRF cookie and its sessions. */
    private csrf(v: Visit): string {
        if (v.csrfSeed === "") {
            v.csrfSeed = newSecret(24);
            v.setCookies.push(this.cookie("ks_csrf", v.csrfSeed, 400 * 86_400));
        }
        return this.ctx.auth.sign("csrf", this.csrfData(v));
    }

    private csrfValid(v: Visit, token: string | null): boolean {
        return (
            v.csrfSeed !== "" &&
            token !== null &&
            this.ctx.auth.checkSigned("csrf", this.csrfData(v), token)
        );
    }

    /** Browsers say where a form or request came from; anything from another site is refused. */
    private sameOrigin(v: Visit): boolean {
        const origin = v.req.headers.get("origin");
        return origin === null || origin === this.origin;
    }

    private chrome(v: Visit): pages.Chrome {
        const seller = this.seller(v);
        const customer = this.customer(v);
        return {
            shop: this.ctx.shop.name,
            live: this.ctx.shop.live,
            csrf: this.csrf(v),
            seller: seller === null ? null : (this.api.viewer(seller, v.ip).seller?.email ?? null),
            customer: customer?.kind === "customer" ? customer.email : null,
            path: v.url.pathname + v.url.search,
        };
    }

    private call(
        v: Visit,
        principal: Principal,
        op: string,
        params: Record<string, unknown>,
        fromStrings = true,
    ): Promise<CallResult> {
        return this.api.call(principal, v.ip, op, params, fromStrings);
    }

    private async form(v: Visit): Promise<URLSearchParams | null> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        )
            return null;
        return new URLSearchParams(await v.req.text());
    }

    /** A form from one of this site's pages: same origin and a valid CSRF token, or null. */
    private async trustedForm(v: Visit): Promise<URLSearchParams | null> {
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return null;
        return form;
    }

    private expired(v: Visit, back: string): Response {
        return page(
            403,
            pages.messagePage(
                this.chrome(v),
                "Form expired",
                "Reload the page and try again.",
                back,
            ),
        );
    }

    // --- the JSON API -----------------------------------------------------------------------

    private async apiRequest(v: Visit, method: string, path: string): Promise<Response> {
        const found = this.api.match(method, path);
        if (found === null) return json(404, { error: "no such API route" });
        if (found === "method") return json(405, { error: "method not allowed" });
        const { op, params } = found;
        const raw: Record<string, unknown> = { ...params };
        const auth = v.req.headers.get("authorization");
        const principal = this.apiCaller(v);
        if (principal === null)
            return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
        if (isChange(op)) {
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            // Browser sessions need the page's CSRF token; API tokens are never sent by browsers.
            if (
                principal.kind !== "anonymous" &&
                auth === null &&
                !this.csrfValid(v, v.req.headers.get("x-csrf-token"))
            )
                return json(403, { error: "missing or wrong x-csrf-token header" });
            const body = await v.req.text();
            if (body.trim() !== "") {
                // A form on another site can't send JSON without asking first, and we never say yes.
                if (!(v.req.headers.get("content-type") ?? "").startsWith("application/json"))
                    return json(415, { error: "send JSON with content-type application/json" });
                let parsed: unknown;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    return json(400, { error: "the body is not valid JSON" });
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
                    return json(400, { error: "the body must be a JSON object" });
                for (const [k, val] of Object.entries(parsed)) {
                    if (k === "__proto__")
                        return json(400, { error: "unknown parameter __proto__" });
                    if (!Object.hasOwn(params, k)) raw[k] = val;
                }
            }
            for (const [k, val] of v.url.searchParams) {
                if (k !== "dryRun") return json(400, { error: `unknown query parameter ${k}` });
                raw.dryRun = val === "true";
            }
        } else {
            for (const [k, val] of v.url.searchParams) {
                if (k === "__proto__") return json(400, { error: "unknown parameter __proto__" });
                if (!Object.hasOwn(params, k)) raw[k] = val;
            }
        }
        const r = await this.api.call(principal, v.ip, op.name, raw);
        return json(r.status, r.data, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
    }

    /** Who calls the API: an API token if one is sent (null if it is wrong), else the session. */
    private apiCaller(v: Visit): Principal | null {
        const auth = v.req.headers.get("authorization");
        if (auth === null) return this.seller(v) ?? this.customer(v) ?? { kind: "anonymous" };
        const id = auth.startsWith("Bearer ")
            ? this.ctx.auth.apiTokenSeller(auth.slice(7).trim())
            : null;
        return id === null ? null : { kind: "seller", sellerId: id, via: "token" };
    }

    /** Every order as CSV, for a seller's session or API token: GET /api/orders.csv?status=paid */
    private ordersCsv(v: Visit, method: string): Response {
        if (method !== "GET") return notAllowed("GET");
        const principal = this.apiCaller(v);
        if (principal === null)
            return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
        const viewer = this.api.viewer(principal, v.ip);
        if (viewer.seller === null) return json(401, { error: "sign in first" });
        const status = v.url.searchParams.get("status") || null;
        if (status !== null && !(ORDER_STATUS as readonly string[]).includes(status))
            return json(400, { error: `status must be one of ${ORDER_STATUS.join(", ")}` });
        return new Response(ordersCsv(this.ctx, viewer, status), {
            headers: {
                "content-type": "text/csv; charset=utf-8",
                "content-disposition": `attachment; filename="orders${status ? `-${status}` : ""}.csv"`,
            },
        });
    }

    // --- Stripe, licences and downloads -----------------------------------------------------

    private async webhook(v: Visit): Promise<Response> {
        const body = Buffer.from(await v.req.arrayBuffer());
        const r = await receiveWebhook(this.ctx, body, v.req.headers.get("stripe-signature"));
        if (r.status === 200) this.api.afterCommit();
        return json(r.status, r.data);
    }

    /** A licence call's fields: the query string, then a form-encoded or JSON body. */
    private async compatParams(v: Visit): Promise<Record<string, unknown> | null> {
        const params: Record<string, unknown> = Object.fromEntries(v.url.searchParams);
        const type = v.req.headers.get("content-type") ?? "";
        const body = await v.req.text();
        if (type.startsWith("application/json") && body.trim() !== "") {
            try {
                const parsed: unknown = JSON.parse(body);
                if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
                    for (const [k, val] of Object.entries(parsed))
                        if (k !== "__proto__")
                            params[k] = typeof val === "string" ? val : String(val);
                }
            } catch {
                return null;
            }
        } else {
            for (const [k, val] of new URLSearchParams(body)) params[k] = val;
        }
        return params;
    }

    private async compat(
        v: Visit,
        kind: "activate" | "validate" | "deactivate" | "gumroad",
    ): Promise<Response> {
        if (v.req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
        if (v.req.method !== "POST")
            return json(405, { error: "method not allowed" }, { ...CORS, allow: "POST" });
        const params = await this.compatParams(v);
        if (params === null) return json(400, { error: "the body is not valid JSON" }, CORS);
        try {
            const r =
                kind === "gumroad"
                    ? gumroadVerify(this.ctx, v.ip, params)
                    : lsLicence(this.ctx, kind, v.ip, params);
            return json(r.status, r.body, CORS);
        } catch (err) {
            if (err instanceof ApiError)
                return json(
                    err.status,
                    { error: err.message },
                    {
                        ...CORS,
                        ...(err.retryAfter ? { "retry-after": String(err.retryAfter) } : {}),
                    },
                );
            throw err;
        }
    }

    /**
     * Gumroad's calls for the seller's own servers. They carry an access token, here one of the
     * seller's API tokens, so browsers get no CORS headers: the token must not be in a web page.
     */
    private async gumroadManage(v: Visit, action: GumroadAction): Promise<Response> {
        if (v.req.method !== "PUT") return notAllowed("PUT");
        const params = await this.compatParams(v);
        if (params === null) return json(400, { error: "the body is not valid JSON" });
        const auth = v.req.headers.get("authorization") ?? "";
        const token = auth.startsWith("Bearer ")
            ? auth.slice(7).trim()
            : String(params.access_token ?? "");
        const sellerId = this.ctx.auth.apiTokenSeller(token);
        if (sellerId === null) {
            try {
                this.ctx.limiter.take("licenceIp", ipKey(v.ip));
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
                const wait = { "retry-after": String(err.retryAfter ?? 60) };
                return json(err.status, { success: false, message: err.message }, wait);
            }
            return json(401, { success: false, message: "The access token is not valid." });
        }
        const r = gumroadManage(this.ctx, sellerId, action, params);
        return json(r.status, r.body);
    }

    private download(v: Visit, ref: string, file: string): Response {
        const q = v.url.searchParams;
        let target: ReturnType<typeof authorizeDownload>;
        try {
            target = authorizeDownload(this.ctx, v.ip, ref, file, q.get("e"), q.get("s"));
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            return page(
                err.status,
                pages.messagePage(this.chrome(v), "Download unavailable", err.message, "/account"),
            );
        }
        if (target.kind === "redirect") return redirect(target.url, 302);
        const size = statSync(target.path).size;
        const ascii = target.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
        return new Response(Readable.toWeb(createReadStream(target.path)) as ReadableStream, {
            headers: {
                "content-type": "application/octet-stream",
                "content-length": String(size),
                "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(target.name)}`,
            },
        });
    }

    // --- the storefront ---------------------------------------------------------------------

    private viewerFor(v: Visit): Principal {
        return this.seller(v) ?? { kind: "anonymous" };
    }

    private async productPage(
        v: Visit,
        slug: string,
        error: string | null,
        status: number,
    ): Promise<Response> {
        const r = await this.call(v, this.viewerFor(v), "getProduct", { product: slug });
        if (r.status !== 200)
            return page(
                r.status,
                pages.messagePage(this.chrome(v), "Not found", (r.data as { error: string }).error),
            );
        return page(
            status,
            pages.productPage(
                this.chrome(v),
                (r.data as { product: pages.ProductJson }).product,
                error,
            ),
        );
    }

    /**
     * The buy form, on the product page or embedded on another site: no session is involved, so
     * it needs no CSRF token. Only choices are sent; the price comes from the catalog.
     */
    private async buy(v: Visit, slug: string): Promise<Response> {
        const form = (await this.form(v)) ?? new URLSearchParams();
        const who = this.viewerFor(v);
        const product = await this.call(v, who, "getProduct", { product: slug });
        if (product.status !== 200) return this.productPage(v, slug, null, product.status);
        const variants = (product.data as { product: pages.ProductJson }).product.variants.filter(
            (x) => !x.archived,
        );
        const variant =
            variants.find((x) => x.slug === form.get("variant")) ??
            (variants.length === 1 ? variants[0] : undefined);
        const params: Record<string, unknown> = { product: slug };
        if (variant) params.variant = variant.slug;
        const price = (form.get("price") ?? "").trim();
        if (variant?.priceType === "pwyw" && price !== "") {
            const amount = parseMoney(price, variant.currency);
            if (amount === null)
                return this.productPage(
                    v,
                    slug,
                    "Enter the price as a number, such as 12.50.",
                    400,
                );
            params.amount = amount;
        }
        for (const field of ["code", "email"]) {
            const value = (form.get(field) ?? "").trim();
            if (value !== "") params[field] = value;
        }
        const r = await this.call(v, who, "createCheckout", params, false);
        if (r.status >= 400)
            return this.productPage(v, slug, (r.data as { error: string }).error, r.status);
        const url = (r.data as { url: string }).url;
        const target = new URL(url);
        // A free order goes to the thank-you page here. A Checkout page anywhere the content
        // security policy doesn't allow would be blocked by the browser without a word.
        if (target.origin !== this.origin && !this.checkoutOrigins.includes(target.origin)) {
            this.log(
                `Stripe sent a buyer to ${target.host}, which the pages don't allow: set KEYSTALL_STRIPE_CHECKOUT_DOMAIN=${target.host}`,
            );
            return this.productPage(
                v,
                slug,
                "Checkout can't be opened right now. Please try again later.",
                502,
            );
        }
        return redirect(url);
    }

    private async thanks(v: Visit): Promise<Response> {
        const q = v.url.searchParams;
        const c = this.chrome(v);
        let order = null;
        const sessionId = q.get("session_id");
        if (sessionId !== null) {
            if (!isStripeId(sessionId, "cs"))
                return page(400, pages.messagePage(c, "Not found", "That checkout doesn't exist."));
            order =
                this.ctx.db.get<{ ref: string; status: string }>(
                    "SELECT ref, status FROM orders WHERE stripe_session = $s",
                    { s: sessionId },
                ) ?? null;
            if (order === null)
                return page(404, pages.messagePage(c, "Not found", "That checkout doesn't exist."));
            if (order.status === "pending") {
                // The webhook may not have arrived yet; ask Stripe directly (the same idempotent path).
                try {
                    this.ctx.limiter.take("thanksIp", ipKey(v.ip));
                    await syncSession(this.ctx, sessionId, "buyer");
                    this.api.afterCommit();
                } catch (err) {
                    this.log(
                        `thanks page could not confirm ${order.ref}: ${(err as Error).message}`,
                    );
                }
            }
        } else {
            const ref = q.get("order") ?? "";
            if (!this.ctx.auth.checkSigned("thanks", ref, q.get("t")))
                return page(404, pages.messagePage(c, "Not found", "That order doesn't exist."));
            order = { ref, status: "paid" };
        }
        const row = orderByRef(this.ctx, order.ref);
        if (row === null)
            return page(404, pages.messagePage(c, "Not found", "That order doesn't exist."));
        if (row.status === "pending") return page(200, pages.thanksPage(c, "pending", null));
        if (row.status !== "paid") return page(200, pages.thanksPage(c, "failed", null));
        // Keys and links show here for a day after payment; after that, the email and the account page.
        const fresh = row.paid_at !== null && this.ctx.now() - row.paid_at < 86_400_000;
        if (!fresh) return page(200, pages.thanksPage(c, "email", null));
        const [purchase] = purchasesJson(this.ctx, [row], 1);
        return page(
            200,
            pages.thanksPage(c, "show", (purchase ?? null) as pages.PurchaseJson | null),
        );
    }

    // --- the buyer's account ----------------------------------------------------------------

    private async account(v: Visit, method: string, rest: string[]): Promise<Response> {
        const [first, ...more] = rest;
        if (more.length > 0)
            return page(
                404,
                pages.messagePage(this.chrome(v), "Not found", "There is no such page."),
            );
        if (first === undefined) {
            if (method !== "GET") return notAllowed("GET");
            const customer = this.customer(v);
            if (customer === null)
                return page(
                    200,
                    pages.accountLoginPage(this.chrome(v), v.url.searchParams.get("sent") === "1"),
                );
            const r = await this.call(v, customer, "myPurchases", {});
            const d = r.data as { email: string; purchases: pages.PurchaseJson[] };
            return page(200, pages.purchasesPage(this.chrome(v), d.email, d.purchases));
        }
        if (first === "verify") {
            if (method === "GET") {
                const token = v.url.searchParams.get("token") ?? "";
                const valid =
                    token.length > 0 && token.length < 200 && this.ctx.auth.peekMagicLink(token);
                return page(valid ? 200 : 400, pages.verifyPage(this.chrome(v), token, valid));
            }
            if (method !== "POST") return notAllowed("GET, POST");
            const form = await this.trustedForm(v);
            if (form === null) return this.expired(v, "/account");
            const token = form.get("token") ?? "";
            const address =
                token.length > 0 && token.length < 200
                    ? this.ctx.auth.consumeMagicLink(token)
                    : null;
            if (address === null) return page(400, pages.verifyPage(this.chrome(v), "", false));
            this.ctx.auth.endCustomerSession(this.customerToken(v));
            v.setCookies.push(
                this.cookie("ks_customer", this.ctx.auth.createCustomerSession(address), 86_400),
            );
            return redirect("/account");
        }
        if (method !== "POST") return notAllowed("POST");
        const form = await this.trustedForm(v);
        if (form === null) return this.expired(v, "/account");
        if (first === "link") {
            const r = await this.call(v, { kind: "anonymous" }, "requestAccountLink", {
                email: form.get("email") ?? "",
            });
            if (r.status >= 400)
                return page(
                    r.status,
                    pages.accountLoginPage(
                        this.chrome(v),
                        false,
                        (r.data as { error: string }).error,
                    ),
                );
            this.api.afterCommit();
            return redirect("/account?sent=1");
        }
        if (first === "logout") {
            this.ctx.auth.endCustomerSession(this.customerToken(v));
            v.setCookies.push(this.cookie("ks_customer", "", 0));
            return redirect("/account");
        }
        if (first === "do") {
            const customer = this.customer(v);
            if (customer === null) return redirect("/account");
            const r = await this.call(v, customer, "deactivateMyInstance", {
                key: form.get("key") ?? "",
                instance: form.get("instance") ?? "",
            });
            if (r.status >= 400)
                return page(
                    r.status,
                    pages.messagePage(
                        this.chrome(v),
                        "That didn't work",
                        (r.data as { error: string }).error,
                        "/account",
                    ),
                );
            return redirect("/account");
        }
        return page(404, pages.messagePage(this.chrome(v), "Not found", "There is no such page."));
    }

    // --- the seller's pages -----------------------------------------------------------------

    private async admin(v: Visit, method: string, rest: string[]): Promise<Response> {
        const [first, second, ...more] = rest;
        if (first === "login" && !second) {
            if (method === "GET") return page(200, pages.adminLoginPage(this.chrome(v), null));
            if (method !== "POST") return notAllowed("GET, POST");
            const form = await this.trustedForm(v);
            if (form === null) return this.expired(v, "/admin/login");
            let sellerId: number;
            try {
                sellerId = signIn(
                    this.ctx,
                    v.ip,
                    form.get("email") ?? "",
                    form.get("password") ?? "",
                    form.get("code") ?? "",
                );
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
                return page(err.status, pages.adminLoginPage(this.chrome(v), err.message));
            }
            // A fresh session for a fresh sign-in, never one chosen beforehand.
            this.ctx.auth.endSession(this.sellerToken(v));
            v.setCookies.push(
                this.cookie("ks_seller", this.ctx.auth.createSession(sellerId), 12 * 3600),
            );
            return redirect("/admin");
        }
        const seller = this.seller(v);
        if (seller === null)
            return method === "GET" ? redirect("/admin/login") : this.expired(v, "/admin/login");
        if (first === "logout" && !second) {
            if (method !== "POST") return notAllowed("POST");
            if ((await this.trustedForm(v)) === null) return this.expired(v, "/admin");
            this.ctx.auth.endSession(this.sellerToken(v));
            v.setCookies.push(this.cookie("ks_seller", "", 0));
            return redirect("/admin/login");
        }
        if (first === "do" && !second)
            return method === "POST" ? this.adminForm(v, seller) : notAllowed("POST");
        if (method !== "GET") return notAllowed("GET");
        if (more.length > 0)
            return page(
                404,
                pages.messagePage(this.chrome(v), "Not found", "There is no such page.", "/admin"),
            );
        const c = this.chrome(v);
        const get = async <T>(op: string, params: Record<string, unknown> = {}) => {
            const r = await this.call(v, seller, op, params);
            if (r.status >= 400) throw new ApiError(r.status, (r.data as { error: string }).error);
            return r.data as T;
        };
        const q = v.url.searchParams;
        if (first === undefined) {
            const status = q.get("status") ?? "";
            const d = await get<{ orders: pages.OrderJson[] }>(
                "listOrders",
                status ? { status } : {},
            );
            return page(200, pages.adminOrdersPage(c, d.orders, status));
        }
        if (first === "orders" && second) {
            const d = await get<{ order: pages.OrderJson }>("getOrder", { order: second });
            return page(200, pages.adminOrderPage(c, d.order));
        }
        if (first === "products" && !second) {
            const d = await get<{ products: pages.ProductJson[] }>("listProducts");
            return page(200, pages.adminProductsPage(c, d.products));
        }
        if (first === "products" && second) {
            const d = await get<{ product: pages.ProductJson }>("getProduct", { product: second });
            const f = await get<{
                files: {
                    id: number;
                    name: string;
                    storage: string;
                    location: string;
                    size: number | null;
                }[];
            }>("listFiles", { product: second });
            return page(200, pages.adminProductPage(c, d.product, f.files, this.baseUrl));
        }
        if (first === "licences" && !second) {
            const search = (q.get("q") ?? "").trim().slice(0, 254);
            const d = await get<{ licences: pages.LicenceJson[] }>(
                "listLicences",
                search ? { q: search } : {},
            );
            return page(200, pages.adminLicencesPage(c, d.licences, search));
        }
        if (first === "discounts" && !second) {
            const d = await get<{ discounts: Parameters<typeof pages.adminDiscountsPage>[1] }>(
                "listDiscounts",
            );
            return page(200, pages.adminDiscountsPage(c, d.discounts));
        }
        if (first === "audit" && !second) {
            const d = await get<{ entries: Parameters<typeof pages.adminAuditPage>[1] }>(
                "listAudit",
            );
            return page(200, pages.adminAuditPage(c, d.entries));
        }
        if (first === "settings" && !second) {
            const d = await get<{ tokens: Parameters<typeof pages.adminSettingsPage>[1] }>(
                "listApiTokens",
            );
            return page(
                200,
                pages.adminSettingsPage(c, d.tokens, {
                    baseUrl: this.baseUrl,
                    payments: this.ctx.stripe !== null,
                    webhooks: this.ctx.shop.webhookSecret !== null,
                }),
            );
        }
        return page(404, pages.messagePage(c, "Not found", "There is no such page.", "/admin"));
    }

    /** A form post from a seller's page: one API operation, with the session and CSRF token. */
    private async adminForm(v: Visit, seller: Principal): Promise<Response> {
        const form = await this.trustedForm(v);
        if (form === null) return this.expired(v, "/admin");
        const back = localPath(form.get("_back"), "/admin");
        const name = form.get("_op") ?? "";
        const op = BY_NAME.get(name);
        const c = this.chrome(v);
        if (op === undefined || !isChange(op) || op.access !== "seller")
            return page(400, pages.messagePage(c, "That didn't work", "Unknown action.", back));
        const raw: Record<string, unknown> = {};
        for (const param of op.params) {
            const values = form.getAll(param.name);
            if (values.length > 0) raw[param.name] = values[values.length - 1];
        }
        // Prices are typed as money ("19.00") and sent to the API in the smallest unit.
        if (name === "createVariant" || name === "updateVariant") {
            const currency = String(raw.currency || "usd").toLowerCase();
            for (const [from, to] of [
                ["price", "amount"],
                ["minPrice", "minAmount"],
            ] as const) {
                const text = (form.get(from) ?? "").trim();
                if (text === "") continue;
                const amount = parseMoney(text, currency);
                if (amount === null)
                    return page(
                        400,
                        pages.messagePage(
                            c,
                            "That didn't work",
                            `${from} must be an amount such as 19.00`,
                            back,
                        ),
                    );
                raw[to] = String(amount);
            }
        }
        const r = await this.call(v, seller, name, raw);
        if (r.status >= 400)
            return page(
                r.status,
                pages.messagePage(
                    c,
                    r.status === 429 ? "Slow down" : "That didn't work",
                    (r.data as { error: string }).error,
                    back,
                ),
            );
        if (name === "createApiToken")
            return page(200, pages.tokenPage(c, (r.data as { token: string }).token));
        if (name === "createProduct")
            return redirect(
                `/admin/products/${(r.data as { product: { slug: string } }).product.slug}`,
            );
        return redirect(back);
    }
}
