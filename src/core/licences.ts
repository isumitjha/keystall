import { randomInt, randomUUID } from "node:crypto";
import { badRequest, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
import { cleanLine } from "../text.ts";
import { actor, audit, type Ctx, customerEmail, iso, type P, type Viewer } from "./context.ts";

// Licence keys: issuing them, the Lemon Squeezy and Gumroad compatible endpoints apps call,
// and the seller's tools. Lemon Squeezy's licence API is documented at
// docs.lemonsqueezy.com/api/license-api; the shapes below follow it field by field.

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols: no 0/O or 1/I to misread

export function generateKey(format: string): string {
    if (format === "uuid") return randomUUID();
    return format.replace(/X/g, () => ALPHABET[randomInt(ALPHABET.length)] as string);
}

export interface LicenceRow {
    id: number;
    key: string;
    order_id: number | null;
    product_id: number | null;
    variant_id: number | null;
    customer_id: number | null;
    activation_limit: number | null;
    disabled: number;
    disabled_reason: "refunded" | "disputed" | "seller" | null;
    expires_at: number | null;
    uses: number;
    source: string;
    external_id: string | null;
    ls_key_id: number | null;
    created_at: number;
}

/** Issues a key for an order. Keys are random, so a clash is retried rather than expected. */
export function issueLicence(
    ctx: Ctx,
    o: {
        orderId: number;
        productId: number;
        variantId: number | null;
        customerId: number | null;
        format: string;
        activationLimit: number | null;
        licenceDays: number | null;
    },
): LicenceRow {
    const now = ctx.now();
    for (let attempt = 0; ; attempt++) {
        const key = generateKey(o.format);
        if (ctx.db.get("SELECT 1 FROM licences WHERE key = $k", { k: key }) !== undefined) {
            if (attempt > 5) throw new Error("could not generate a unique licence key");
            continue;
        }
        const { id } = ctx.db.run(
            `INSERT INTO licences (key, order_id, product_id, variant_id, customer_id,
                 activation_limit, expires_at, created_at)
             VALUES ($key, $o, $p, $v, $c, $limit, $exp, $now)`,
            {
                key,
                o: o.orderId,
                p: o.productId,
                v: o.variantId,
                c: o.customerId,
                limit: o.activationLimit,
                exp: o.licenceDays === null ? null : now + o.licenceDays * 86_400_000,
                now,
            },
        );
        return ctx.db.get<LicenceRow>("SELECT * FROM licences WHERE id = $id", {
            id,
        }) as LicenceRow;
    }
}

/** Stripe dispute statuses during which, or after which, the buyer loses access. */
const REVOKING_DISPUTES = new Set([
    "needs_response",
    "under_review",
    "lost",
    "appeal_needs_response",
    "appeal_under_review",
]);

/**
 * Makes an order's licences follow its payment: disabled while it is fully refunded or under a
 * chargeback, enabled again if the dispute is won. Keys a seller disabled stay disabled.
 */
export function reconcileLicences(ctx: Ctx, orderId: number, who: string): void {
    const order = ctx.db.get<{
        fully_refunded: number;
        dispute_status: string | null;
        ref: string;
    }>("SELECT fully_refunded, dispute_status, ref FROM orders WHERE id = $id", { id: orderId });
    if (order === undefined) return;
    const reason =
        order.fully_refunded === 1
            ? "refunded"
            : order.dispute_status !== null && REVOKING_DISPUTES.has(order.dispute_status)
              ? "disputed"
              : null;
    const r = ctx.db.run(
        `UPDATE licences SET disabled = $d, disabled_reason = $r
         WHERE order_id = $o AND (disabled_reason IS NULL OR disabled_reason IN ('refunded', 'disputed'))
           AND (disabled != $d OR disabled_reason IS NOT $r)`,
        { d: reason === null ? 0 : 1, r: reason, o: orderId },
    );
    if (r.changes > 0) {
        audit(ctx, who, reason === null ? "licences.enabled" : "licences.disabled", order.ref, {
            licences: r.changes,
            ...(reason ? { reason } : {}),
        });
    }
}

export interface OrderAccess {
    fully_refunded: number;
    dispute_status: string | null;
    source: string;
    livemode: number;
}

/**
 * A Stripe sale made in test mode. Once the shop takes real payments, such orders give no
 * access: test cards cost nothing, and a test payment can't be refunded or disputed live.
 */
export const testOrderInLiveShop = (ctx: Ctx, o: { source: string; livemode: number }) =>
    ctx.shop.live && o.source === "stripe" && o.livemode === 0;

export const orderRevoked = (ctx: Ctx, o: OrderAccess) =>
    o.fully_refunded === 1 ||
    (o.dispute_status !== null && REVOKING_DISPUTES.has(o.dispute_status)) ||
    testOrderInLiveShop(ctx, o);

interface SubscriptionRow {
    status: string;
    cancel_at: number | null;
    ended_at: number | null;
    updated_at: number;
}

const ENDED = new Set(["canceled", "unpaid", "incomplete_expired"]);
const ACTIVE = new Set(["active", "trialing"]);

function subscriptionOf(ctx: Ctx, lic: LicenceRow): SubscriptionRow | null {
    if (lic.order_id === null) return null;
    return (
        ctx.db.get<SubscriptionRow>(
            `SELECT s.status, s.cancel_at, s.ended_at, s.updated_at FROM subscriptions s
             JOIN orders o ON o.stripe_subscription = s.stripe_id WHERE o.id = $o`,
            { o: lic.order_id },
        ) ?? null
    );
}

export interface LicenceState {
    status: "inactive" | "active" | "expired" | "disabled";
    expiresAt: number | null;
    activations: number;
    /** A subscription that is past due, unpaid or incomplete: no new activations. */
    subscriptionInactive: boolean;
}

/** A key's status as Lemon Squeezy defines it, with expiry following its subscription. */
export function licenceState(ctx: Ctx, lic: LicenceRow): LicenceState {
    const activations =
        ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM activations WHERE licence_id = $l", {
            l: lic.id,
        })?.n ?? 0;
    const sub = subscriptionOf(ctx, lic);
    let expiresAt = lic.expires_at;
    if (sub !== null) {
        if (ENDED.has(sub.status)) expiresAt = sub.ended_at ?? sub.updated_at;
        else if (sub.cancel_at !== null) expiresAt = sub.cancel_at;
    }
    const order =
        lic.order_id === null
            ? undefined
            : ctx.db.get<{ source: string; livemode: number }>(
                  "SELECT source, livemode FROM orders WHERE id = $id",
                  { id: lic.order_id },
              );
    const status =
        lic.disabled === 1 || (order !== undefined && testOrderInLiveShop(ctx, order))
            ? "disabled"
            : expiresAt !== null && expiresAt <= ctx.now()
              ? "expired"
              : activations > 0
                ? "active"
                : "inactive";
    return {
        status,
        expiresAt,
        activations,
        subscriptionInactive: sub !== null && !ACTIVE.has(sub.status) && !ENDED.has(sub.status),
    };
}

