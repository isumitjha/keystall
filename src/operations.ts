// Every API operation, in one table. The HTTP router, openapi.json, the CLI's commands and the
// MCP server's tools are all built from it, so none of them can drift from the others.

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    description: string;
    enum?: readonly string[];
    /** Longest string, or largest integer. */
    max?: number;
    min?: number;
}

/** Who may call it: everyone, a buyer signed in from their email, sellers, or only the local CLI. */
export type Access = "public" | "customer" | "seller" | "operator";

export interface Operation<N extends string = string> {
    name: N;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    /** Left out of the MCP server: it returns secrets or manages accounts. */
    secret?: true;
    /** Talks to Stripe, so it runs its own transactions and handles dry runs itself. */
    async?: true;
}

const param =
    (where: Param["in"], required: boolean) =>
    (name: string, type: ParamType, description: string, extra: Partial<Param> = {}): Param => ({
        name,
        in: where,
        type,
        required,
        description,
        ...extra,
    });
const p = param("path", true);
const q = param("query", false);
const b = param("body", false);
const req = { required: true };

function op<const N extends string>(
    name: N,
    method: Method,
    path: string,
    summary: string,
    access: Access,
    params: Param[],
    result: string,
    extra: { secret?: true; async?: true } = {},
): Operation<N> {
    return { name, method, path, summary, access, params, result, ...extra };
}

export const PRODUCT_STATUS = ["draft", "published", "archived"] as const;
export const ORDER_STATUS = ["pending", "paid", "failed", "expired"] as const;
const INTERVALS = ["day", "week", "month", "year"] as const;

const PRODUCT = p("product", "string", "Product slug", { max: 40 });
const VARIANT_FIELDS = [
    b("priceType", "string", "fixed, or pwyw (pay what you want)", { enum: ["fixed", "pwyw"] }),
    b(
        "amount",
        "integer",
        "Price in the currency's smallest unit (cents); the suggested price for pwyw",
        {
            min: 0,
            max: 99_999_999,
        },
    ),
    b("minAmount", "integer", "Lowest price a buyer may choose (pwyw)", {
        min: 0,
        max: 99_999_999,
    }),
    b("currency", "string", "Three-letter currency code, such as usd", { max: 3 }),
    b("interval", "string", "Bill every interval: a subscription. Leave out for a one-time price", {
        enum: INTERVALS,
    }),
    b("intervalCount", "integer", "Number of intervals between bills", { min: 1, max: 1095 }),
    b("activationLimit", "integer", "Activations per licence key; 0 means unlimited", {
        min: 0,
        max: 100_000,
    }),
    b("licenceDays", "integer", "Days a key lasts (one-time prices); 0 means forever", {
        min: 0,
        max: 36_500,
    }),
    b("downloadLimit", "integer", "Downloads per order; 0 means unlimited", {
        min: 0,
        max: 100_000,
    }),
];
const PAGE = [
    q("limit", "integer", "At most this many", { min: 1, max: 200 }),
    q("offset", "integer", "Skip this many", { min: 0, max: 1_000_000 }),
];

