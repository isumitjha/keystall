import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildOpenApi } from "../src/openapi.ts";
import {
    ANON,
    BASE,
    Browser,
    buy,
    licenceCall,
    OPERATOR,
    sellerBrowser,
    totpNow,
    world,
} from "./helpers.ts";

const XSS = '<script>alert("x")</script><img src=x onerror=alert(1)>';

describe("storefront", () => {
    it("renders the pages with strict security headers and no scripts", async () => {
        const w = await world();
        const b = new Browser(w.app);
        for (const [path, text] of [
            ["/", "App"],
            ["/p/app", "Personal"],
            ["/p/ebook", "Your price"],
            ["/account", "Email me a link"],
            ["/admin/login", "Seller sign-in"],
        ] as const) {
            const res = await b.get(path);
            expect(res.status, path).toBe(200);
            expect(b.lastHtml, path).toContain(text);
            expect(b.lastHtml).not.toContain("<script");
            const csp = res.headers.get("content-security-policy") ?? "";
            expect(csp).toContain("default-src 'none'");
            expect(csp).toContain("form-action 'self' https://checkout.stripe.com");
            expect(csp).not.toContain("script-src");
            expect(res.headers.get("x-frame-options")).toBe("DENY");
            expect(res.headers.get("strict-transport-security")).toContain("max-age");
        }
        expect(b.lastHtml).toContain("Test mode");
        expect((await b.get("/p/nothing")).status).toBe(404);
        expect((await b.get("/healthz")).status).toBe(200);
        expect((await b.get("/static/style.css")).headers.get("content-type")).toContain(
            "text/css",
        );
    });

    it("escapes everything sellers, buyers and imports can write", async () => {
        const w = await world();
        await w.call(OPERATOR, "createProduct", {
            name: XSS,
            slug: "x",
            description: XSS,
            status: "published",
            licenceKeys: true,
        });
        await w.call(OPERATOR, "createVariant", { product: "x", name: XSS, amount: 0 });
        const order = await w.call(OPERATOR, "createManualOrder", {
            product: "x",
            email: "victim@example.org",
            name: XSS,
        });
        const key = order.data.order.licences[0].key;
        await licenceCall(w, "/v1/licenses/activate", { license_key: key, instance_name: XSS });
        const { b } = await sellerBrowser(w);
        for (const path of [
            "/",
            "/p/x",
            "/admin",
            "/admin/products",
            "/admin/products/x",
            `/admin/orders/${order.data.order.ref}`,
            "/admin/licences",
            "/admin/audit",
        ]) {
            await b.get(path);
            expect(b.lastHtml, path).not.toContain("<script>alert");
            expect(b.lastHtml, path).not.toContain("<img src=x");
            if (["/", "/p/x", "/admin/products/x", "/admin/licences"].includes(path))
                expect(b.lastHtml, path).toContain("&lt;script&gt;");
        }
        // The buyer's page shows the activation name too.
        const buyer = new Browser(w.app, "198.51.100.30");
        await signInBuyer(w, buyer, "victim@example.org");
        await buyer.get("/account");
        expect(buyer.lastHtml).toContain("&lt;img src=x");
        expect(buyer.lastHtml).not.toContain("<img src=x");
    });

    it("the buy form (on this site or another) starts Checkout with the catalog price", async () => {
        const w = await world();
        const b = new Browser(w.app);
        const res = await b.post(
            "/buy/app",
            { variant: "personal", price: "0.01" },
            { origin: "https://someone-elses-site.example" },
        );
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
        expect(w.stripe.requests.at(-1)?.form.get("line_items[0][price_data][unit_amount]")).toBe(
            "2900",
        );
        const pwyw = await b.post("/buy/ebook", { variant: "default", price: "7.50" });
        expect(pwyw.status).toBe(303);
        expect(w.stripe.requests.at(-1)?.form.get("line_items[0][price_data][unit_amount]")).toBe(
            "750",
        );
        const low = await b.post("/buy/ebook", { price: "1" });
        expect(low.status).toBe(400);
        expect(await low.text()).toContain("at least $5.00");
        expect((await b.post("/buy/ebook", { price: "abc" })).status).toBe(400);
    });

    it("leads the buy form to a custom Checkout domain once it is allowed", async () => {
        const custom = await world({ checkoutDomain: "pay.example.com" });
        custom.stripe.checkoutHost = "pay.example.com";
        const b = new Browser(custom.app);
        const csp = (await b.get("/p/app")).headers.get("content-security-policy");
        expect(csp).toContain(
            "form-action 'self' https://checkout.stripe.com https://pay.example.com;",
        );
        const res = await b.post("/buy/app", { variant: "personal" });
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toMatch(/^https:\/\/pay\.example\.com\/c\/pay\/cs_/);
        // Stripe's own domain keeps working, as it does for sessions made before the switch.
        custom.stripe.checkoutHost = "checkout.stripe.com";
        expect((await b.post("/buy/app", { variant: "personal" })).headers.get("location")).toMatch(
            /^https:\/\/checkout\.stripe\.com\//,
        );

        // Without the setting the browser would block the redirect, so the page says so instead.
        const unset = await world();
        unset.stripe.checkoutHost = "pay.example.com";
        const other = new Browser(unset.app);
        const blocked = await other.post("/buy/app", { variant: "personal" });
        expect(blocked.status).toBe(502);
        expect(blocked.headers.get("location")).toBeNull();
        expect(await blocked.text()).toContain("Checkout can&#39;t be opened right now");
        expect(blocked.headers.get("content-security-policy")).toContain(
            "form-action 'self' https://checkout.stripe.com;",
        );
        // Free orders still go to this shop's own thank-you page.
        await unset.call(OPERATOR, "createDiscount", { code: "FREE", value: 100 });
        const free = await other.post("/buy/app", {
            variant: "personal",
            code: "FREE",
            email: "buyer@example.org",
        });
        expect(free.status).toBe(303);
        expect(free.headers.get("location")).toMatch(/^https:\/\/shop\.example\.com\/thanks\?/);
    });

    it("the thank-you page needs a real session or a signed free order", async () => {
        const w = await world();
        const b = new Browser(w.app);
        expect((await b.get("/thanks?session_id=cs_test_unknown00000")).status).toBe(404);
        expect((await b.get("/thanks?session_id=../../etc")).status).toBe(400);
        expect((await b.get("/thanks?order=ord_x&t=forged")).status).toBe(404);
        const { session } = await w.checkout({ product: "app", variant: "personal" });
        await b.get(`/thanks?session_id=${session}`);
        expect(b.lastHtml).toContain("Almost there");
    });
});