// --- the Lemon Squeezy compatible endpoints ----------------------------------------------

/** Lemon Squeezy writes times with microseconds: 2021-01-24T14:15:07.000000Z. */
const lsTime = (ms: number | null) =>
    ms === null ? null : new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");

interface LsContext {
    product_name: string | null;
    product_id: number | null;
    ls_product_id: number | null;
    variant_name: string | null;
    variant_id: number | null;
    ls_variant_id: number | null;
    order_id: number | null;
    ls_order_id: number | null;
    ls_order_item_id: number | null;
    customer_id: number | null;
    ls_customer_id: number | null;
    customer_name: string | null;
    customer_email: string | null;
}

function lsMeta(ctx: Ctx, lic: LicenceRow) {
    const m = ctx.db.get<LsContext>(
        `SELECT p.name AS product_name, p.id AS product_id, p.ls_product_id,
                v.name AS variant_name, v.id AS variant_id, v.ls_variant_id,
                o.id AS order_id, o.ls_order_id, o.ls_order_item_id,
                c.id AS customer_id, c.ls_customer_id, c.name AS customer_name, c.email AS customer_email
         FROM licences l
         LEFT JOIN products p ON p.id = l.product_id
         LEFT JOIN variants v ON v.id = l.variant_id
         LEFT JOIN orders o ON o.id = l.order_id
         LEFT JOIN customers c ON c.id = l.customer_id
         WHERE l.id = $id`,
        { id: lic.id },
    ) as LsContext;
    const store = Number(ctx.db.meta("ls_store_id") ?? 1);
    // Imported products keep their Lemon Squeezy IDs, so apps that check product_id still pass.
    return {
        store_id: store,
        order_id: m.ls_order_id ?? m.order_id,
        order_item_id: m.ls_order_item_id ?? m.order_id,
        product_id: m.ls_product_id ?? m.product_id,
        product_name: m.product_name,
        variant_id: m.ls_variant_id ?? m.variant_id,
        variant_name: m.variant_name,
        customer_id: m.ls_customer_id ?? m.customer_id,
        customer_name: m.customer_name,
        customer_email: m.customer_email,
    };
}

