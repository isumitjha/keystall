import { randomBytes } from "node:crypto";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { enqueue } from "../mail.ts";
import { decimalMoney, formatMoney } from "../money.ts";
import { isStripeId, type StripeObject } from "../stripe.ts";
import { normalizeEmail } from "../text.ts";
import {
    CHECKOUT_OPEN_MS,
    type DiscountRow,
    type ProductRow,
    redemptions,
    type VariantRow,
    variantsOf,
    visibleProduct,
} from "./catalog.ts";
import {
    actor,
    audit,
    type Ctx,
    customerEmail,
    customerId,
    email,
    iso,
    isSeller,
    limit,
    line,
    type P,
    type Viewer,
} from "./context.ts";
import { downloadLinks } from "./delivery.ts";
import {
    issueLicence,
    type LicenceRow,
    licenceJson,
    orderRevoked,
    reconcileLicences,
    testOrderInLiveShop,
} from "./licences.ts";

export interface OrderRow {
    id: number;
    ref: string;
    customer_id: number | null;
    product_id: number | null;
    variant_id: number | null;
    status: "pending" | "paid" | "failed" | "expired";
    currency: string;
    amount_subtotal: number;
    amount_discount: number;
    amount_tax: number;
    amount_total: number;
    amount_refunded: number;
    fully_refunded: number;
    dispute_status: string | null;
    discount_id: number | null;
    stripe_session: string | null;
    stripe_payment_intent: string | null;
    stripe_subscription: string | null;
    stripe_invoice: string | null;
    livemode: number;
    downloads: number;
    source: string;
    external_id: string | null;
    created_at: number;
    paid_at: number | null;
    fulfilled_at: number | null;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
export function newRef(): string {
    return `ord_${[...randomBytes(16)].map((b) => BASE32[b & 31]).join("")}`;
}

export function orderByRef(ctx: Ctx, ref: unknown): OrderRow | null {
    return ctx.db.get<OrderRow>("SELECT * FROM orders WHERE ref = $r", { r: String(ref) }) ?? null;
}

const orderById = (ctx: Ctx, id: number) =>
    ctx.db.get<OrderRow>("SELECT * FROM orders WHERE id = $id", { id }) as OrderRow;

/**
 * paid, refunded, partially_refunded or disputed once paid; otherwise the payment status. A
 * test-mode sale in a shop that now takes real payments is "test".
 */
export function displayStatus(ctx: Ctx, o: OrderRow): string {
    if (testOrderInLiveShop(ctx, o)) return "test";
    if (o.status !== "paid") return o.status;
    if (o.fully_refunded === 1) return "refunded";
    if (orderRevoked(ctx, o)) return "disputed";
    if (o.amount_refunded > 0) return "partially_refunded";
    return "paid";
}

// --- pricing and checkout ----------------------------------------------------------------

export interface Quote {
    product: ProductRow;
    variant: VariantRow;
    listAmount: number;
    discount: DiscountRow | null;
    discountAmount: number;
    total: number;
}

/**
 * The price of a purchase, worked out on the server from the catalog. The buyer chooses only
 * the product, the variant, a pay-what-you-want amount (never below its minimum) and a code.
 */
export function quote(ctx: Ctx, v: Viewer, p: P): Quote {
    const product = visibleProduct(ctx, v, p.product);
    if (product.status !== "published" && !isSeller(v)) throw notFound("no such product");
    const variants = variantsOf(ctx, product.id, false);
    let variant: VariantRow | undefined;
    if (p.variant !== undefined) variant = variants.find((x) => x.slug === p.variant);
    else if (variants.length === 1) variant = variants[0];
    else throw badRequest("choose a variant");
    if (variant === undefined) throw notFound("no such variant");
    let listAmount = variant.amount;
    if (variant.price_type === "pwyw" && p.amount !== undefined) {
        listAmount = p.amount as number;
        if (listAmount < variant.min_amount)
            throw badRequest(
                `the price must be at least ${formatMoney(variant.min_amount, variant.currency)}`,
            );
    }
    let discount: DiscountRow | null = null;
    let discountAmount = 0;
    if (typeof p.code === "string" && p.code.trim() !== "") {
        const d = ctx.db.get<DiscountRow>("SELECT * FROM discounts WHERE code = $c", {
            c: p.code.trim(),
        });
        const usable =
            d !== undefined &&
            d.active === 1 &&
            (d.expires_at === null || d.expires_at > ctx.now()) &&
            (d.product_id === null || d.product_id === product.id) &&
            (d.kind === "percent" || d.currency === variant.currency) &&
            (d.max_redemptions === null || redemptions(ctx, d.id) < d.max_redemptions);
        if (!usable || d === undefined) throw badRequest("that discount code can't be used here");
        if (variant.price_type === "pwyw")
            throw badRequest("discount codes don't apply to pay-what-you-want prices");
        discount = d;
        discountAmount =
            d.kind === "percent"
                ? Math.round((listAmount * d.value) / 100)
                : Math.min(d.value, listAmount);
    }
    const total = listAmount - discountAmount;
    if (total === 0 && variant.interval !== null)
        throw badRequest("a subscription needs a price above zero");
    return { product, variant, listAmount, discount, discountAmount, total };
}

const quoteJson = (ctx: Ctx, q: Quote) => ({
    product: q.product.slug,
    variant: q.variant.slug,
    currency: q.variant.currency,
    listAmount: q.listAmount,
    discountCode: q.discount?.code ?? null,
    discountAmount: q.discountAmount,
    amount: q.total,
    interval: q.variant.interval,
    intervalCount: q.variant.interval_count,
    // Stripe Tax, when it is on, adds tax at checkout.
    taxAddedAtCheckout: ctx.shop.tax === "exclusive",
});

function insertPending(ctx: Ctx, q: Quote, ref: string, buyer: string | null): number {
    return ctx.db.run(
        `INSERT INTO orders (ref, customer_id, product_id, variant_id, status, currency,
             amount_subtotal, amount_discount, amount_total, discount_id, livemode, created_at)
         VALUES ($ref, $c, $p, $v, 'pending', $cur, $sub, $disc, $total, $d, $live, $now)`,
        {
            ref,
            c: buyer === null ? null : customerId(ctx, buyer, null),
            p: q.product.id,
            v: q.variant.id,
            cur: q.variant.currency,
            sub: q.listAmount,
            disc: q.discountAmount,
            total: q.total,
            d: q.discount?.id ?? null,
            live: ctx.shop.live ? 1 : 0,
            now: ctx.now(),
        },
    ).id;
}

/** The page a buyer of a free order lands on; signed, so order references can't be tried out. */
export function freeThanksUrl(ctx: Ctx, ref: string): string {
    return `${ctx.baseUrl}/thanks?order=${ref}&t=${ctx.auth.sign("thanks", ref)}`;
}

/**
 * Starts a purchase. Paid ones get a Stripe Checkout Session on the seller's account (hosted by
 * Stripe, so card details never reach this server); free ones are fulfilled at once.
 */
export async function createCheckout(ctx: Ctx, v: Viewer, p: P, dryRun: boolean) {
    limit(ctx, v, "checkoutIp");
    // Checked again inside the transaction that records the order, so a code's last use
    // can't be taken twice.
    const q = quote(ctx, v, p);
    const buyer = p.email === undefined || p.email === "" ? null : email(p.email);
    if (dryRun) return quoteJson(ctx, q);
    const ref = newRef();
    if (q.total === 0) {
        if (buyer === null) throw badRequest("email is required for a free order");
        ctx.db.tx(() => {
            const id = insertPending(ctx, quote(ctx, v, p), ref, buyer);
            ctx.db.run(
                "UPDATE orders SET status = 'paid', source = 'free', paid_at = $now WHERE id = $id",
                {
                    now: ctx.now(),
                    id,
                },
            );
            audit(ctx, actor(v), "order.free", ref, quoteJson(ctx, q));
            fulfil(ctx, id, actor(v));
        });
        return { url: freeThanksUrl(ctx, ref), order: { ref, ...quoteJson(ctx, q) } };
    }
    const stripe = ctx.stripe;
    if (stripe === null)
        throw new ApiError(503, "payments are not set up yet: set KEYSTALL_STRIPE_SECRET_KEY");
    const mode = q.variant.interval === null ? "payment" : "subscription";
    const variants = variantsOf(ctx, q.product.id, false);
    const name = variants.length > 1 ? `${q.product.name}: ${q.variant.name}` : q.product.name;
    // The order exists before Stripe hears of it, so a payment can always be matched to it.
    const orderId = ctx.db.tx(() => insertPending(ctx, quote(ctx, v, p), ref, buyer));
    const metadata = { keystall_order: ref };
    let session: StripeObject;
    try {
        session = await stripe.createCheckoutSession(
            {
                mode,
                line_items: [
                    {
                        quantity: 1,
                        price_data: {
                            currency: q.variant.currency,
                            unit_amount: q.total,
                            product_data: {
                                name: name.slice(0, 250),
                                ...(q.discount
                                    ? { description: `Discount code ${q.discount.code} applied` }
                                    : {}),
                            },
                            ...(mode === "subscription"
                                ? {
                                      recurring: {
                                          interval: q.variant.interval,
                                          interval_count: q.variant.interval_count,
                                      },
                                  }
                                : {}),
                            ...(ctx.shop.tax ? { tax_behavior: ctx.shop.tax } : {}),
                        },
                    },
                ],
                success_url: `${ctx.baseUrl}/thanks?session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${ctx.baseUrl}/p/${q.product.slug}`,
                client_reference_id: ref,
                metadata,
                ...(mode === "payment"
                    ? { payment_intent_data: { metadata }, customer_creation: "always" }
                    : { subscription_data: { metadata } }),
                ...(buyer ? { customer_email: buyer } : {}),
                ...(ctx.shop.tax ? { automatic_tax: { enabled: true } } : {}),
                expires_at: Math.floor((ctx.now() + CHECKOUT_OPEN_MS) / 1000),
            },
            `keystall-${ref}`,
        );
    } catch (err) {
        ctx.db.run("UPDATE orders SET status = 'failed' WHERE id = $id", { id: orderId });
        const status = (err as { status?: number }).status;
        throw new ApiError(
            status !== undefined && status < 500 ? 400 : 502,
            (err as Error).message,
        );
    }
    if (
        !isStripeId(session.id, "cs") ||
        typeof session.url !== "string" ||
        !session.url.startsWith("https://")
    ) {
        throw new ApiError(502, "Stripe returned an unexpected Checkout Session");
    }
    ctx.db.tx(() => {
        ctx.db.run("UPDATE orders SET stripe_session = $s, livemode = $l WHERE id = $id", {
            s: session.id as string,
            l: session.livemode === true ? 1 : 0,
            id: orderId,
        });
        audit(ctx, actor(v), "checkout.create", ref, quoteJson(ctx, q));
    });
    return { url: session.url, order: { ref, ...quoteJson(ctx, q) } };
}

// --- fulfilment ----------------------------------------------------------------------------

/**
 * Issues the order's licence and queues its receipt, exactly once however often it is called:
 * the fulfilled_at update is the gate, inside the caller's transaction.
 */
export function fulfil(ctx: Ctx, orderId: number, who: string): boolean {
    const gate = ctx.db.run(
        "UPDATE orders SET fulfilled_at = $now WHERE id = $id AND status = 'paid' AND fulfilled_at IS NULL",
        { now: ctx.now(), id: orderId },
    );
    if (gate.changes === 0) return false;
    const order = orderById(ctx, orderId);
    const product = ctx.db.get<ProductRow>("SELECT * FROM products WHERE id = $id", {
        id: order.product_id ?? -1,
    });
    const variant = ctx.db.get<VariantRow>("SELECT * FROM variants WHERE id = $id", {
        id: order.variant_id ?? -1,
    });
    if (product?.licence_keys === 1) {
        issueLicence(ctx, {
            orderId,
            productId: product.id,
            variantId: variant?.id ?? null,
            customerId: order.customer_id,
            format: product.key_format,
            activationLimit: variant?.activation_limit ?? null,
            // A subscription's key lasts as long as the subscription instead.
            licenceDays: variant?.interval ? null : (variant?.licence_days ?? null),
        });
    }
    // A refund or chargeback that arrived before the payment event still applies.
    reconcileLicences(ctx, orderId, who);
    audit(ctx, who, "order.fulfilled", order.ref);
    const fresh = orderById(ctx, orderId);
    if (!orderRevoked(ctx, fresh)) queueReceipt(ctx, fresh, product ?? null, variant ?? null);
    return true;
}

function queueReceipt(
    ctx: Ctx,
    order: OrderRow,
    product: ProductRow | null,
    variant: VariantRow | null,
) {
    const to = ctx.db.get<{ email: string }>("SELECT email FROM customers WHERE id = $id", {
        id: order.customer_id ?? -1,
    })?.email;
    if (!to || product === null) return;
    const keys = ctx.db.all<{ key: string }>(
        "SELECT key FROM licences WHERE order_id = $o ORDER BY id",
        { o: order.id },
    );
    const files = downloadLinks(ctx, order, ctx.shop.downloadLinkHours);
    const lines = [
        `Thank you for buying ${product.name}${variant && variant.name !== "Default" ? ` (${variant.name})` : ""} from ${ctx.shop.name}.`,
        "",
        `Order: ${order.ref}`,
        `Paid: ${formatMoney(order.amount_total, order.currency)}`,
    ];
    if (order.livemode === 0 && order.source === "stripe")
        lines.push("(Test mode: no real payment was taken.)");
    if (keys.length > 0) lines.push("", ...keys.map((k) => `Licence key: ${k.key}`));
    if (files.length > 0) {
        lines.push("", `Downloads (these links work for ${ctx.shop.downloadLinkHours} hours):`);
        for (const f of files) lines.push(`  ${f.name}: ${f.url}`);
    }
    lines.push("", `Your keys and fresh download links are always at ${ctx.baseUrl}/account`);
    enqueue(ctx, { to, subject: `Your purchase: ${product.name}`, text: lines.join("\n") });
}

const str = (v: unknown) => (typeof v === "string" ? v : null);
const ms = (seconds: unknown) => (typeof seconds === "number" ? seconds * 1000 : null);

/** Brings an order in line with its Checkout Session, as read from Stripe just now. */
export async function syncSession(
    ctx: Ctx,
    sessionId: unknown,
    who: string,
    hint: { asyncFailed?: boolean } = {},
) {
    if (ctx.stripe === null) throw new ApiError(503, "payments are not set up");
    const s = await ctx.stripe.retrieveCheckoutSession(sessionId);
    const ref = str(s.client_reference_id) ?? str((s.metadata as P | undefined)?.keystall_order);
    const found =
        ctx.db.get<OrderRow>("SELECT * FROM orders WHERE stripe_session = $s", {
            s: String(s.id),
        }) ??
        (ref === null
            ? undefined
            : ctx.db.get<OrderRow>(
                  "SELECT * FROM orders WHERE ref = $r AND stripe_session IS NULL",
                  { r: ref },
              ));
    if (found === undefined) return "not a keystall checkout";
    const paid = s.payment_status === "paid" || s.payment_status === "no_payment_required";
    const sub =
        paid && s.mode === "subscription" && str(s.subscription)
            ? await ctx.stripe.retrieveSubscription(s.subscription)
            : null;
    return ctx.db.tx(() => {
        // Read again inside the transaction: another delivery may have got here first.
        const order = orderById(ctx, found.id);
        if (paid) {
            markPaid(ctx, order, s, who);
            if (sub) applySubscription(ctx, order.id, sub, who);
            return "paid";
        }
        if (order.status === "pending" && s.status === "expired") {
            ctx.db.run("UPDATE orders SET status = 'expired' WHERE id = $id", { id: order.id });
            audit(ctx, who, "order.expired", order.ref);
            return "expired";
        }
        if (order.status === "pending" && hint.asyncFailed) {
            ctx.db.run("UPDATE orders SET status = 'failed' WHERE id = $id", { id: order.id });
            audit(ctx, who, "order.payment_failed", order.ref);
            return "failed";
        }
        return order.status;
    });
}

function markPaid(ctx: Ctx, order: OrderRow, s: StripeObject, who: string) {
    const details = (s.customer_details ?? {}) as P;
    const address = normalizeEmail(str(details.email) ?? str(s.customer_email) ?? "");
    const buyer =
        address === null ? order.customer_id : customerId(ctx, address, str(details.name));
    const totals = (s.total_details ?? {}) as P;
    const pi = str(s.payment_intent);
    if (order.status !== "paid") {
        ctx.db.run(
            `UPDATE orders SET status = 'paid', customer_id = $c, amount_tax = $tax, amount_total = $total,
                 stripe_session = $s, stripe_payment_intent = $pi, stripe_subscription = $sub,
                 stripe_invoice = $inv, livemode = $live, paid_at = $now
             WHERE id = $id`,
            {
                c: buyer,
                tax: typeof totals.amount_tax === "number" ? totals.amount_tax : 0,
                total: typeof s.amount_total === "number" ? s.amount_total : order.amount_total,
                s: String(s.id),
                pi,
                sub: str(s.subscription),
                inv: str(s.invoice),
                live: s.livemode === true ? 1 : 0,
                now: ctx.now(),
                id: order.id,
            },
        );
        audit(ctx, who, "order.paid", order.ref, { amount: s.amount_total, currency: s.currency });
    }
    if (pi !== null) {
        ctx.db.run(
            `INSERT INTO payments (payment_intent, order_id, first, amount) VALUES ($pi, $o, 1, $a)
             ON CONFLICT (payment_intent) DO UPDATE SET first = 1`,
            {
                pi,
                o: order.id,
                a: typeof s.amount_total === "number" ? s.amount_total : order.amount_total,
            },
        );
    }
    fulfil(ctx, order.id, who);
}

// --- subscriptions -----------------------------------------------------------------------

function applySubscription(ctx: Ctx, orderId: number, sub: StripeObject, who: string) {
    const items = ((sub.items as P | undefined)?.data ?? []) as P[];
    const periodEnd = Math.max(
        0,
        ...items.map((i) => (typeof i.current_period_end === "number" ? i.current_period_end : 0)),
    );
    const before = ctx.db.get<{ status: string }>(
        "SELECT status FROM subscriptions WHERE stripe_id = $s",
        {
            s: String(sub.id),
        },
    );
    ctx.db.run(
        `INSERT INTO subscriptions (stripe_id, order_id, status, cancel_at, ended_at, current_period_end, updated_at)
         VALUES ($s, $o, $status, $cancel, $ended, $end, $now)
         ON CONFLICT (stripe_id) DO UPDATE SET status = $status, cancel_at = $cancel, ended_at = $ended,
             current_period_end = $end, updated_at = $now`,
        {
            s: String(sub.id),
            o: orderId,
            status: String(sub.status),
            cancel: ms(sub.cancel_at),
            ended: ms(sub.ended_at),
            end: periodEnd === 0 ? null : periodEnd * 1000,
            now: ctx.now(),
        },
    );
    ctx.db.run(
        "UPDATE orders SET stripe_subscription = $s WHERE id = $id AND stripe_subscription IS NULL",
        {
            s: String(sub.id),
            id: orderId,
        },
    );
    if (before?.status !== sub.status) {
        audit(ctx, who, "subscription.status", orderById(ctx, orderId).ref, {
            from: before?.status ?? null,
            to: sub.status,
        });
    }
}

/** Applies a subscription's current state, read from Stripe, whatever order events came in. */
export async function syncSubscription(ctx: Ctx, subId: unknown, who: string) {
    if (ctx.stripe === null) throw new ApiError(503, "payments are not set up");
    const sub = await ctx.stripe.retrieveSubscription(subId);
    const ref = str((sub.metadata as P | undefined)?.keystall_order);
    const order =
        ctx.db.get<OrderRow>("SELECT * FROM orders WHERE stripe_subscription = $s", {
            s: String(sub.id),
        }) ?? (ref === null ? undefined : (orderByRef(ctx, ref) ?? undefined));
    if (order === undefined) return "not a keystall subscription";
    ctx.db.tx(() => applySubscription(ctx, order.id, sub, who));
    return `subscription ${String(sub.status)}`;
}

// --- refunds and disputes ----------------------------------------------------------------

/** The order a PaymentIntent paid for: a first payment, or a subscription renewal. */
async function orderForPayment(
    ctx: Ctx,
    pi: string,
): Promise<{ order: OrderRow; first: boolean } | null> {
    const known = ctx.db.get<{ order_id: number; first: number }>(
        "SELECT order_id, first FROM payments WHERE payment_intent = $pi",
        { pi },
    );
    if (known) return { order: orderById(ctx, known.order_id), first: known.first === 1 };
    const direct = ctx.db.get<OrderRow>("SELECT * FROM orders WHERE stripe_payment_intent = $pi", {
        pi,
    });
    if (direct) return { order: direct, first: true };
    const stripe = ctx.stripe;
    if (stripe === null) return null;
    const intent = await stripe.retrievePaymentIntent(pi);
    const ref = str((intent.metadata as P | undefined)?.keystall_order);
    const byRef = ref === null ? null : orderByRef(ctx, ref);
    if (byRef) return { order: byRef, first: true };
    const invoiceId = await stripe.invoiceForPaymentIntent(pi);
    if (invoiceId === null) return null;
    const firstInvoice = ctx.db.get<OrderRow>("SELECT * FROM orders WHERE stripe_invoice = $i", {
        i: invoiceId,
    });
    if (firstInvoice) return { order: firstInvoice, first: true };
    const invoice = await stripe.retrieveInvoice(invoiceId);
    const parent = (invoice.parent ?? {}) as P;
    const subId =
        str(((parent.subscription_details ?? {}) as P).subscription) ?? str(invoice.subscription);
    if (subId === null) return null;
    const bySub = ctx.db.get<OrderRow>("SELECT * FROM orders WHERE stripe_subscription = $s", {
        s: subId,
    });
    if (bySub === undefined) return null;
    return { order: bySub, first: invoice.billing_reason === "subscription_create" };
}

/**
 * Applies a charge's refunds. A full refund of the first payment revokes the order's licences
 * and downloads; a partial refund, or a refunded renewal, is recorded and left to the seller.
 */
export async function syncCharge(ctx: Ctx, chargeId: unknown, who: string) {
    if (ctx.stripe === null) throw new ApiError(503, "payments are not set up");
    const charge = await ctx.stripe.retrieveCharge(chargeId);
    const pi = str(charge.payment_intent);
    if (pi === null) return "charge without a payment intent";
    const found = await orderForPayment(ctx, pi);
    if (found === null) return "not a keystall payment";
    const { order, first } = found;
    return ctx.db.tx(() => {
        ctx.db.run(
            `INSERT INTO payments (payment_intent, order_id, first, amount, refunded) VALUES ($pi, $o, $f, $a, $r)
             ON CONFLICT (payment_intent) DO UPDATE SET amount = $a, refunded = MAX(refunded, $r)`,
            {
                pi,
                o: order.id,
                f: first ? 1 : 0,
                a: Number(charge.amount ?? 0),
                r: Number(charge.amount_refunded ?? 0),
            },
        );
        const totals = ctx.db.get<{ refunded: number; full: number }>(
            `SELECT COALESCE(SUM(refunded), 0) AS refunded,
                    COALESCE(MAX(first = 1 AND amount > 0 AND refunded >= amount), 0) AS full
             FROM payments WHERE order_id = $o`,
            { o: order.id },
        ) as { refunded: number; full: number };
        ctx.db.run("UPDATE orders SET amount_refunded = $r, fully_refunded = $f WHERE id = $id", {
            r: totals.refunded,
            f: totals.full,
            id: order.id,
        });
        if (totals.refunded !== order.amount_refunded)
            audit(ctx, who, "order.refund", order.ref, {
                refunded: totals.refunded,
                full: totals.full === 1,
            });
        reconcileLicences(ctx, order.id, who);
        return totals.full === 1
            ? "refunded"
            : totals.refunded > 0
              ? "partially refunded"
              : "no refund";
    });
}

/** Applies a dispute's current status: access stops while it is open or lost, and returns if won. */
export async function syncDispute(ctx: Ctx, disputeId: unknown, who: string) {
    if (ctx.stripe === null) throw new ApiError(503, "payments are not set up");
    const dispute = await ctx.stripe.retrieveDispute(disputeId);
    let pi = str(dispute.payment_intent);
    if (pi === null && str(dispute.charge))
        pi = str((await ctx.stripe.retrieveCharge(dispute.charge)).payment_intent);
    if (pi === null) return "dispute without a payment intent";
    const found = await orderForPayment(ctx, pi);
    if (found === null) return "not a keystall payment";
    const status = String(dispute.status);
    const order = found.order;
    const worst = ctx.db.tx(() => {
        ctx.db.run(
            `INSERT INTO disputes (stripe_id, order_id, status, updated_at) VALUES ($id, $o, $s, $now)
             ON CONFLICT (stripe_id) DO UPDATE SET status = $s, updated_at = $now`,
            { id: String(dispute.id), o: order.id, s: status, now: ctx.now() },
        );
        // An order can have several disputes (a first payment and renewals): the worst one counts.
        const all = ctx.db
            .all<{ status: string }>("SELECT status FROM disputes WHERE order_id = $o", {
                o: order.id,
            })
            .map((d) => d.status);
        const worst = worstDispute(all);
        ctx.db.run("UPDATE orders SET dispute_status = $s WHERE id = $id", {
            s: worst,
            id: order.id,
        });
        if (order.dispute_status !== worst)
            audit(ctx, who, "order.dispute", order.ref, {
                dispute: String(dispute.id),
                status,
                order: worst,
            });
        reconcileLicences(ctx, order.id, who);
        return worst;
    });
    return `dispute ${status}${worst === status ? "" : `; the order stays ${worst}`}`;
}

/** Lost beats open, open beats an inquiry, and anything beats a dispute the seller won. */
const DISPUTE_RANK = [
    "lost",
    "needs_response",
    "under_review",
    "appeal_needs_response",
    "appeal_under_review",
    "warning_needs_response",
    "warning_under_review",
    "warning_closed",
    "prevented",
    "won",
];

export function worstDispute(statuses: string[]): string | null {
    const rank = (s: string) => (DISPUTE_RANK.includes(s) ? DISPUTE_RANK.indexOf(s) : 0);
    return statuses.reduce<string | null>(
        (w, s) => (w === null || rank(s) < rank(w) ? s : w),
        null,
    );
}

// --- seller operations -------------------------------------------------------------------

export function orderJson(ctx: Ctx, o: OrderRow) {
    const info = ctx.db.get<{
        product: string | null;
        variant: string | null;
        email: string | null;
        code: string | null;
        download_limit: number | null;
    }>(
        `SELECT p.slug AS product, v.slug AS variant, c.email, d.code, v.download_limit
         FROM orders o LEFT JOIN products p ON p.id = o.product_id LEFT JOIN variants v ON v.id = o.variant_id
         LEFT JOIN customers c ON c.id = o.customer_id LEFT JOIN discounts d ON d.id = o.discount_id
         WHERE o.id = $id`,
        { id: o.id },
    );
    const sub = o.stripe_subscription
        ? ctx.db.get<{
              status: string;
              cancel_at: number | null;
              ended_at: number | null;
              current_period_end: number | null;
          }>(
              "SELECT status, cancel_at, ended_at, current_period_end FROM subscriptions WHERE stripe_id = $s",
              { s: o.stripe_subscription },
          )
        : undefined;
    const licences = ctx.db.all<LicenceRow>(
        "SELECT * FROM licences WHERE order_id = $o ORDER BY id",
        { o: o.id },
    );
    return {
        ref: o.ref,
        status: displayStatus(ctx, o),
        product: info?.product ?? null,
        variant: info?.variant ?? null,
        email: info?.email ?? null,
        currency: o.currency,
        amountSubtotal: o.amount_subtotal,
        amountDiscount: o.amount_discount,
        amountTax: o.amount_tax,
        amountTotal: o.amount_total,
        amountRefunded: o.amount_refunded,
        discountCode: info?.code ?? null,
        disputeStatus: o.dispute_status,
        licences: licences.map((l) => licenceJson(ctx, l)),
        downloads: o.downloads,
        downloadLimit: info?.download_limit ?? null,
        subscription: sub
            ? {
                  status: sub.status,
                  cancelAt: iso(sub.cancel_at),
                  endedAt: iso(sub.ended_at),
                  currentPeriodEnd: iso(sub.current_period_end),
              }
            : null,
        source: o.source,
        livemode: o.livemode === 1,
        /** Paid with Stripe's test cards: no real money moved. */
        testMode: o.source === "stripe" && o.livemode === 0,
        stripeSession: o.stripe_session,
        createdAt: iso(o.created_at),
        paidAt: iso(o.paid_at),
    };
}

export function listOrders(ctx: Ctx, _v: Viewer, p: P) {
    const rows = ctx.db.all<OrderRow>(
        `SELECT o.* FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
         WHERE ($status IS NULL OR o.status = $status) AND ($email IS NULL OR c.email = $email)
         ORDER BY o.id DESC LIMIT $limit OFFSET $offset`,
        {
            status: (p.status as string | undefined) ?? null,
            email: (p.email as string | undefined) ?? null,
            limit: (p.limit as number | undefined) ?? 50,
            offset: (p.offset as number | undefined) ?? 0,
        },
    );
    return { orders: rows.map((o) => orderJson(ctx, o)) };
}

const CSV_COLUMNS = [
    "order",
    "created_at",
    "paid_at",
    "status",
    "email",
    "product",
    "variant",
    "currency",
    "subtotal",
    "discount",
    "discount_code",
    "tax",
    "total",
    "refunded",
    "source",
    "test_mode",
];

/**
 * A text cell. One that starts like a formula gets a leading quote, so a spreadsheet shows it
 * instead of running it (an email address may start with "=").
 */
function csvText(value: string | null): string {
    const text = value ?? "";
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/**
 * Orders as CSV, oldest first, for bookkeeping. Amounts are in the currency's main unit, as
 * stored: the first payment only, with every refund of the order (renewals included).
 */
export function ordersCsv(ctx: Ctx, v: Viewer, status: string | null): string {
    const rows = ctx.db.all<OrderRow>(
        "SELECT * FROM orders WHERE ($status IS NULL OR status = $status) ORDER BY id",
        { status },
    );
    const lines = [CSV_COLUMNS.join(",")];
    for (const row of rows) {
        const o = orderJson(ctx, row);
        const money = (amount: number) => decimalMoney(amount, o.currency);
        lines.push(
            [
                csvText(o.ref),
                o.createdAt ?? "",
                o.paidAt ?? "",
                csvText(o.status),
                csvText(o.email),
                csvText(o.product),
                csvText(o.variant),
                o.currency.toUpperCase(),
                money(o.amountSubtotal),
                money(o.amountDiscount),
                csvText(o.discountCode),
                money(o.amountTax),
                money(o.amountTotal),
                money(o.amountRefunded),
                csvText(o.source),
                o.testMode ? "yes" : "no",
            ].join(","),
        );
    }
    audit(ctx, actor(v), "orders.export", "", { orders: rows.length, status });
    return `${lines.join("\r\n")}\r\n`;
}

function orderOrFail(ctx: Ctx, ref: unknown): OrderRow {
    const o = orderByRef(ctx, ref);
    if (o === null) throw notFound("no such order");
    return o;
}

export function getOrder(ctx: Ctx, _v: Viewer, p: P) {
    return { order: orderJson(ctx, orderOrFail(ctx, p.order)) };
}

/** Reads an order's session, subscription and payment back from Stripe: for a missed webhook. */
export async function syncOrder(ctx: Ctx, v: Viewer, p: P, dryRun: boolean) {
    const o = orderOrFail(ctx, p.order);
    if (dryRun) return { order: orderJson(ctx, o) };
    const who = actor(v);
    if (o.stripe_session) await syncSession(ctx, o.stripe_session, who);
    const fresh = orderOrFail(ctx, p.order);
    if (fresh.stripe_subscription) await syncSubscription(ctx, fresh.stripe_subscription, who);
    if (fresh.stripe_payment_intent && ctx.stripe) {
        const intent = await ctx.stripe.retrievePaymentIntent(fresh.stripe_payment_intent);
        if (str(intent.latest_charge)) await syncCharge(ctx, intent.latest_charge, who);
    }
    return { order: orderJson(ctx, orderOrFail(ctx, p.order)) };
}

/** Gives a product to someone without a payment: a review copy, a replacement, a prize. */
export function createManualOrder(ctx: Ctx, v: Viewer, p: P) {
    const q = quote(ctx, v, {
        product: p.product,
        ...(p.variant === undefined ? {} : { variant: p.variant }),
    });
    const buyer = email(p.email);
    const name = p.name === undefined ? null : line(p.name, "name", 1, 120);
    const ref = newRef();
    const id = ctx.db.run(
        `INSERT INTO orders (ref, customer_id, product_id, variant_id, status, currency,
             amount_subtotal, amount_total, source, created_at, paid_at)
         VALUES ($ref, $c, $p, $v, 'paid', $cur, 0, 0, 'manual', $now, $now)`,
        {
            ref,
            c: customerId(ctx, buyer, name),
            p: q.product.id,
            v: q.variant.id,
            cur: q.variant.currency,
            now: ctx.now(),
        },
    ).id;
    audit(ctx, actor(v), "order.manual", ref, { product: q.product.slug, email: buyer });
    fulfil(ctx, id, actor(v));
    return { order: orderJson(ctx, orderById(ctx, id)) };
}

// --- what buyers see ---------------------------------------------------------------------

export function purchasesJson(ctx: Ctx, orders: OrderRow[], linkHours: number) {
    return orders.map((o) => {
        const product = ctx.db.get<{ name: string; slug: string }>(
            "SELECT name, slug FROM products WHERE id = $id",
            {
                id: o.product_id ?? -1,
            },
        );
        const variant = ctx.db.get<{ name: string }>("SELECT name FROM variants WHERE id = $id", {
            id: o.variant_id ?? -1,
        });
        const access = o.status === "paid" && !orderRevoked(ctx, o);
        const licences = ctx.db.all<LicenceRow>(
            "SELECT * FROM licences WHERE order_id = $o ORDER BY id",
            { o: o.id },
        );
        return {
            ref: o.ref,
            status: displayStatus(ctx, o),
            product: product?.name ?? "A deleted product",
            productSlug: product?.slug ?? null,
            variant: variant?.name ?? null,
            amountTotal: o.amount_total,
            currency: o.currency,
            paidAt: iso(o.paid_at),
            licences: licences.map((l) => {
                const j = licenceJson(ctx, l);
                return {
                    key: j.key,
                    status: j.status,
                    activationLimit: j.activationLimit,
                    activations: j.activations,
                    expiresAt: j.expiresAt,
                };
            }),
            downloads: access ? downloadLinks(ctx, o, linkHours) : [],
        };
    });
}

/** The signed-in buyer's purchases, with fresh download links valid for an hour. */
export function myPurchases(ctx: Ctx, v: Viewer, _p: P) {
    const address = customerEmail(v);
    const orders = ctx.db.all<OrderRow>(
        `SELECT o.* FROM orders o JOIN customers c ON c.id = o.customer_id
         WHERE c.email = $e AND o.status = 'paid' ORDER BY o.id DESC`,
        { e: address },
    );
    return { email: address, purchases: purchasesJson(ctx, orders, 1) };
}

/**
 * Emails a buyer a link to their purchases. The answer is the same whether or not the address
 * has bought anything, so nobody can find out who the shop's customers are.
 */
export function requestAccountLink(ctx: Ctx, v: Viewer, p: P) {
    const address = email(p.email);
    limit(ctx, v, "magicIp");
    limit(ctx, v, "magicEmail", address);
    const known = ctx.db.get(
        "SELECT 1 FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.email = $e AND o.status = 'paid'",
        { e: address },
    );
    if (known !== undefined) {
        const token = ctx.auth.createMagicLink(address);
        enqueue(ctx, {
            to: address,
            subject: `Your purchases at ${ctx.shop.name}`,
            text: [
                `Open this link to see your licence keys and download your files from ${ctx.shop.name}:`,
                "",
                `${ctx.baseUrl}/account/verify?token=${token}`,
                "",
                "The link works once, for 30 minutes. If you didn't ask for it, ignore this email.",
            ].join("\n"),
        });
    }
    return { sent: true };
}