describe("thank-you page for free orders", () => {
    it("needs the signed link, and shows the key only for a day", async () => {
        const w = await world();
        await w.call(OPERATOR, "createDiscount", { code: "GIFT", value: 100 });
        const r = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            code: "GIFT",
            email: "gift@example.org",
        });
        const url = new URL(r.data.url);
        const key = (await w.call(OPERATOR, "getOrder", { order: r.data.order.ref })).data.order
            .licences[0].key;
        const b = new Browser(w.app);
        await b.get(`${url.pathname}${url.search}`);
        expect(b.lastHtml).toContain(key);
        const other = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            code: "GIFT",
            email: "other@example.org",
        });
        const t = url.searchParams.get("t") as string;
        for (const forged of [
            `/thanks?order=${url.searchParams.get("order")}&t=${t.slice(0, -1)}${t.endsWith("A") ? "E" : "A"}`,
            `/thanks?order=${other.data.order.ref}&t=${t}`,
            `/thanks?order=${url.searchParams.get("order")}`,
        ]) {
            const res = await b.get(forged);
            expect(res.status, forged).toBe(404);
            expect(b.lastHtml).not.toContain(key);
        }
        w.now.ms += 24 * 3_600_000 + 1000;
        await b.get(`${url.pathname}${url.search}`);
        expect(b.lastHtml).toContain("in your email");
        expect(b.lastHtml).not.toContain(key);
    });
});

async function signInBuyer(w: Awaited<ReturnType<typeof world>>, b: Browser, email: string) {
    await b.get("/account");
    const sent = await b.post("/account/link", { _csrf: b.csrf(), email });
    expect(sent.status).toBe(303);
    const mail = w
        .outbox()
        .filter((m) => m.to_addr === email)
        .pop();
    const token = /token=([\w-]+)/.exec(mail?.body ?? "")?.[1];
    if (!token) throw new Error("no sign-in link was sent");
    await b.get(`/account/verify?token=${token}`);
    const done = await b.post("/account/verify", { _csrf: b.csrf(), token });
    expect(done.status).toBe(303);
}

