import { SignatureError, StripeError, verifyWebhook } from "../stripe.ts";
import type { Ctx, P } from "./context.ts";
import { syncCharge, syncDispute, syncSession, syncSubscription } from "./orders.ts";

// Stripe webhooks. An event only says that something changed: each handler reads the object's
// current state back from Stripe and applies it, as Stripe's fulfilment guide recommends
// (docs.stripe.com/checkout/fulfillment). That makes replays harmless and the order in which
// events arrive irrelevant (Stripe doesn't guarantee it: docs.stripe.com/webhooks#event-ordering).

export interface WebhookAnswer {
    status: number;
    data: Record<string, unknown>;
}

const str = (v: unknown) => (typeof v === "string" ? v : null);

/** What to do with one verified event; the answer is recorded with the event's ID. */
export async function handleEvent(ctx: Ctx, event: P): Promise<string> {
    const type = String(event.type);
    const object = ((event.data as P | undefined)?.object ?? {}) as P;
    const who = `stripe:${String(event.id)}`;
    switch (type) {
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded":
        case "checkout.session.expired":
            return syncSession(ctx, object.id, who);
        case "checkout.session.async_payment_failed":
            return syncSession(ctx, object.id, who, { asyncFailed: true });
        case "customer.subscription.created":
        case "customer.subscription.updated":
        case "customer.subscription.deleted":
        case "customer.subscription.paused":
        case "customer.subscription.resumed":
            return syncSubscription(ctx, object.id, who);
        case "invoice.paid":
        case "invoice.payment_failed": {
            // The subscription moved under parent.subscription_details in API version 2025-03-31.
            const parent = (object.parent ?? {}) as P;
            const sub =
                str(((parent.subscription_details ?? {}) as P).subscription) ??
                str(object.subscription);
            return sub === null ? "not a subscription invoice" : syncSubscription(ctx, sub, who);
        }
        case "charge.refunded":
        case "charge.refund.updated":
            return syncCharge(ctx, object.object === "refund" ? object.charge : object.id, who);
        case "refund.created":
        case "refund.updated":
            return str(object.charge)
                ? syncCharge(ctx, object.charge, who)
                : "refund without a charge";
        case "charge.dispute.created":
        case "charge.dispute.updated":
        case "charge.dispute.closed":
        case "charge.dispute.funds_reinstated":
        case "charge.dispute.funds_withdrawn":
            return syncDispute(ctx, object.id, who);
        case "payment_intent.payment_failed":
            // Checkout keeps the session open so the buyer can try another card.
            return "ignored: the buyer can retry in Checkout";
        default:
            return "ignored";
    }
}

/**
 * POST /stripe/webhook. The signature is checked against the raw body before anything is
 * parsed; an event from the other mode (live versus test) is refused; an event already handled
 * is acknowledged without being handled again. If Stripe can't be reached to read the current
 * state, the answer is 503 and Stripe retries the delivery later.
 */
export async function receiveWebhook(
    ctx: Ctx,
    body: Buffer,
    signature: string | null,
): Promise<WebhookAnswer> {
    const secret = ctx.shop.webhookSecret;
    if (secret === null || ctx.stripe === null)
        return {
            status: 503,
            data: { error: "webhooks are not set up: set KEYSTALL_STRIPE_WEBHOOK_SECRET" },
        };
    try {
        verifyWebhook(body, signature, secret, ctx.now());
    } catch (err) {
        if (err instanceof SignatureError) {
            ctx.log(`refused a webhook: ${err.message}`);
            return { status: 400, data: { error: `signature check failed: ${err.message}` } };
        }
        throw err;
    }
    let event: P;
    try {
        event = JSON.parse(body.toString("utf8"));
    } catch {
        return { status: 400, data: { error: "the body is not JSON" } };
    }
    if (typeof event !== "object" || event === null || !/^evt_\w{4,250}$/.test(String(event.id)))
        return { status: 400, data: { error: "not a Stripe event" } };
    if (event.livemode !== ctx.shop.live) {
        return {
            status: 400,
            data: {
                error: ctx.shop.live
                    ? "a test-mode event sent to a live shop"
                    : "a live event sent to a test-mode shop",
            },
        };
    }
    const seen = ctx.db.get<{ result: string }>("SELECT result FROM stripe_events WHERE id = $id", {
        id: String(event.id),
    });
    if (seen)
        return { status: 200, data: { received: true, duplicate: true, result: seen.result } };
    let result: string;
    try {
        result = await handleEvent(ctx, event);
    } catch (err) {
        if (!(err instanceof StripeError)) throw err;
        // Outages, rate limits and a wrong key can pass; a missing object won't come back.
        if (err.status >= 500 || err.status === 429 || err.status === 401) {
            ctx.log(`webhook ${String(event.id)} will be retried: ${err.message}`);
            return { status: 503, data: { error: "Stripe could not be read; retry later" } };
        }
        result = `not applied: ${err.message}`;
    }
    ctx.db.run(
        "INSERT OR IGNORE INTO stripe_events (id, type, result, processed_at) VALUES ($id, $type, $result, $now)",
        { id: String(event.id), type: String(event.type), result, now: ctx.now() },
    );
    return { status: 200, data: { received: true, result } };
}