function lsKey(ctx: Ctx, lic: LicenceRow) {
    const s = licenceState(ctx, lic);
    return {
        id: lic.ls_key_id ?? lic.id,
        status: s.status,
        key: lic.key,
        activation_limit: lic.activation_limit,
        activation_usage: s.activations,
        created_at: lsTime(lic.created_at),
        expires_at: lsTime(s.expiresAt),
    };
}

interface ActivationRow {
    id: number;
    licence_id: number;
    instance_id: string;
    name: string;
    created_at: number;
}

const lsInstance = (a: ActivationRow) => ({
    id: a.instance_id,
    name: a.name,
    created_at: lsTime(a.created_at),
});

export interface CompatAnswer {
    status: number;
    body: Record<string, unknown>;
}

type LsAction = "activate" | "validate" | "deactivate";
const FLAG = { activate: "activated", validate: "valid", deactivate: "deactivated" } as const;

function lsFail(
    action: LsAction,
    status: number,
    error: string,
    ctx?: Ctx,
    lic?: LicenceRow,
): CompatAnswer {
    return {
        status,
        body: {
            [FLAG[action]]: false,
            error,
            license_key: ctx && lic ? lsKey(ctx, lic) : null,
            ...(action === "deactivate" ? {} : { instance: null }),
            meta: ctx && lic ? lsMeta(ctx, lic) : null,
        },
    };
}

export function licenceByKey(ctx: Ctx, key: string): LicenceRow | null {
    if (key.length === 0 || key.length > 200) return null;
    return ctx.db.get<LicenceRow>("SELECT * FROM licences WHERE key = $k", { k: key }) ?? null;
}

const field = (p: P, name: string) =>
    typeof p[name] === "string" ? (p[name] as string).trim() : "";

/**
 * POST /v1/licenses/{activate,validate,deactivate}: the same form fields, status codes and JSON
 * as Lemon Squeezy, so an app switches by changing its base URL.
 */
export function lsLicence(ctx: Ctx, action: LsAction, ip: string, p: P): CompatAnswer {
    ctx.limiter.take("licenceIp", ipKey(ip));
    const key = field(p, "license_key");
    if (key === "") return lsFail(action, 422, "The license key field is required.");
    ctx.limiter.take("licenceKey", key.toLowerCase());
    const instanceId = field(p, "instance_id");
    if (action === "activate" && field(p, "instance_name") === "")
        return lsFail(action, 422, "The instance name field is required.");
    if (action === "deactivate" && instanceId === "")
        return lsFail(action, 422, "The instance id field is required.");
    const lic = licenceByKey(ctx, key);
    if (lic === null) return lsFail(action, 404, "license_key not found.");
    let instance: ActivationRow | null = null;
    if (instanceId !== "") {
        instance =
            ctx.db.get<ActivationRow>(
                "SELECT * FROM activations WHERE instance_id = $i AND licence_id = $l",
                { i: instanceId, l: lic.id },
            ) ?? null;
        if (instance === null && action !== "activate")
            return lsFail(action, 404, "instance_id not found.", ctx, lic);
    }
    if (action === "deactivate") {
        ctx.db.run("DELETE FROM activations WHERE id = $id", {
            id: (instance as ActivationRow).id,
        });
        audit(ctx, `ip:${ip}`, "licence.deactivate", lic.key.slice(-6), { instance: instanceId });
        return {
            status: 200,
            body: {
                deactivated: true,
                error: null,
                license_key: lsKey(ctx, lic),
                meta: lsMeta(ctx, lic),
            },
        };
    }
    const state = licenceState(ctx, lic);
    if (state.status === "disabled")
        return lsFail(action, 400, "This license key is disabled.", ctx, lic);
    if (state.status === "expired")
        return lsFail(action, 400, "This license key is expired.", ctx, lic);
    if (action === "validate") {
        return {
            status: 200,
            body: {
                valid: true,
                error: null,
                license_key: lsKey(ctx, lic),
                instance: instance ? lsInstance(instance) : null,
                meta: lsMeta(ctx, lic),
            },
        };
    }
    if (state.subscriptionInactive)
        return lsFail(action, 400, "This license key's subscription is not active.", ctx, lic);
    const name = cleanLine(field(p, "instance_name")).slice(0, 255);
    // The count and the insert happen in one write transaction, so concurrent activations
    // (from any number of server processes) can never exceed the limit.
    const created = ctx.db.tx(() => {
        const used =
            ctx.db.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM activations WHERE licence_id = $l",
                {
                    l: lic.id,
                },
            )?.n ?? 0;
        if (lic.activation_limit !== null && used >= lic.activation_limit) return null;
        const { id } = ctx.db.run(
            "INSERT INTO activations (licence_id, instance_id, name, created_at) VALUES ($l, $i, $n, $now)",
            { l: lic.id, i: randomUUID(), n: name, now: ctx.now() },
        );
        return ctx.db.get<ActivationRow>("SELECT * FROM activations WHERE id = $id", {
            id,
        }) as ActivationRow;
    });
    if (created === null)
        return lsFail(action, 400, "This license key has reached the activation limit.", ctx, lic);
    audit(ctx, `ip:${ip}`, "licence.activate", lic.key.slice(-6), {
        instance: created.instance_id,
    });
    return {
        status: 200,
        body: {
            activated: true,
            error: null,
            license_key: lsKey(ctx, lic),
            instance: lsInstance(created),
            meta: lsMeta(ctx, lic),
        },
    };
}

