import { describe, expect, it } from "vitest";
import {
    ANON,
    BASE,
    Browser,
    buy,
    licenceCall,
    OPERATOR,
    sellerBrowser,
    world,
} from "./helpers.ts";

const licenceCount = (w: Awaited<ReturnType<typeof world>>) =>
    (w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM licences") as { n: number }).n;

describe("checkout", () => {
    it("charges the catalog price, whatever the buyer sends", async () => {
        const w = await world();
        // A fixed price has no amount to choose; extra fields are refused, not trusted.
        const tampered = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            unit_amount: 1,
        });
        expect(tampered.status).toBe(400);
        const r = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            amount: 1,
        });
        expect(r.status).toBe(201);
        const sent = w.stripe.requests.at(-1)?.form as URLSearchParams;
        expect(sent.get("line_items[0][price_data][unit_amount]")).toBe("2900");
        expect(sent.get("line_items[0][price_data][currency]")).toBe("usd");
        expect(sent.get("mode")).toBe("payment");
        expect(sent.get("metadata[keystall_order]")).toBe(r.data.order.ref);
        expect(sent.get("payment_intent_data[metadata][keystall_order]")).toBe(r.data.order.ref);
        expect(sent.get("success_url")).toBe(
            "https://shop.example.com/thanks?session_id={CHECKOUT_SESSION_ID}",
        );
        expect(r.data.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
        expect(r.data.order.amount).toBe(2900);
        // The Stripe key goes in a header only, with a pinned API version and an idempotency key.
        const headers = w.stripe.requests.at(-1)?.headers as Headers;
        expect(headers.get("stripe-version")).toMatch(/^\d{4}-\d{2}-\d{2}\./);
        expect(headers.get("idempotency-key")).toBe(`keystall-${r.data.order.ref}`);
        expect(JSON.stringify(w.app.db.all("SELECT * FROM orders"))).not.toContain("sk_test");
    });

    it("subscriptions use subscription mode with the interval", async () => {
        const w = await world();
        await w.checkout({ product: "app", variant: "team" });
        const sent = w.stripe.requests.at(-1)?.form as URLSearchParams;
        expect(sent.get("mode")).toBe("subscription");
        expect(sent.get("line_items[0][price_data][recurring][interval]")).toBe("month");
        expect(sent.get("subscription_data[metadata][keystall_order]")).toMatch(/^ord_/);
        expect(sent.get("customer_creation")).toBeNull();
    });

    it("pay what you want: at least the minimum, and the buyer's amount is what is charged", async () => {
        const w = await world();
        expect(
            (await w.call(ANON, "createCheckout", { product: "ebook", amount: 499 })).status,
        ).toBe(400);
        const r = await w.call(ANON, "createCheckout", { product: "ebook", amount: 1250 });
        expect(r.status).toBe(201);
        expect(w.stripe.requests.at(-1)?.form.get("line_items[0][price_data][unit_amount]")).toBe(
            "1250",
        );
        const suggested = await w.call(ANON, "createCheckout", { product: "ebook" });
        expect(suggested.data.order.amount).toBe(1000);
    });

    it("discount codes: percent and amount, limited to their product, expiry and uses", async () => {
        const w = await world();
        await w.call(OPERATOR, "createDiscount", { code: "LAUNCH", value: 20, maxRedemptions: 1 });
        await w.call(OPERATOR, "createDiscount", {
            code: "FIVE",
            kind: "amount",
            value: 500,
            currency: "usd",
            product: "app",
        });
        await w.call(OPERATOR, "createDiscount", {
            code: "OLD",
            value: 50,
            expiresAt: "2026-01-01",
        });
        await w.call(OPERATOR, "createDiscount", {
            code: "EBOOKONLY",
            value: 10,
            product: "ebook",
        });
        const five = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            code: "five",
        });
        expect(five.data.order).toMatchObject({
            listAmount: 2900,
            discountAmount: 500,
            amount: 2400,
            discountCode: "FIVE",
        });
        expect(
            (
                await w.call(ANON, "createCheckout", {
                    product: "app",
                    variant: "personal",
                    code: "OLD",
                })
            ).status,
        ).toBe(400);
        expect(
            (
                await w.call(ANON, "createCheckout", {
                    product: "app",
                    variant: "personal",
                    code: "EBOOKONLY",
                })
            ).status,
        ).toBe(400);
        expect(
            (await w.call(ANON, "createCheckout", { product: "ebook", code: "LAUNCH" })).data.error,
        ).toContain("pay-what-you-want");
        const launch = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            code: "LAUNCH",
        });
        expect(launch.data.order.amount).toBe(2320);
        // One use: an open checkout holds it until it is paid or expires.
        expect(
            (
                await w.call(ANON, "createCheckout", {
                    product: "app",
                    variant: "personal",
                    code: "LAUNCH",
                })
            ).status,
        ).toBe(400);
        await w.deliver(w.stripe.expire(/\/pay\/(cs_\w+)$/.exec(launch.data.url)?.[1] as string));
        expect(
            (
                await w.call(ANON, "createCheckout", {
                    product: "app",
                    variant: "personal",
                    code: "LAUNCH",
                })
            ).status,
        ).toBe(201);
    });

    it("a dry run quotes the price without calling Stripe", async () => {
        const w = await world();
        const before = w.stripe.requests.length;
        const r = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            dryRun: true,
        });
        expect(r.data).toMatchObject({ dryRun: true, result: { amount: 2900, currency: "usd" } });
        expect(w.stripe.requests.length).toBe(before);
        expect(w.app.db.get("SELECT 1 FROM orders")).toBeUndefined();
    });

    it("drafts, archived variants and unknown products can't be bought", async () => {
        const w = await world();
        await w.call(OPERATOR, "updateProduct", { product: "app", status: "draft" });
        expect(
            (await w.call(ANON, "createCheckout", { product: "app", variant: "personal" })).status,
        ).toBe(404);
        await w.call(OPERATOR, "updateProduct", { product: "app", status: "published" });
        await w.call(OPERATOR, "updateVariant", {
            product: "app",
            variant: "personal",
            archived: true,
        });
        expect(
            (await w.call(ANON, "createCheckout", { product: "app", variant: "personal" })).status,
        ).toBe(404);
        expect((await w.call(ANON, "createCheckout", { product: "nope" })).status).toBe(404);
        expect((await w.call(ANON, "createCheckout", { product: "app" })).status).toBe(201);
    });

    it("a free order (100% code) is fulfilled at once, without Stripe", async () => {
        const w = await world();
        await w.call(OPERATOR, "createDiscount", { code: "PRESS", value: 100, maxRedemptions: 2 });
        const before = w.stripe.requests.length;
        expect(
            (
                await w.call(ANON, "createCheckout", {
                    product: "app",
                    variant: "personal",
                    code: "PRESS",
                })
            ).status,
        ).toBe(400);
        const r = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            code: "PRESS",
            email: "press@example.net",
        });
        expect(r.status).toBe(201);
        expect(r.data.url).toMatch(/^https:\/\/shop\.example\.com\/thanks\?order=ord_\w+&t=/);
        expect(w.stripe.requests.length).toBe(before);
        const order = (await w.call(OPERATOR, "getOrder", { order: r.data.order.ref })).data.order;
        expect(order).toMatchObject({ status: "paid", amountTotal: 0, email: "press@example.net" });
        expect(order.licences).toHaveLength(1);
        expect(w.outbox().map((m) => m.to_addr)).toEqual(["press@example.net"]);
    });

    it("a Stripe error leaves a failed order and a clear answer", async () => {
        const w = await world();
        w.stripe.down = true;
        const r = await w.call(ANON, "createCheckout", { product: "app", variant: "personal" });
        expect(r.status).toBe(502);
        expect(w.app.db.get<{ status: string }>("SELECT status FROM orders")?.status).toBe(
            "failed",
        );
    });

    it("refuses to sell without a Stripe key", async () => {
        const w = await world();
        w.app.ctx.stripe = null;
        const r = await w.call(ANON, "createCheckout", { product: "app", variant: "personal" });
        expect(r.status).toBe(503);
    });
});