describe("buyers' account page", () => {
    it("signs in by email link, shows keys and fresh links, and frees seats", async () => {
        const w = await world();
        const { key } = await buy(w);
        const act = await licenceCall(w, "/v1/licenses/activate", {
            license_key: key,
            instance_name: "old laptop",
        });
        const b = new Browser(w.app);
        await signInBuyer(w, b, "buyer@example.org");
        await b.get("/account");
        expect(b.lastHtml).toContain(key);
        expect(b.lastHtml).toContain("old laptop");
        const link = /href="(https:\/\/shop\.example\.com\/d\/[^"]+)"/
            .exec(b.lastHtml)?.[1]
            ?.replace(/&amp;/g, "&") as string;
        expect((await w.app.web.handle(new Request(link), "192.0.2.3")).status).toBe(200);
        const freed = await b.post("/account/do", {
            _csrf: b.csrf(),
            key,
            instance: act.body.instance.id,
        });
        expect(freed.status).toBe(303);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key })).body.license_key
                .activation_usage,
        ).toBe(0);
    });

    it("links work once, expire, and say nothing about who has bought", async () => {
        const w = await world();
        await buy(w);
        const b = new Browser(w.app);
        await b.get("/account");
        await b.post("/account/link", { _csrf: b.csrf(), email: "stranger@example.org" });
        expect(w.outbox().filter((m) => m.to_addr === "stranger@example.org")).toHaveLength(0);
        const unknown = await b.get("/account?sent=1");
        expect(await unknown.text()).toContain("If that address has bought something here");
        await b.post("/account/link", { _csrf: b.csrf(), email: "buyer@example.org" });
        const token = /token=([\w-]+)/.exec(w.outbox().at(-1)?.body ?? "")?.[1] as string;
        await b.get(`/account/verify?token=${token}`);
        expect((await b.post("/account/verify", { _csrf: b.csrf(), token })).status).toBe(303);
        const other = new Browser(w.app);
        await other.get(`/account/verify?token=${token}`);
        expect(other.lastHtml).toContain("expired");
        await other.get("/account");
        expect((await other.post("/account/verify", { _csrf: other.csrf(), token })).status).toBe(
            400,
        );
        const fresh = new Browser(w.app, "198.51.100.9");
        await fresh.get("/account");
        await fresh.post("/account/link", { _csrf: fresh.csrf(), email: "buyer@example.org" });
        const late = /token=([\w-]+)/.exec(w.outbox().at(-1)?.body ?? "")?.[1] as string;
        w.now.ms += 31 * 60_000;
        await fresh.get(`/account/verify?token=${late}`);
        expect(fresh.lastHtml).toContain("expired");
    });

    it("limits sign-in emails per address, whoever asks", async () => {
        const w = await world();
        await buy(w);
        for (let i = 0; i < 3; i++)
            expect(
                (
                    await w.call(
                        ANON,
                        "requestAccountLink",
                        { email: "buyer@example.org" },
                        `192.0.2.${i}`,
                    )
                ).status,
            ).toBe(200);
        const r = await w.call(
            ANON,
            "requestAccountLink",
            { email: "buyer@example.org" },
            "192.0.2.99",
        );
        expect(r.status).toBe(429);
        expect(w.outbox().filter((m) => m.subject.startsWith("Your purchases"))).toHaveLength(3);
    });

    it("another buyer's key can't be touched", async () => {
        const w = await world();
        const theirs = await buy(w, "personal", "victim@example.org");
        const act = await licenceCall(w, "/v1/licenses/activate", {
            license_key: theirs.key,
            instance_name: "theirs",
        });
        await buy(w, "personal", "attacker@example.org");
        const b = new Browser(w.app);
        await signInBuyer(w, b, "attacker@example.org");
        await b.get("/account");
        const res = await b.post("/account/do", {
            _csrf: b.csrf(),
            key: theirs.key,
            instance: act.body.instance.id,
        });
        expect(res.status).toBe(404);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: theirs.key })).body
                .license_key.activation_usage,
        ).toBe(1);
    });
});