// --- the Gumroad compatible endpoint -----------------------------------------------------

const gumroadTime = (ms: number | null) =>
    ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const GUMROAD_MISSING = "That license does not exist for the provided product.";

const GUMROAD_MISSING_ANSWER = { status: 404, body: { success: false, message: GUMROAD_MISSING } };

interface GumroadProduct {
    id: number;
    slug: string;
    name: string;
    gumroad_id: string | null;
    gumroad_permalink: string | null;
}

/**
 * The key `license_key` names, if it belongs to the product named by product_id (Gumroad's ID,
 * or keystall's) or by the older product_permalink (Gumroad's, or the product's slug).
 */
function gumroadLicence(ctx: Ctx, p: P): { lic: LicenceRow; product: GumroadProduct } | null {
    const key = field(p, "license_key");
    const productId = field(p, "product_id");
    const permalink = field(p, "product_permalink");
    if (key === "" || (productId === "" && permalink === "")) return null;
    const lic = licenceByKey(ctx, key);
    if (lic === null || lic.product_id === null) return null;
    const product = ctx.db.get<GumroadProduct>(
        "SELECT id, slug, name, gumroad_id, gumroad_permalink FROM products WHERE id = $id",
        { id: lic.product_id },
    );
    if (product === undefined) return null;
    const matches =
        (productId !== "" &&
            (productId === product.gumroad_id || productId === String(product.id))) ||
        (permalink !== "" &&
            (permalink === product.gumroad_permalink || permalink === product.slug));
    return matches ? { lic, product } : null;
}

/**
 * POST /v2/licenses/verify, as Gumroad documents it: product_id (or the older
 * product_permalink), license_key and increment_uses_count. Gumroad has no activation limit; it
 * counts verifications in `uses`.
 */
export function gumroadVerify(ctx: Ctx, ip: string, p: P): CompatAnswer {
    ctx.limiter.take("licenceIp", ipKey(ip));
    const key = field(p, "license_key");
    if (key === "" || (field(p, "product_id") === "" && field(p, "product_permalink") === ""))
        return GUMROAD_MISSING_ANSWER;
    ctx.limiter.take("licenceKey", key.toLowerCase());
    const found = gumroadLicence(ctx, p);
    if (found === null) return GUMROAD_MISSING_ANSWER;
    const { lic, product } = found;
    if (licenceState(ctx, lic).status === "disabled")
        return {
            status: 404,
            body: { success: false, message: "This license key has been disabled." },
        };
    const increment = field(p, "increment_uses_count").toLowerCase() !== "false";
    if (increment) ctx.db.run("UPDATE licences SET uses = uses + 1 WHERE id = $id", { id: lic.id });
    return gumroadAnswer(ctx, { ...lic, uses: increment ? lic.uses + 1 : lic.uses }, product);
}

export type GumroadAction = "enable" | "disable" | "decrement_uses_count";

/**
 * PUT /v2/licenses/enable, disable and decrement_uses_count, as Gumroad documents them, for the
 * seller's own servers: the access token is one of the seller's API tokens. Enabling a key leaves
 * a refund or chargeback in force, as on the seller pages.
 */