describe("webhooks", () => {
    it("payment → order paid → one licence and one receipt", async () => {
        const w = await world();
        const { order, key } = await buy(w);
        expect(order).toMatchObject({
            status: "paid",
            email: "buyer@example.org",
            amountTotal: 2900,
            livemode: false,
        });
        expect(key).toMatch(/^[A-Z2-9]{5}(-[A-Z2-9]{5}){4}$/);
        const mail = w.outbox();
        expect(mail).toHaveLength(1);
        expect(mail[0]?.subject).toBe("Your purchase: App");
        expect(mail[0]?.body).toContain(key);
        expect(mail[0]?.body).toContain("https://shop.example.com/d/");
        expect(mail[0]?.body).toContain("Test mode");
    });

    it("replayed and duplicate deliveries fulfil once", async () => {
        const w = await world();
        const { session, ref } = await w.checkout({ product: "app", variant: "personal" });
        const event = w.stripe.pay(session);
        const first = await w.deliver(event);
        expect(first.data.result).toBe("paid");
        const replay = await w.deliver(event);
        expect(replay.data).toMatchObject({ duplicate: true });
        // A second event about the same session (Stripe may send several) changes nothing either.
        const other = w.stripe.event(
            "checkout.session.async_payment_succeeded",
            w.stripe.get(session),
        );
        expect((await w.deliver(other)).status).toBe(200);
        // Concurrent deliveries of fresh events for the same session.
        await Promise.all(
            [1, 2, 3].map(() =>
                w.deliver(w.stripe.event("checkout.session.completed", w.stripe.get(session))),
            ),
        );
        expect(licenceCount(w)).toBe(1);
        expect(w.outbox()).toHaveLength(1);
        const audit = (await w.call(OPERATOR, "listAudit", { action: "order.fulfilled" })).data
            .entries;
        expect(audit.map((e: { subject: string }) => e.subject)).toEqual([ref]);
    });

    it("the thank-you page confirms a payment before the webhook arrives, without fulfilling twice", async () => {
        const w = await world();
        const { session } = await w.checkout({ product: "app", variant: "personal" });
        const event = w.stripe.pay(session);
        const page = await w.app.web.handle(
            new Request(`https://shop.example.com/thanks?session_id=${session}`),
            "198.51.100.1",
        );
        const text = await page.text();
        expect(text).toContain("Thank you");
        expect(text).toMatch(/[A-Z2-9]{5}-[A-Z2-9]{5}/);
        await w.deliver(event);
        expect(licenceCount(w)).toBe(1);
        expect(w.outbox()).toHaveLength(1);
    });

    it("refuses forged, tampered, stale and wrong-mode events", async () => {
        const w = await world();
        const { session } = await w.checkout({ product: "app", variant: "personal" });
        const event = w.stripe.pay(session);
        expect((await w.deliver(event, { secret: "whsec_someone_else" })).status).toBe(400);
        const forged = w.stripe.signed(event);
        expect(
            (
                await w.deliver(event, {
                    body: forged.body.replace(
                        "checkout.session.completed",
                        "checkout.session.expired",
                    ),
                })
            ).status,
        ).toBe(400);
        expect((await w.deliver(event, { t: Math.floor(w.now.ms / 1000) - 301 })).status).toBe(400);
        expect((await w.deliver(event, { t: Math.floor(w.now.ms / 1000) + 301 })).status).toBe(400);
        const noSig = await w.app.web.handle(
            new Request("https://shop.example.com/stripe/webhook", {
                method: "POST",
                body: JSON.stringify(event),
            }),
            "198.51.100.1",
        );
        expect(noSig.status).toBe(400);
        expect(licenceCount(w)).toBe(0);
        const live = { ...event, id: "evt_livemode_1", livemode: true };
        expect((await w.deliver(live)).data.error).toContain("live event");
        expect(licenceCount(w)).toBe(0);
        // The genuine event still works afterwards.
        expect((await w.deliver(event)).data.result).toBe("paid");
    });

    it("a signed event can't fulfil an order whose session isn't paid in Stripe", async () => {
        const w = await world();
        const { session } = await w.checkout({ product: "app", variant: "personal" });
        // A real event, but Stripe says the session is still open: nothing is fulfilled.
        const early = w.stripe.event("checkout.session.completed", w.stripe.get(session));
        expect((await w.deliver(early)).data.result).toBe("pending");
        expect(licenceCount(w)).toBe(0);
    });

    it("delayed payments: fulfilled when they succeed, failed when they fail", async () => {
        const w = await world();
        const a = await w.checkout({ product: "app", variant: "personal" });
        await w.deliver(w.stripe.pay(a.session, undefined, { asyncPending: true }));
        expect(licenceCount(w)).toBe(0);
        await w.deliver(w.stripe.asyncSucceeded(a.session));
        expect(licenceCount(w)).toBe(1);
        const b = await w.checkout({ product: "app", variant: "personal" });
        await w.deliver(w.stripe.pay(b.session, undefined, { asyncPending: true }));
        await w.deliver(w.stripe.asyncFailed(b.session));
        expect((await w.call(OPERATOR, "getOrder", { order: b.ref })).data.order.status).toBe(
            "failed",
        );
        expect(licenceCount(w)).toBe(1);
        const c = await w.checkout({ product: "app", variant: "personal" });
        expect((await w.deliver(w.stripe.expire(c.session))).data.result).toBe("expired");
        // A failed card attempt keeps the session open; nothing to do.
        const failed = w.stripe.event("payment_intent.payment_failed", {
            id: "pi_test_failed0001",
        });
        expect((await w.deliver(failed)).data.result).toContain("ignored");
    });

    it("a full refund disables the key and the downloads; a partial one doesn't", async () => {
        const w = await world();
        const { session, ref, key } = await buy(w);
        const charge = w.stripe.chargeOf(session);
        expect((await w.deliver(w.stripe.refund(charge, 900))).data.result).toBe(
            "partially refunded",
        );
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key })).body.valid,
        ).toBe(true);
        expect((await w.deliver(w.stripe.refund(charge))).data.result).toBe("refunded");
        const order = (await w.call(OPERATOR, "getOrder", { order: ref })).data.order;
        expect(order).toMatchObject({ status: "refunded", amountRefunded: 2900 });
        const v = await licenceCall(w, "/v1/licenses/validate", { license_key: key });
        expect(v.status).toBe(400);
        expect(v.body).toMatchObject({ valid: false, error: "This license key is disabled." });
        const link = /https:\/\/shop\.example\.com(\/d\/\S+)/.exec(
            w.outbox()[0]?.body ?? "",
        )?.[1] as string;
        const dl = await w.app.web.handle(
            new Request(`https://shop.example.com${link}`),
            "192.0.2.50",
        );
        expect(dl.status).toBe(403);
    });

    it("a refund that arrives before the payment event still wins", async () => {
        const w = await world();
        const { session } = await w.checkout({ product: "app", variant: "personal" });
        const paid = w.stripe.pay(session);
        const refunded = w.stripe.refund(w.stripe.chargeOf(session));
        await w.deliver(refunded);
        await w.deliver(paid);
        const lic = w.app.db.get<{ disabled: number; disabled_reason: string }>(
            "SELECT disabled, disabled_reason FROM licences",
        );
        expect(lic).toEqual({ disabled: 1, disabled_reason: "refunded" });
        expect(w.outbox()).toHaveLength(0);
    });

    it("disputes disable the key; a won dispute brings it back, a lost one doesn't", async () => {
        const w = await world();
        const a = await buy(w);
        const opened = w.stripe.dispute(w.stripe.chargeOf(a.session));
        await w.deliver(opened);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: a.key })).body.valid,
        ).toBe(false);
        const id = (opened.data as { object: { id: string } }).object.id;
        await w.deliver(w.stripe.closeDispute(id, "won"));
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: a.key })).body.valid,
        ).toBe(true);
        const b = await buy(w, "personal", "other@example.org");
        const second = w.stripe.dispute(w.stripe.chargeOf(b.session));
        const closed = w.stripe.closeDispute(
            (second.data as { object: { id: string } }).object.id,
            "lost",
        );
        // Out of order: the closing event first, then the opening one; the result is the same.
        await w.deliver(closed);
        await w.deliver(second);
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: b.key })).body.error,
        ).toBe("This license key is disabled.");
    });

    it("a key the seller disabled stays disabled when a dispute is won", async () => {
        const w = await world();
        const a = await buy(w);
        const id = w.app.db.get<{ id: number }>("SELECT id FROM licences")?.id;
        await w.call(OPERATOR, "updateLicence", { licence: id, disabled: true });
        const opened = w.stripe.dispute(w.stripe.chargeOf(a.session));
        await w.deliver(opened);
        await w.deliver(
            w.stripe.closeDispute((opened.data as { object: { id: string } }).object.id, "won"),
        );
        expect(w.app.db.get("SELECT disabled_reason FROM licences")).toEqual({
            disabled_reason: "seller",
        });
    });

    it("subscriptions: renewals keep the key, failed renewals block activation, cancelling expires it", async () => {
        const w = await world();
        const { session, ref, key } = await buy(w, "team");
        const sub = w.stripe.get(session).subscription as string;
        const act = await licenceCall(w, "/v1/licenses/activate", {
            license_key: key,
            instance_name: "laptop",
        });
        expect(act.body.activated).toBe(true);
        expect(act.body.license_key.expires_at).toBeNull();
        const renewal = w.stripe.renew(sub);
        expect((await w.deliver(renewal.paid)).data.result).toBe("subscription active");
        // Refunding a renewal is recorded but leaves the key alone: cancel to end access.
        await w.deliver(w.stripe.refund(renewal.charge));
        let order = (await w.call(OPERATOR, "getOrder", { order: ref })).data.order;
        expect(order).toMatchObject({ status: "partially_refunded", amountRefunded: 9900 });
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key })).body.valid,
        ).toBe(true);
        await w.deliver(w.stripe.failRenewal(sub));
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key })).body.valid,
        ).toBe(true);
        const blocked = await licenceCall(w, "/v1/licenses/activate", {
            license_key: key,
            instance_name: "desktop",
        });
        expect(blocked.status).toBe(400);
        expect(blocked.body.error).toBe("This license key's subscription is not active.");
        w.stripe.get(sub).status = "active";
        await w.deliver(w.stripe.event("customer.subscription.updated", w.stripe.get(sub)));
        expect(
            (
                await licenceCall(w, "/v1/licenses/activate", {
                    license_key: key,
                    instance_name: "desktop",
                })
            ).body.activated,
        ).toBe(true);
        await w.deliver(w.stripe.cancel(sub));
        const expired = await licenceCall(w, "/v1/licenses/validate", { license_key: key });
        expect(expired.status).toBe(400);
        expect(expired.body).toMatchObject({
            valid: false,
            error: "This license key is expired.",
            license_key: { status: "expired" },
        });
        order = (await w.call(OPERATOR, "getOrder", { order: ref })).data.order;
        expect(order.subscription.status).toBe("canceled");
    });

    it("a subscription event before the payment event is applied once the order is paid", async () => {
        const w = await world();
        const { session } = await w.checkout({ product: "app", variant: "team" });
        const paid = w.stripe.pay(session);
        const sub = w.stripe.get(session).subscription as string;
        const cancelled = w.stripe.cancel(sub);
        expect((await w.deliver(cancelled)).data.result).toBe("subscription canceled");
        await w.deliver(paid);
        const key = w.app.db.get<{ key: string }>("SELECT key FROM licences")?.key as string;
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key })).body.error,
        ).toBe("This license key is expired.");
    });

    it("answers 503 while Stripe is unreachable, so Stripe retries, and applies the retry", async () => {
        const w = await world();
        const { session } = await w.checkout({ product: "app", variant: "personal" });
        const event = w.stripe.pay(session);
        w.stripe.down = true;
        expect((await w.deliver(event)).status).toBe(503);
        expect(w.app.db.get("SELECT 1 FROM stripe_events")).toBeUndefined();
        w.stripe.down = false;
        expect((await w.deliver(event)).data.result).toBe("paid");
        expect(licenceCount(w)).toBe(1);
    });

    it("ignores other payments on the same Stripe account and unknown events", async () => {
        const w = await world();
        const stranger = w.stripe.event("charge.refunded", {
            id: "ch_test_notours0001",
            object: "charge",
        });
        w.stripe.objects.set("ch_test_notours0001", {
            id: "ch_test_notours0001",
            payment_intent: "pi_test_notours0001",
            amount: 100,
            amount_refunded: 100,
        });
        w.stripe.objects.set("pi_test_notours0001", { id: "pi_test_notours0001", metadata: {} });
        expect((await w.deliver(stranger)).data.result).toBe("not a keystall payment");
        expect(
            (await w.deliver(w.stripe.event("customer.created", { id: "cus_test_1234567" }))).data
                .result,
        ).toBe("ignored");
    });

    it("syncOrder reads a missed refund back from Stripe", async () => {
        const w = await world();
        const { session, ref } = await buy(w);
        w.stripe.refund(w.stripe.chargeOf(session)); // the event is never delivered
        const r = await w.call(OPERATOR, "syncOrder", { order: ref });
        expect(r.data.order.status).toBe("refunded");
    });

    it("test-mode sales give no access once the shop takes real payments", async () => {
        const w = await world();
        const { key, ref } = await buy(w);
        const link = /(https:\/\/shop\.example\.com\/d\/\S+)/.exec(
            w.outbox()[0]?.body ?? "",
        )?.[1] as string;
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key })).body.valid,
        ).toBe(true);
        // The same database, restarted with a live key and KEYSTALL_STRIPE_LIVE=1.
        w.app.ctx.shop.live = true;
        const v = await licenceCall(w, "/v1/licenses/validate", { license_key: key });
        expect(v.status).toBe(400);
        expect(v.body).toMatchObject({
            valid: false,
            error: "This license key is disabled.",
            license_key: { status: "disabled" },
        });
        expect(
            (
                await licenceCall(w, "/v1/licenses/activate", {
                    license_key: key,
                    instance_name: "x",
                })
            ).body.activated,
        ).toBe(false);
        expect((await w.app.web.handle(new Request(link), "192.0.2.60")).status).toBe(403);
        const order = (await w.call(OPERATOR, "getOrder", { order: ref })).data.order;
        expect(order).toMatchObject({ status: "test", testMode: true });
        // Real sales in the live shop work as usual.
        w.stripe.live = true;
        const real = await buy(w, "personal", "real@example.org");
        expect(real.order).toMatchObject({ status: "paid", livemode: true, testMode: false });
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: real.key })).body.valid,
        ).toBe(true);
    });

    it("an unpaid checkout holds a discount code only while its session is open", async () => {
        const w = await world();
        await w.call(OPERATOR, "createDiscount", { code: "THREE", value: 10, maxRedemptions: 3 });
        for (let i = 0; i < 3; i++)
            await w.checkout({ product: "app", variant: "personal", code: "THREE" });
        expect(
            (
                await w.call(ANON, "createCheckout", {
                    product: "app",
                    variant: "personal",
                    code: "THREE",
                })
            ).status,
        ).toBe(400);
        // The sessions expire after an hour, whether or not Stripe's expiry events arrive.
        w.now.ms += 61 * 60_000;
        expect(
            (
                await w.call(ANON, "createCheckout", {
                    product: "app",
                    variant: "personal",
                    code: "THREE",
                })
            ).status,
        ).toBe(201);
    });

    it("the worst of several disputes on one order counts", async () => {
        const w = await world();
        const { session, ref, key } = await buy(w, "team");
        const sub = w.stripe.get(session).subscription as string;
        const first = w.stripe.dispute(w.stripe.chargeOf(session));
        await w.deliver(first);
        await w.deliver(
            w.stripe.closeDispute((first.data as { object: { id: string } }).object.id, "lost"),
        );
        const renewal = w.stripe.renew(sub);
        await w.deliver(renewal.paid);
        const second = w.stripe.dispute(renewal.charge);
        await w.deliver(second);
        const won = await w.deliver(
            w.stripe.closeDispute((second.data as { object: { id: string } }).object.id, "won"),
        );
        expect(won.data.result).toBe("dispute won; the order stays lost");
        expect(
            (await licenceCall(w, "/v1/licenses/validate", { license_key: key })).body.error,
        ).toBe("This license key is disabled.");
        expect((await w.call(OPERATOR, "getOrder", { order: ref })).data.order).toMatchObject({
            status: "disputed",
            disputeStatus: "lost",
        });
    });

    it("an amount-off code works only in its own currency", async () => {
        const w = await world();
        await w.call(OPERATOR, "createDiscount", {
            code: "EURO5",
            kind: "amount",
            value: 500,
            currency: "eur",
        });
        const r = await w.call(ANON, "createCheckout", {
            product: "app",
            variant: "personal",
            code: "EURO5",
        });
        expect(r.status).toBe(400);
        expect(r.data.error).toContain("discount code");
    });

    it("limits checkouts per address", async () => {
        const w = await world();
        for (let i = 0; i < 30; i++)
            await w.checkout({ product: "app", variant: "personal" }, "192.0.2.90");
        const r = await w.call(
            ANON,
            "createCheckout",
            { product: "app", variant: "personal" },
            "192.0.2.90",
        );
        expect(r.status).toBe(429);
        expect(r.retryAfter).toBeGreaterThan(0);
        expect(
            (
                await w.call(
                    ANON,
                    "createCheckout",
                    { product: "app", variant: "personal" },
                    "192.0.2.91",
                )
            ).status,
        ).toBe(201);
    });
});