describe("seller sign-in and CSRF", () => {
    it("needs the password and a fresh TOTP code; each code works once", async () => {
        const w = await world();
        const creds = (await w.call(OPERATOR, "createSeller", { email: "seller@example.com" }))
            .data;
        expect(creds.otpauth).toMatch(
            /^otpauth:\/\/totp\/Acme%20Apps:seller%40example\.com\?secret=[A-Z2-7]+/,
        );
        const b = new Browser(w.app);
        await b.get("/admin/login");
        const code = totpNow(creds.totpSecret, w.now.ms);
        expect(
            (
                await b.post("/admin/login", {
                    _csrf: b.csrf(),
                    email: "seller@example.com",
                    password: "wrong",
                    code,
                })
            ).status,
        ).toBe(401);
        expect(
            (
                await b.post("/admin/login", {
                    _csrf: b.csrf(),
                    email: "seller@example.com",
                    password: creds.password,
                    code: "000000",
                })
            ).status,
        ).toBe(401);
        expect(
            (
                await b.post("/admin/login", {
                    _csrf: b.csrf(),
                    email: "seller@example.com",
                    password: creds.password,
                    code,
                })
            ).status,
        ).toBe(303);
        const again = new Browser(w.app, "198.51.100.8");
        await again.get("/admin/login");
        expect(
            (
                await again.post("/admin/login", {
                    _csrf: again.csrf(),
                    email: "seller@example.com",
                    password: creds.password,
                    code,
                })
            ).status,
        ).toBe(401);
        const stored = JSON.stringify(w.app.db.all("SELECT * FROM sellers"));
        expect(stored).not.toContain(creds.password);
        expect((await b.get("/admin")).status).toBe(200);
    });

    it("limits sign-in attempts", async () => {
        const w = await world();
        await w.call(OPERATOR, "createSeller", { email: "seller@example.com" });
        const b = new Browser(w.app);
        await b.get("/admin/login");
        let last = 0;
        for (let i = 0; i < 6; i++)
            last = (
                await b.post("/admin/login", {
                    _csrf: b.csrf(),
                    email: "seller@example.com",
                    password: "x",
                    code: "123456",
                })
            ).status;
        expect(last).toBe(429);
    });

    it("sends signed-out visitors to the sign-in page and refuses forged forms", async () => {
        const w = await world();
        const anon = new Browser(w.app);
        for (const path of [
            "/admin",
            "/admin/products",
            "/admin/licences",
            "/admin/audit",
            "/admin/settings",
        ]) {
            const res = await anon.get(path);
            expect(res.status, path).toBe(303);
            expect(res.headers.get("location")).toBe("/admin/login");
        }
        const { b } = await sellerBrowser(w);
        await b.get("/admin/products");
        const fields = { _op: "createProduct", _back: "/admin/products", name: "Evil" };
        expect((await b.post("/admin/do", { ...fields, _csrf: "forged" })).status).toBe(403);
        expect(
            (
                await b.post(
                    "/admin/do",
                    { ...fields, _csrf: b.csrf() },
                    { origin: "https://evil.example" },
                )
            ).status,
        ).toBe(403);
        expect((await b.post("/admin/do", { ...fields })).status).toBe(403);
        expect(
            (
                await b.post("/admin/do", {
                    ...fields,
                    _op: "createSeller",
                    email: "x@example.org",
                    _csrf: b.csrf(),
                })
            ).status,
        ).toBe(400);
        const ok = await b.post("/admin/do", { ...fields, _csrf: b.csrf() });
        expect(ok.status).toBe(303);
        expect(ok.headers.get("location")).toBe("/admin/products/evil");
        const audit = (await w.call(OPERATOR, "listAudit", {})).data.entries;
        expect(audit[0]).toMatchObject({
            actor: "seller:seller@example.com",
            action: "seller.signin",
        });
    });

    it("seller forms create prices from typed amounts", async () => {
        const w = await world();
        const { b } = await sellerBrowser(w);
        await b.get("/admin/products/ebook");
        const res = await b.post("/admin/do", {
            _csrf: b.csrf(),
            _op: "createVariant",
            _back: "/admin/products/ebook",
            product: "ebook",
            name: "Deluxe",
            price: "24.50",
            currency: "usd",
            priceType: "fixed",
            interval: "",
            activationLimit: "0",
            downloadLimit: "5",
        });
        expect(res.status).toBe(303);
        const product = (await w.call(ANON, "getProduct", { product: "ebook" })).data.product;
        expect(product.variants.find((v: { slug: string }) => v.slug === "deluxe")).toMatchObject({
            amount: 2450,
            downloadLimit: 5,
            activationLimit: null,
        });
        await b.get("/admin/products/ebook");
        expect(b.lastHtml).toContain("Deluxe");
        expect(b.lastHtml).toContain(
            "&lt;form method=&quot;post&quot; action=&quot;https://shop.example.com/buy/ebook&quot;",
        );
    });
});

