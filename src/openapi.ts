import { isChange, OPERATIONS, ORDER_STATUS, type Param, PRODUCT_STATUS } from "./operations.ts";

// openapi.json is generated from the operations table (`keystall openapi`), and a test checks
// that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const time = { type: "string", format: "date-time" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const list = (key: string, item: Schema) => obj({ [key]: { type: "array", items: item } });
const arr = (item: Schema) => ({ type: "array", items: item });

const ACTIVATION = obj({ instanceId: str, name: str, createdAt: nullable(time) });
const LICENCE = obj({
    id: int,
    key: str,
    status: { type: "string", enum: ["inactive", "active", "expired", "disabled"] },
    disabledReason: nullable({ type: "string", enum: ["refunded", "disputed", "seller"] }),
    product: nullable(str),
    variant: nullable(str),
    order: nullable(str),
    email: nullable(str),
    activationLimit: { ...nullable(int), description: "null means unlimited" },
    activations: arr(ACTIVATION),
    uses: { type: "integer", description: "Gumroad-style verification count" },
    expiresAt: nullable(time),
    source: str,
    createdAt: time,
});
const QUOTE = {
    product: str,
    variant: str,
    currency: str,
    listAmount: int,
    discountCode: nullable(str),
    discountAmount: int,
    amount: { type: "integer", description: "What Stripe is asked to charge, before any tax" },
    interval: nullable(str),
    intervalCount: int,
    taxAddedAtCheckout: bool,
};

// The Lemon Squeezy licence API's shapes (docs.lemonsqueezy.com/api/license-api).
const LS_KEY = obj({
    id: int,
    status: { type: "string", enum: ["inactive", "active", "expired", "disabled"] },
    key: str,
    activation_limit: nullable(int),
    activation_usage: int,
    created_at: str,
    expires_at: nullable(str),
});
const LS_META = obj({
    store_id: int,
    order_id: nullable(int),
    order_item_id: nullable(int),
    product_id: nullable(int),
    product_name: nullable(str),
    variant_id: nullable(int),
    variant_name: nullable(str),
    customer_id: nullable(int),
    customer_name: nullable(str),
    customer_email: nullable(str),
});
const LS_INSTANCE = obj({ id: str, name: str, created_at: str });

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str }),
    Health: obj({ status: str, name: str, version: str, live: bool }),
    Variant: obj({
        slug: str,
        name: str,
        priceType: { type: "string", enum: ["fixed", "pwyw"] },
        amount: int,
        minAmount: int,
        currency: str,
        interval: nullable(str),
        intervalCount: int,
        priceLabel: str,
        activationLimit: nullable(int),
        licenceDays: nullable(int),
        downloadLimit: nullable(int),
        archived: bool,
    }),
    Product: obj(
        {
            slug: str,
            name: str,
            description: str,
            status: { type: "string", enum: [...PRODUCT_STATUS] },
            url: str,
            licenceKeys: bool,
            files: arr(str),
            variants: arr(ref("Variant")),
            keyFormat: { ...str, description: "Sellers only" },
            source: { ...str, description: "Sellers only" },
            importedIds: {
                type: "object",
                description: "Sellers only: IDs the product had elsewhere",
            },
            createdAt: { ...time, description: "Sellers only" },
        },
        ["slug", "name", "description", "status", "url", "licenceKeys", "files", "variants"],
    ),
    ProductList: list("products", ref("Product")),
    ProductResult: obj({ product: ref("Product") }),
    VariantResult: obj({ variant: ref("Variant") }),
    File: obj({
        id: int,
        name: str,
        storage: str,
        location: str,
        size: nullable(int),
        createdAt: time,
    }),
    FileList: list("files", ref("File")),
    FileResult: obj({ file: ref("File") }),
    Discount: obj({
        code: str,
        kind: { type: "string", enum: ["percent", "amount"] },
        value: int,
        currency: nullable(str),
        product: nullable(str),
        maxRedemptions: nullable(int),
        redemptions: int,
        expiresAt: nullable(time),
        active: bool,
    }),
    DiscountList: list("discounts", ref("Discount")),
    DiscountResult: obj({ discount: ref("Discount") }),
    CheckoutResult: obj({
        url: {
            type: "string",
            description: "Stripe Checkout, or this shop's thank-you page for a free order",
        },
        order: obj({ ref: str, ...QUOTE }),
    }),
    Licence: LICENCE,
    LicenceList: list("licences", ref("Licence")),
    LicenceResult: obj({ licence: ref("Licence") }),
    Order: obj({
        ref: str,
        status: {
            type: "string",
            enum: [...ORDER_STATUS, "refunded", "partially_refunded", "disputed", "test"],
            description: "test: a Stripe test-mode sale in a shop that now takes real payments",
        },
        product: nullable(str),
        variant: nullable(str),
        email: nullable(str),
        currency: str,
        amountSubtotal: int,
        amountDiscount: int,
        amountTax: int,
        amountTotal: int,
        amountRefunded: int,
        discountCode: nullable(str),
        disputeStatus: nullable(str),
        licences: arr(ref("Licence")),
        downloads: int,
        downloadLimit: nullable(int),
        subscription: nullable(
            obj({
                status: str,
                cancelAt: nullable(time),
                endedAt: nullable(time),
                currentPeriodEnd: nullable(time),
            }),
        ),
        source: str,
        livemode: bool,
        testMode: { type: "boolean", description: "Paid with Stripe test cards" },
        stripeSession: nullable(str),
        createdAt: time,
        paidAt: nullable(time),
    }),
    OrderList: list("orders", ref("Order")),
    OrderResult: obj({ order: ref("Order") }),
    Purchases: obj({
        email: str,
        purchases: arr(
            obj({
                ref: str,
                status: str,
                product: str,
                productSlug: nullable(str),
                variant: nullable(str),
                amountTotal: int,
                currency: str,
                paidAt: nullable(time),
                licences: arr(
                    obj({
                        key: str,
                        status: str,
                        activationLimit: nullable(int),
                        activations: arr(ACTIVATION),
                        expiresAt: nullable(time),
                    }),
                ),
                downloads: arr(obj({ name: str, size: nullable(int), url: str })),
            }),
        ),
    }),
    AuditList: list(
        "entries",
        obj({ id: int, at: time, actor: str, action: str, subject: str, detail: str }),
    ),
    Sent: obj({ sent: bool }),
    TokenList: list(
        "tokens",
        obj({
            id: int,
            label: str,
            owner: nullable(str),
            createdAt: time,
            lastUsedAt: nullable(time),
        }),
    ),
    TokenResult: obj({ id: int, label: str, token: str }),
    Credentials: obj({ email: str, password: str, totpSecret: str, otpauth: str }),
    Removed: obj({ removed: int }),
    LsLicenseKey: LS_KEY,
    LsMeta: LS_META,
    LsInstance: LS_INSTANCE,
};