export function gumroadManage(
    ctx: Ctx,
    sellerId: number,
    action: GumroadAction,
    p: P,
): CompatAnswer {
    return ctx.db.tx(() => {
        const found = gumroadLicence(ctx, p);
        if (found === null) return GUMROAD_MISSING_ANSWER;
        const { lic, product } = found;
        if (action === "decrement_uses_count")
            ctx.db.run("UPDATE licences SET uses = MAX(uses - 1, 0) WHERE id = $id", {
                id: lic.id,
            });
        else setDisabled(ctx, lic, action === "disable");
        const seller = ctx.db.get<{ email: string }>("SELECT email FROM sellers WHERE id = $id", {
            id: sellerId,
        });
        audit(
            ctx,
            `seller:${seller?.email ?? sellerId}`,
            `licence.gumroad.${action}`,
            lic.key.slice(-6),
        );
        return gumroadAnswer(ctx, licenceById(ctx, lic.id), product);
    });
}

function gumroadAnswer(ctx: Ctx, lic: LicenceRow, product: GumroadProduct): CompatAnswer {
    const o = ctx.db.get<{
        ref: string;
        id: number;
        external_id: string | null;
        source: string;
        amount_total: number;
        currency: string;
        created_at: number;
        fully_refunded: number;
        dispute_status: string | null;
        stripe_subscription: string | null;
        email: string | null;
        variant: string | null;
    }>(
        `SELECT o.ref, o.id, o.external_id, o.source, o.amount_total, o.currency, o.created_at,
                o.fully_refunded, o.dispute_status, o.stripe_subscription, c.email, v.name AS variant
         FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
         LEFT JOIN variants v ON v.id = o.variant_id WHERE o.id = $id`,
        { id: lic.order_id ?? -1 },
    );
    const sub = subscriptionOf(ctx, lic);
    const ended = sub !== null && ENDED.has(sub.status) ? (sub.ended_at ?? sub.updated_at) : null;
    const saleId = o ? (o.source === "gumroad" && o.external_id ? o.external_id : o.ref) : null;
    return {
        status: 200,
        body: {
            success: true,
            uses: lic.uses,
            purchase: {
                product_id: product.gumroad_id ?? String(product.id),
                product_name: product.name,
                permalink: product.gumroad_permalink ?? product.slug,
                product_permalink: `${ctx.baseUrl}/p/${product.slug}`,
                email: o?.email ?? null,
                price: o?.amount_total ?? 0,
                currency: o?.currency ?? "usd",
                quantity: 1,
                order_number: o?.id ?? null,
                sale_id: saleId,
                id: saleId,
                sale_timestamp: gumroadTime(o?.created_at ?? lic.created_at),
                created_at: gumroadTime(o?.created_at ?? lic.created_at),
                subscription_id: o?.stripe_subscription ?? null,
                variants: o?.variant ? `(${o.variant})` : "",
                license_key: lic.key,
                is_multiseat_license: false,
                refunded: o?.fully_refunded === 1,
                disputed: o?.dispute_status != null,
                dispute_won: o?.dispute_status === "won",
                chargebacked: o?.dispute_status === "lost",
                subscription_ended_at: sub && sub.status !== "canceled" ? gumroadTime(ended) : null,
                subscription_cancelled_at: sub?.status === "canceled" ? gumroadTime(ended) : null,
                subscription_failed_at: null,
                custom_fields: [],
            },
        },
    };
}

// --- seller and customer operations ------------------------------------------------------

export function licenceJson(ctx: Ctx, lic: LicenceRow) {
    const s = licenceState(ctx, lic);
    const info = ctx.db.get<{
        product: string | null;
        variant: string | null;
        order: string | null;
        email: string | null;
    }>(
        `SELECT p.slug AS product, v.slug AS variant, o.ref AS "order", c.email
         FROM licences l LEFT JOIN products p ON p.id = l.product_id
         LEFT JOIN variants v ON v.id = l.variant_id LEFT JOIN orders o ON o.id = l.order_id
         LEFT JOIN customers c ON c.id = l.customer_id WHERE l.id = $id`,
        { id: lic.id },
    );
    const activations = ctx.db.all<ActivationRow>(
        "SELECT * FROM activations WHERE licence_id = $l ORDER BY id",
        { l: lic.id },
    );
    return {
        id: lic.id,
        key: lic.key,
        status: s.status,
        disabledReason: lic.disabled_reason,
        product: info?.product ?? null,
        variant: info?.variant ?? null,
        order: info?.order ?? null,
        email: info?.email ?? null,
        activationLimit: lic.activation_limit,
        activations: activations.map((a) => ({
            instanceId: a.instance_id,
            name: a.name,
            createdAt: iso(a.created_at),
        })),
        uses: lic.uses,
        expiresAt: iso(s.expiresAt),
        source: lic.source,
        createdAt: iso(lic.created_at),
    };
}