describe("the JSON API", () => {
    it("checks callers: anonymous, API token, browser session with CSRF header", async () => {
        const w = await world();
        const api = (path: string, init: RequestInit = {}, cookie = "") =>
            w.app.web.handle(
                new Request(`${BASE}${path}`, {
                    ...init,
                    headers: {
                        ...(init.headers as Record<string, string>),
                        ...(cookie ? { cookie } : {}),
                    },
                }),
                "192.0.2.5",
            );
        expect((await api("/api/orders")).status).toBe(401);
        expect(
            (await api("/api/orders", { headers: { authorization: "Bearer ks_wrong" } })).status,
        ).toBe(401);
        const { b } = await sellerBrowser(w);
        const token = (
            await w.call(OPERATOR, "createApiToken", { label: "cli", email: "seller@example.com" })
        ).data.token;
        const withToken = await api("/api/orders", {
            headers: { authorization: `Bearer ${token}` },
        });
        expect(withToken.status).toBe(200);
        const create = {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ name: "Via API" }),
        };
        expect((await api("/api/products", create)).status).toBe(201);
        const cookie = [...b.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
        const viaSession = {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Session" }),
        };
        expect((await api("/api/products", viaSession, cookie)).status).toBe(403);
        await b.get("/admin");
        expect(
            (
                await api(
                    "/api/products",
                    { ...viaSession, headers: { ...viaSession.headers, "x-csrf-token": b.csrf() } },
                    cookie,
                )
            ).status,
        ).toBe(201);
        expect(
            (
                await api("/api/products", {
                    ...create,
                    headers: { ...create.headers, origin: "https://evil.example" },
                })
            ).status,
        ).toBe(403);
        expect(
            (
                await api("/api/products", {
                    method: "POST",
                    headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
                    body: "name=x",
                })
            ).status,
        ).toBe(415);
        expect(
            (
                await api("/api/sellers", {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${token}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({ email: "x@example.org" }),
                })
            ).status,
        ).toBe(403);
        const dry = await api("/api/products?dryRun=true", {
            ...create,
            body: JSON.stringify({ name: "Dry" }),
        });
        expect(((await dry.json()) as { dryRun: boolean }).dryRun).toBe(true);
        expect(
            (await w.call(OPERATOR, "listProducts", {})).data.products.map(
                (p: { slug: string }) => p.slug,
            ),
        ).not.toContain("dry");
    });

    it("buyers see only published products; sellers see drafts too", async () => {
        const w = await world();
        await w.call(OPERATOR, "createProduct", { name: "Secret plan" });
        expect(
            (await w.call(ANON, "listProducts")).data.products.map((p: { slug: string }) => p.slug),
        ).toEqual(["app", "ebook"]);
        expect((await w.call(ANON, "getProduct", { product: "secret-plan" })).status).toBe(404);
        expect((await w.call(OPERATOR, "listProducts")).data.products).toHaveLength(3);
        expect(
            (await w.call(ANON, "getProduct", { product: "app" })).data.product.keyFormat,
        ).toBeUndefined();
    });

    it("serves its OpenAPI document, and the committed copy is current", async () => {
        const w = await world();
        const res = await w.app.web.handle(new Request(`${BASE}/openapi.json`), "192.0.2.1");
        expect(await res.json()).toEqual(buildOpenApi(BASE));
        const committed = JSON.parse(
            readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
        );
        expect(committed).toEqual(buildOpenApi());
    });
});