describe("orders as CSV", () => {
    it("lists every order with exact amounts in the main unit", async () => {
        const w = await world();
        // 1. $29.00, then $10.00 of it refunded.
        const first = await buy(w);
        await w.deliver(w.stripe.refund(w.stripe.chargeOf(first.session), 1000));
        // 2. 15% off $29.00 is $4.35 (2900 × 15 / 100 = 435), so Stripe charges $24.65, plus
        //    $2.03 tax: 2900 − 435 + 203 = 2668.
        await w.call(OPERATOR, "createDiscount", { code: "SAVE15", value: 15 });
        const second = await w.checkout({ product: "app", variant: "personal", code: "SAVE15" });
        await w.deliver(
            w.stripe.pay(second.session, { email: "b@example.org", name: "B" }, { tax: 203 }),
        );
        // 3. Pay what you want, $7.50, by an address that starts like a formula.
        const third = await w.checkout({ product: "ebook", amount: 750 });
        await w.deliver(w.stripe.pay(third.session, { email: "=1+2@example.org", name: "C" }));
        // 4. ¥500: yen have no minor unit.
        await w.call(OPERATOR, "createProduct", { name: "Yen", slug: "yen", status: "published" });
        await w.call(OPERATOR, "createVariant", {
            product: "yen",
            name: "Default",
            amount: 500,
            currency: "jpy",
        });
        const fourth = await w.checkout({ product: "yen" });
        await w.deliver(w.stripe.pay(fourth.session));
        // 5. A checkout nobody paid.
        const fifth = await w.checkout({ product: "app", variant: "personal" });

        await w.call(OPERATOR, "createSeller", { email: "seller@example.com" });
        const token = (
            await w.call(OPERATOR, "createApiToken", {
                label: "books",
                email: "seller@example.com",
            })
        ).data.token as string;
        const get = (
            query = "",
            headers: Record<string, string> = { authorization: `Bearer ${token}` },
        ) =>
            w.app.web.handle(
                new Request(`${BASE}/api/orders.csv${query}`, { headers }),
                "192.0.2.60",
            );
        const res = await get();
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
        expect(res.headers.get("content-disposition")).toBe('attachment; filename="orders.csv"');
        const at = "2026-12-01T12:00:00.000Z";
        expect((await res.text()).split("\r\n")).toEqual([
            "order,created_at,paid_at,status,email,product,variant,currency,subtotal,discount,discount_code,tax,total,refunded,source,test_mode",
            `${first.ref},${at},${at},partially_refunded,buyer@example.org,app,personal,USD,29.00,0.00,,0.00,29.00,10.00,stripe,yes`,
            `${second.ref},${at},${at},paid,b@example.org,app,personal,USD,29.00,4.35,SAVE15,2.03,26.68,0.00,stripe,yes`,
            `${third.ref},${at},${at},paid,'=1+2@example.org,ebook,default,USD,7.50,0.00,,0.00,7.50,0.00,stripe,yes`,
            `${fourth.ref},${at},${at},paid,buyer@example.org,yen,default,JPY,500,0,,0,500,0,stripe,yes`,
            `${fifth.ref},${at},,pending,,app,personal,USD,29.00,0.00,,0.00,29.00,0.00,stripe,yes`,
            "",
        ]);
        const paid = await get("?status=paid");
        expect(paid.headers.get("content-disposition")).toBe(
            'attachment; filename="orders-paid.csv"',
        );
        expect(
            (await paid.text())
                .split("\r\n")
                .slice(1, -1)
                .map((l) => l.split(",")[0]),
        ).toEqual([first.ref, second.ref, third.ref, fourth.ref]);
        const audit = (await w.call(OPERATOR, "listAudit", { action: "orders.export" })).data
            .entries;
        expect(audit.map((e: { actor: string; detail: string }) => [e.actor, e.detail])).toEqual([
            ["seller:seller@example.com", JSON.stringify({ orders: 4, status: "paid" })],
            ["seller:seller@example.com", JSON.stringify({ orders: 5, status: null })],
        ]);
    });

    it("is only for sellers, from the orders page or with an API token", async () => {
        const w = await world();
        await buy(w);
        const { b } = await sellerBrowser(w);
        await b.get("/admin?status=paid");
        expect(b.lastHtml).toContain('href="/api/orders.csv?status=paid"');
        const own = await b.get("/api/orders.csv");
        expect(own.status).toBe(200);
        expect((await own.text()).split("\r\n")).toHaveLength(3);
        const anonymous = new Browser(w.app);
        expect((await anonymous.get("/api/orders.csv")).status).toBe(401);
        const wrong = await anonymous.request("/api/orders.csv", {
            headers: { authorization: "Bearer ks_wrong" },
        });
        expect(wrong.status).toBe(401);
        expect((await b.get("/api/orders.csv?status=refunded")).status).toBe(400);
        expect((await b.request("/api/orders.csv", { method: "POST" })).status).toBe(405);
    });
});