export function listLicences(ctx: Ctx, _v: Viewer, p: P) {
    const q = typeof p.q === "string" ? p.q.trim() : "";
    const rows = ctx.db.all<LicenceRow>(
        `SELECT l.* FROM licences l LEFT JOIN customers c ON c.id = l.customer_id
         LEFT JOIN orders o ON o.id = l.order_id
         WHERE $q = '' OR l.key = $q OR c.email = $q OR o.ref = $q
         ORDER BY l.id DESC LIMIT $limit OFFSET $offset`,
        {
            q,
            limit: (p.limit as number | undefined) ?? 50,
            offset: (p.offset as number | undefined) ?? 0,
        },
    );
    return { licences: rows.map((l) => licenceJson(ctx, l)) };
}

function licenceById(ctx: Ctx, id: unknown): LicenceRow {
    const lic = ctx.db.get<LicenceRow>("SELECT * FROM licences WHERE id = $id", { id: Number(id) });
    if (lic === undefined) throw notFound("no such licence");
    return lic;
}

export function getLicence(ctx: Ctx, _v: Viewer, p: P) {
    return { licence: licenceJson(ctx, licenceById(ctx, p.licence)) };
}

/** A seller disables a key, or enables it again; a refund or chargeback still applies. */
function setDisabled(ctx: Ctx, lic: LicenceRow, disabled: boolean) {
    if (disabled) {
        ctx.db.run("UPDATE licences SET disabled = 1, disabled_reason = 'seller' WHERE id = $id", {
            id: lic.id,
        });
        return;
    }
    ctx.db.run("UPDATE licences SET disabled = 0, disabled_reason = NULL WHERE id = $id", {
        id: lic.id,
    });
    if (lic.order_id !== null) reconcileLicences(ctx, lic.order_id, "system");
}

export function updateLicence(ctx: Ctx, v: Viewer, p: P) {
    const lic = licenceById(ctx, p.licence);
    if (p.disabled === true || p.disabled === false) setDisabled(ctx, lic, p.disabled);
    if (p.activationLimit !== undefined) {
        const n = p.activationLimit as number;
        ctx.db.run("UPDATE licences SET activation_limit = $n WHERE id = $id", {
            n: n === 0 ? null : n,
            id: lic.id,
        });
    }
    if (p.expiresAt !== undefined) {
        const raw = String(p.expiresAt);
        const at = raw === "" || raw === "never" ? null : Date.parse(raw);
        if (at !== null && Number.isNaN(at)) throw badRequest("expiresAt must be a date or never");
        ctx.db.run("UPDATE licences SET expires_at = $at WHERE id = $id", { at, id: lic.id });
    }
    audit(ctx, actor(v), "licence.update", lic.key.slice(-6), p);
    return getLicence(ctx, v, p);
}

export function removeActivation(ctx: Ctx, v: Viewer, p: P) {
    const lic = licenceById(ctx, p.licence);
    const r = ctx.db.run("DELETE FROM activations WHERE licence_id = $l AND instance_id = $i", {
        l: lic.id,
        i: String(p.instance),
    });
    if (r.changes === 0) throw notFound("no such activation");
    audit(ctx, actor(v), "licence.deactivate", lic.key.slice(-6), { instance: p.instance });
    return { removed: 1 };
}

/** A customer frees a seat on one of their own keys, from the account page. */
export function deactivateMyInstance(ctx: Ctx, v: Viewer, p: P) {
    const address = customerEmail(v);
    const lic = licenceByKey(ctx, String(p.key ?? ""));
    const owner =
        lic === null
            ? null
            : ctx.db.get<{ email: string }>("SELECT email FROM customers WHERE id = $id", {
                  id: lic.customer_id ?? -1,
              });
    if (lic === null || owner?.email.toLowerCase() !== address.toLowerCase())
        throw notFound("no such licence");
    const r = ctx.db.run("DELETE FROM activations WHERE licence_id = $l AND instance_id = $i", {
        l: lic.id,
        i: String(p.instance),
    });
    if (r.changes === 0) throw notFound("no such activation");
    audit(ctx, `customer:${address}`, "licence.deactivate", lic.key.slice(-6), {
        instance: p.instance,
    });
    return { removed: 1 };
}