const ERRORS: Record<string, string> = {
    "400": "Invalid parameters",
    "401": "Sign in or send an API token",
    "403": "Not allowed",
    "404": "Not found",
    "429": "Too many requests; see Retry-After",
};

function schemaOf(p: Param): Schema {
    const base: Schema = { type: p.type };
    if (p.enum) base.enum = [...p.enum];
    if (p.type === "string" && p.max !== undefined) base.maxLength = p.max;
    if (p.type === "integer" && p.max !== undefined) base.maximum = p.max;
    if (p.min !== undefined) base.minimum = p.min;
    return base;
}

const form = (fields: Record<string, { description: string; required: boolean }>) => {
    const schema = {
        type: "object",
        properties: Object.fromEntries(
            Object.entries(fields).map(([k, f]) => [
                k,
                { type: "string", description: f.description },
            ]),
        ),
        required: Object.entries(fields)
            .filter(([, f]) => f.required)
            .map(([k]) => k),
    };
    return {
        required: true,
        content: {
            "application/x-www-form-urlencoded": { schema },
            "application/json": { schema },
        },
    };
};

function lsEndpoint(
    action: "activate" | "validate" | "deactivate",
    fields: Parameters<typeof form>[0],
) {
    const flag = { activate: "activated", validate: "valid", deactivate: "deactivated" }[action];
    const body = obj({
        [flag]: bool,
        error: nullable(str),
        license_key: nullable(ref("LsLicenseKey")),
        ...(action === "deactivate" ? {} : { instance: nullable(ref("LsInstance")) }),
        meta: nullable(ref("LsMeta")),
    });
    const answer = (description: string) => ({
        description,
        content: { "application/json": { schema: body } },
    });
    return {
        post: {
            operationId: `lemonSqueezy${action[0]?.toUpperCase()}${action.slice(1)}`,
            summary: `${action[0]?.toUpperCase()}${action.slice(1)} a licence key (Lemon Squeezy compatible)`,
            description:
                "Same form fields, status codes and JSON as Lemon Squeezy's licence API, so an app switches by changing its base URL. No authentication; limited per IP and per key.",
            tags: ["licences"],
            requestBody: form(fields),
            responses: {
                "200": answer("Done"),
                "400": answer(
                    "The key is disabled or expired, its subscription isn't active, or it is at its activation limit",
                ),
                "404": answer("license_key not found, or instance_id not found"),
                "422": answer("A required field is missing"),
                "429": { description: "Too many requests; see Retry-After" },
            },
        },
    };
}