export const OPERATIONS = [
    op("health", "GET", "/api/health", "Server health and version", "public", [], "Health"),
    op(
        "listProducts",
        "GET",
        "/api/products",
        "Products: the published ones, or all of them for sellers",
        "public",
        [
            q("status", "string", "Sellers only: only products with this status", {
                enum: PRODUCT_STATUS,
            }),
        ],
        "ProductList",
    ),
    op(
        "getProduct",
        "GET",
        "/api/products/{product}",
        "A product and its variants",
        "public",
        [PRODUCT],
        "ProductResult",
    ),
    op(
        "createProduct",
        "POST",
        "/api/products",
        "Create a product",
        "seller",
        [
            b("name", "string", "Name", { ...req, max: 120 }),
            b(
                "slug",
                "string",
                "Address on the storefront: lower-case letters, digits and hyphens",
                { max: 40 },
            ),
            b("description", "string", "Description, plain text", { max: 10_000 }),
            b("status", "string", "draft (default), published or archived", {
                enum: PRODUCT_STATUS,
            }),
            b("licenceKeys", "boolean", "Issue a licence key with every order"),
            b("keyFormat", "string", "uuid, or a pattern such as XXXXX-XXXXX-XXXXX-XXXXX-XXXXX", {
                max: 64,
            }),
        ],
        "ProductResult",
    ),
    op(
        "updateProduct",
        "PATCH",
        "/api/products/{product}",
        "Change a product",
        "seller",
        [
            PRODUCT,
            b("name", "string", "Name", { max: 120 }),
            b("description", "string", "Description, plain text", { max: 10_000 }),
            b("status", "string", "draft, published or archived", { enum: PRODUCT_STATUS }),
            b("licenceKeys", "boolean", "Issue a licence key with every order"),
            b("keyFormat", "string", "uuid, or a pattern with at least 20 X", { max: 64 }),
        ],
        "ProductResult",
    ),
    op(
        "createVariant",
        "POST",
        "/api/products/{product}/variants",
        "Add a variant (a price) to a product",
        "seller",
        [
            PRODUCT,
            b("name", "string", "Name, such as Personal or Team", { ...req, max: 80 }),
            b("slug", "string", "Lower-case letters, digits and hyphens", { max: 40 }),
            ...VARIANT_FIELDS,
        ],
        "VariantResult",
    ),
    op(
        "updateVariant",
        "PATCH",
        "/api/products/{product}/variants/{variant}",
        "Change a variant; new prices apply to new checkouts only",
        "seller",
        [
            PRODUCT,
            p("variant", "string", "Variant slug", { max: 40 }),
            b("name", "string", "Name", { max: 80 }),
            ...VARIANT_FIELDS,
            b("archived", "boolean", "Hide it from the storefront"),
        ],
        "VariantResult",
    ),
    op(
        "listFiles",
        "GET",
        "/api/products/{product}/files",
        "A product's files",
        "seller",
        [PRODUCT],
        "FileList",
    ),
    op(
        "addFile",
        "POST",
        "/api/products/{product}/files",
        "Attach a file every buyer of the product can download",
        "seller",
        [
            PRODUCT,
            b(
                "location",
                "string",
                "A path inside the files directory, or an object key in the bucket",
                {
                    ...req,
                    max: 1024,
                },
            ),
            b("storage", "string", "disk (default) or s3", { enum: ["disk", "s3"] }),
            b("name", "string", "File name buyers see", { max: 200 }),
        ],
        "FileResult",
    ),
    op(
        "removeFile",
        "DELETE",
        "/api/products/{product}/files/{file}",
        "Detach a file (the file itself is left alone)",
        "seller",
        [PRODUCT, p("file", "integer", "File ID", { min: 1 })],
        "Removed",
    ),
    op("listDiscounts", "GET", "/api/discounts", "Discount codes", "seller", [], "DiscountList"),
    op(
        "createDiscount",
        "POST",
        "/api/discounts",
        "Create a discount code",
        "seller",
        [
            b("code", "string", "The code buyers type", { ...req, max: 40 }),
            b("kind", "string", "percent (default) or amount", { enum: ["percent", "amount"] }),
            b("value", "integer", "Percent off, or an amount off in the smallest unit", {
                ...req,
                min: 1,
            }),
            b("currency", "string", "Currency of an amount off", { max: 3 }),
            b("product", "string", "Only for this product", { max: 40 }),
            b("maxRedemptions", "integer", "Use at most this many times", { min: 1 }),
            b("expiresAt", "string", "Stops working at this date and time", { max: 40 }),
        ],
        "DiscountResult",
    ),
    op(
        "updateDiscount",
        "PATCH",
        "/api/discounts/{code}",
        "Turn a discount code on or off",
        "seller",
        [
            p("code", "string", "The code", { max: 40 }),
            b("active", "boolean", "Whether it can be used"),
        ],
        "DiscountResult",
    ),
    op(
        "createCheckout",
        "POST",
        "/api/checkout",
        "Start a purchase: a Stripe Checkout URL to send the buyer to. The price is worked out here, never taken from the caller",
        "public",
        [
            b("product", "string", "Product slug", { ...req, max: 40 }),
            b("variant", "string", "Variant slug; optional when there is only one", { max: 40 }),
            b("amount", "integer", "Pay what you want: the buyer's price in the smallest unit", {
                min: 0,
                max: 99_999_999,
            }),
            b("code", "string", "A discount code", { max: 40 }),
            b(
                "email",
                "string",
                "The buyer's email, prefilled in Checkout; required for free orders",
                { max: 254 },
            ),
        ],
        "CheckoutResult",
        { async: true },
    ),
    op(
        "listOrders",
        "GET",
        "/api/orders",
        "Orders, newest first",
        "seller",
        [
            q("status", "string", "Only orders with this payment status", { enum: ORDER_STATUS }),
            q("email", "string", "Only this buyer's orders", { max: 254 }),
            ...PAGE,
        ],
        "OrderList",
    ),
    op(
        "getOrder",
        "GET",
        "/api/orders/{order}",
        "An order",
        "seller",
        [p("order", "string", "Order reference", { max: 100 })],
        "OrderResult",
    ),
    op(
        "syncOrder",
        "POST",
        "/api/orders/{order}/sync",
        "Read an order's payment, subscription and refunds back from Stripe (after a missed webhook)",
        "seller",
        [p("order", "string", "Order reference", { max: 100 })],
        "OrderResult",
        { async: true },
    ),
    op(
        "createManualOrder",
        "POST",
        "/api/orders",
        "Give a product to someone without a payment; they get the key and downloads by email",
        "seller",
        [
            b("product", "string", "Product slug", { ...req, max: 40 }),
            b("variant", "string", "Variant slug", { max: 40 }),
            b("email", "string", "Their email address", { ...req, max: 254 }),
            b("name", "string", "Their name", { max: 120 }),
        ],
        "OrderResult",
    ),
    op(
        "listLicences",
        "GET",
        "/api/licences",
        "Licence keys, newest first; find one by key, email or order",
        "seller",
        [q("q", "string", "A key, an email address or an order reference", { max: 254 }), ...PAGE],
        "LicenceList",
    ),
    op(
        "getLicence",
        "GET",
        "/api/licences/{licence}",
        "A licence key and its activations",
        "seller",
        [p("licence", "integer", "Licence ID", { min: 1 })],
        "LicenceResult",
    ),
    op(
        "updateLicence",
        "PATCH",
        "/api/licences/{licence}",
        "Disable or enable a key, or change its limit or expiry",
        "seller",
        [
            p("licence", "integer", "Licence ID", { min: 1 }),
            b("disabled", "boolean", "Disable the key (validation fails) or enable it again"),
            b("activationLimit", "integer", "Activations allowed; 0 means unlimited", {
                min: 0,
                max: 100_000,
            }),
            b("expiresAt", "string", "Expiry date and time, or never", { max: 40 }),
        ],
        "LicenceResult",
    ),
    op(
        "removeActivation",
        "DELETE",
        "/api/licences/{licence}/activations/{instance}",
        "Remove one activation of a key, freeing a seat",
        "seller",
        [
            p("licence", "integer", "Licence ID", { min: 1 }),
            p("instance", "string", "Instance ID", { max: 100 }),
        ],
        "Removed",
    ),
    op(
        "myPurchases",
        "GET",
        "/api/me/purchases",
        "The signed-in buyer's purchases, keys and download links",
        "customer",
        [],
        "Purchases",
    ),
    op(
        "deactivateMyInstance",
        "POST",
        "/api/me/deactivate",
        "Free a seat on one of your own keys",
        "customer",
        [
            b("key", "string", "Your licence key", { ...req, max: 200 }),
            b("instance", "string", "Instance ID", { ...req, max: 100 }),
        ],
        "Removed",
    ),
    op(
        "requestAccountLink",
        "POST",
        "/api/account/link",
        "Email a buyer a sign-in link to their purchases",
        "public",
        [b("email", "string", "The address used to buy", { ...req, max: 254 })],
        "Sent",
    ),
    op(
        "listAudit",
        "GET",
        "/api/audit",
        "The audit log, newest first",
        "seller",
        [
            q("action", "string", "Only actions starting with this, such as order. or licence.", {
                max: 60,
            }),
            ...PAGE,
        ],
        "AuditList",
    ),
    op("listApiTokens", "GET", "/api/tokens", "API tokens", "seller", [], "TokenList", {
        secret: true,
    }),
    op(
        "createApiToken",
        "POST",
        "/api/tokens",
        "Create an API token; it is shown once",
        "seller",
        [
            b("label", "string", "What it is for", { ...req, max: 80 }),
            b("email", "string", "Local CLI only: the seller who owns it", { max: 254 }),
        ],
        "TokenResult",
        { secret: true },
    ),
    op(
        "revokeApiToken",
        "DELETE",
        "/api/tokens/{token}",
        "Revoke an API token",
        "seller",
        [p("token", "integer", "Token ID", { min: 1 })],
        "Removed",
        {
            secret: true,
        },
    ),
    op(
        "createSeller",
        "POST",
        "/api/sellers",
        "Create a seller account (local CLI only); prints its password and TOTP secret once",
        "operator",
        [b("email", "string", "Email address", { ...req, max: 254 })],
        "Credentials",
        { secret: true },
    ),
    op(
        "resetSeller",
        "POST",
        "/api/sellers/reset",
        "New password and TOTP secret for a seller (local CLI only); signs them out everywhere",
        "operator",
        [b("email", "string", "Email address", { ...req, max: 254 })],
        "Credentials",
        { secret: true },
    ),
];

export type OpName = (typeof OPERATIONS)[number]["name"];

export const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** Operations that change something run as dry runs on request (`dryRun`). */
export const isChange = (o: Operation) => o.method !== "GET";