export function buildOpenApi(serverUrl = "http://localhost:8080"): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of OPERATIONS) {
        const body = op.params.filter((p) => p.in === "body");
        const change = isChange(op);
        const parameters: Schema[] = op.params
            .filter((p) => p.in !== "body")
            .map((p) => ({
                name: p.name,
                in: p.in,
                required: p.required,
                description: p.description,
                schema: schemaOf(p),
            }));
        if (change) {
            parameters.push({
                name: "dryRun",
                in: "query",
                required: false,
                description:
                    "Validate and run the change, then undo it; the answer is { dryRun: true, result }",
                schema: bool,
            });
        }
        const responses: Record<string, unknown> = {
            [change && /^(create|add)/.test(op.name) ? "201" : "200"]: {
                description: "OK",
                content: { "application/json": { schema: ref(op.result) } },
            },
        };
        for (const [code, description] of Object.entries(ERRORS)) {
            responses[code] = {
                description,
                content: { "application/json": { schema: ref("Error") } },
            };
        }
        const entry: Record<string, unknown> = {
            operationId: op.name,
            summary: op.summary,
            description: `Access: ${op.access}.`,
            parameters,
            responses,
        };
        if (body.length > 0) {
            entry.requestBody = {
                required: body.some((p) => p.required),
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            additionalProperties: false,
                            properties: Object.fromEntries(
                                [
                                    ...body,
                                    ...(change
                                        ? [
                                              {
                                                  name: "dryRun",
                                                  type: "boolean",
                                                  description: "",
                                              } as Param,
                                          ]
                                        : []),
                                ].map((p) => [
                                    p.name,
                                    {
                                        ...schemaOf(p),
                                        ...(p.description ? { description: p.description } : {}),
                                    },
                                ]),
                            ),
                            required: body.filter((p) => p.required).map((p) => p.name),
                        },
                    },
                },
            };
        }
        if (op.access !== "public") entry.security = [{ bearer: [] }, { session: [] }];
        paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: entry };
    }
    paths["/v1/licenses/activate"] = lsEndpoint("activate", {
        license_key: { description: "The licence key", required: true },
        instance_name: { description: "A label for the new instance", required: true },
    });
    paths["/v1/licenses/validate"] = lsEndpoint("validate", {
        license_key: { description: "The licence key", required: true },
        instance_id: {
            description: "Also check this instance belongs to the key",
            required: false,
        },
    });
    paths["/v1/licenses/deactivate"] = lsEndpoint("deactivate", {
        license_key: { description: "The licence key", required: true },
        instance_id: { description: "The instance ID returned by activate", required: true },
    });
    paths["/v2/licenses/verify"] = {
        post: {
            operationId: "gumroadVerify",
            summary: "Verify a licence key (Gumroad compatible)",
            description:
                "Gumroad's verify call: the key must belong to the product. Each call adds one to uses unless increment_uses_count is false.",
            tags: ["licences"],
            requestBody: form({
                product_id: {
                    description: "The product's Gumroad ID (or this shop's product ID)",
                    required: false,
                },
                product_permalink: {
                    description: "Older alternative to product_id",
                    required: false,
                },
                license_key: { description: "The licence key", required: true },
                increment_uses_count: { description: "true (default) or false", required: false },
            }),
            responses: {
                "200": {
                    description: "The key is valid",
                    content: {
                        "application/json": {
                            schema: obj({ success: bool, uses: int, purchase: { type: "object" } }),
                        },
                    },
                },
                "404": {
                    description: "No such key for this product, or the key is disabled",
                    content: {
                        "application/json": { schema: obj({ success: bool, message: str }) },
                    },
                },
            },
        },
    };
    const manage = (operationId: string, summary: string, description: string) => ({
        put: {
            operationId,
            summary,
            description: `${description} For the seller's own servers: access_token is one of the seller's API tokens, in the body or as a bearer token.`,
            tags: ["licences"],
            security: [{ bearer: [] }],
            requestBody: form({
                access_token: { description: "An API token (ks_…)", required: false },
                product_id: {
                    description: "The product's Gumroad ID (or this shop's product ID)",
                    required: false,
                },
                product_permalink: {
                    description: "Older alternative to product_id",
                    required: false,
                },
                license_key: { description: "The licence key", required: true },
            }),
            responses: {
                "200": {
                    description: "Done",
                    content: {
                        "application/json": {
                            schema: obj({ success: bool, uses: int, purchase: { type: "object" } }),
                        },
                    },
                },
                "401": {
                    description: "No valid access token",
                    content: {
                        "application/json": { schema: obj({ success: bool, message: str }) },
                    },
                },
                "404": {
                    description: "No such key for this product",
                    content: {
                        "application/json": { schema: obj({ success: bool, message: str }) },
                    },
                },
            },
        },
    });
    paths["/v2/licenses/enable"] = manage(
        "gumroadEnable",
        "Enable a licence key (Gumroad compatible)",
        "Gumroad's enable call. A refund or chargeback still keeps the key disabled.",
    );
    paths["/v2/licenses/disable"] = manage(
        "gumroadDisable",
        "Disable a licence key (Gumroad compatible)",
        "Gumroad's disable call: verify then answers 404 for the key.",
    );
    paths["/v2/licenses/decrement_uses_count"] = manage(
        "gumroadDecrementUsesCount",
        "Take one off a licence key's uses (Gumroad compatible)",
        "Gumroad's decrement_uses_count call. Uses never go below 0.",
    );
    paths["/api/orders.csv"] = {
        get: {
            operationId: "exportOrders",
            summary: "Every order as CSV, oldest first, for bookkeeping",
            description:
                "Access: seller. Amounts are in the currency's main unit (12.50 USD, 500 JPY): subtotal, discount, tax and total of the first payment, and every refund of the order. Text cells that start like a formula get a leading quote.",
            parameters: [
                {
                    name: "status",
                    in: "query",
                    required: false,
                    description: "Only orders with this payment status",
                    schema: { type: "string", enum: [...ORDER_STATUS] },
                },
            ],
            security: [{ bearer: [] }, { session: [] }],
            responses: {
                "200": { description: "The orders", content: { "text/csv": { schema: str } } },
                "400": { description: "Unknown status" },
                "401": { description: "Not a seller" },
            },
        },
    };
    paths["/stripe/webhook"] = {
        post: {
            operationId: "stripeWebhook",
            summary: "Stripe events (signed with the endpoint's secret)",
            description:
                "Refuses events whose Stripe-Signature does not verify or is older than five minutes. Each event is applied once.",
            tags: ["stripe"],
            parameters: [{ name: "Stripe-Signature", in: "header", required: true, schema: str }],
            responses: {
                "200": { description: "Received" },
                "400": { description: "Bad signature or payload" },
                "503": { description: "Stripe could not be read; Stripe retries" },
            },
        },
    };
    return {
        openapi: "3.0.3",
        info: {
            title: "keystall API",
            // The API contract's own version, separate from the package's.
            version: "1",
            description:
                "The API behind every keystall page, the CLI and the MCP server, plus the licence endpoints apps call. Send an API token as `Authorization: Bearer ks_…`. Every change accepts `dryRun`.",
            license: { name: "AGPL-3.0-only" },
        },
        servers: [{ url: serverUrl }],
        paths,
        components: {
            schemas: SCHEMAS,
            securitySchemes: {
                bearer: { type: "http", scheme: "bearer", description: "An API token (ks_…)" },
                session: {
                    type: "apiKey",
                    in: "header",
                    name: "x-csrf-token",
                    description: "A browser session cookie plus the page's CSRF token",
                },
            },
        },
    };
}
