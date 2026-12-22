import { Html, html } from "./html.ts";
import { formatMoney, plainMoney } from "./money.ts";

// Server-rendered pages. Each is drawn from JSON API answers; every value goes through the
// escaping `html` tag. No scripts: forms and links only, so the pages work everywhere.

export interface Chrome {
    shop: string;
    live: boolean;
    csrf: string;
    seller: string | null;
    customer: string | null;
    path: string;
}

export interface VariantJson {
    slug: string;
    name: string;
    priceType: "fixed" | "pwyw";
    amount: number;
    minAmount: number;
    currency: string;
    interval: string | null;
    priceLabel: string;
    activationLimit: number | null;
    downloadLimit: number | null;
    archived: boolean;
}

export interface ProductJson {
    slug: string;
    name: string;
    description: string;
    status: string;
    url: string;
    licenceKeys: boolean;
    files: string[];
    variants: VariantJson[];
    keyFormat?: string;
}

export interface LicenceJson {
    id?: number;
    key: string;
    status: string;
    activationLimit: number | null;
    activations: { instanceId: string; name: string; createdAt: string | null }[];
    expiresAt: string | null;
    email?: string | null;
    product?: string | null;
    order?: string | null;
    disabledReason?: string | null;
    uses?: number;
}

export interface PurchaseJson {
    ref: string;
    status: string;
    product: string;
    productSlug: string | null;
    variant: string | null;
    amountTotal: number;
    currency: string;
    paidAt: string | null;
    licences: LicenceJson[];
    downloads: { name: string; url: string; size: number | null }[];
}

export interface OrderJson {
    ref: string;
    status: string;
    product: string | null;
    variant: string | null;
    email: string | null;
    currency: string;
    amountSubtotal: number;
    amountDiscount: number;
    amountTax: number;
    amountTotal: number;
    amountRefunded: number;
    discountCode: string | null;
    disputeStatus: string | null;
    licences: LicenceJson[];
    downloads: number;
    downloadLimit: number | null;
    subscription: {
        status: string;
        cancelAt: string | null;
        endedAt: string | null;
        currentPeriodEnd: string | null;
    } | null;
    source: string;
    livemode: boolean;
    testMode: boolean;
    createdAt: string | null;
    paidAt: string | null;
}

const date = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "");
const badge = (status: string) =>
    html`<span class="badge s-${status}">${status.replace(/_/g, " ")}</span>`;
const csrfField = (c: Chrome) => html`<input type="hidden" name="_csrf" value="${c.csrf}">`;
const current = (on: boolean) => (on ? new Html('aria-current="page"') : "");

function layout(
    title: string,
    c: Chrome,
    body: Html,
    area: "shop" | "account" | "admin",
    section = "",
): string {
    const nav =
        area === "admin" && c.seller
            ? html`<nav>
                  <a href="/admin" ${current(section === "orders")}>Orders</a>
                  <a href="/admin/products" ${current(section === "products")}>Products</a>
                  <a href="/admin/licences" ${current(section === "licences")}>Licences</a>
                  <a href="/admin/discounts" ${current(section === "discounts")}>Discounts</a>
                  <a href="/admin/audit" ${current(section === "audit")}>Audit log</a>
                  <a href="/admin/settings" ${current(section === "settings")}>Settings</a>
              </nav>
              <form method="post" action="/admin/logout" class="inline">${csrfField(c)}<button class="secondary small" type="submit">Sign out</button></form>`
            : html`<nav>
                  <a href="/" ${current(section === "home")}>Products</a>
                  <a href="/account" ${current(area === "account")}>Your purchases</a>
              </nav>`;
    return `<!doctype html>${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${title} · ${c.shop}</title>
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
${c.live ? "" : html`<div class="testmode">Test mode: payments use Stripe's test cards and no real money moves.</div>`}
<header class="top"><div class="bar">
<a class="brand" href="${area === "admin" ? "/admin" : "/"}">${c.shop}</a>
${nav}
</div></header>
<main>${body}</main>
<footer>Sold with keystall. Payments by Stripe; card details never reach this server.</footer>
</body>
</html>`}`;
}

export function messagePage(c: Chrome, title: string, message: string, back = "/"): string {
    return layout(
        title,
        c,
        html`<div class="card stack"><h1>${title}</h1><p>${message}</p><p><a href="${back}">Go back</a></p></div>`,
        "shop",
    );
}

// --- the storefront ------------------------------------------------------------------------

function fromPrice(p: ProductJson): string {
    const live = p.variants.filter((v) => !v.archived);
    if (live.length === 0) return "Not for sale yet";
    if (live.length === 1) return (live[0] as VariantJson).priceLabel;
    return `From ${(live.reduce((a, b) => ((b.priceType === "pwyw" ? b.minAmount : b.amount) < (a.priceType === "pwyw" ? a.minAmount : a.amount) ? b : a)) as VariantJson).priceLabel}`;
}

export function homePage(c: Chrome, products: ProductJson[]): string {
    const body =
        products.length === 0
            ? html`<h1>${c.shop}</h1><p class="muted">Nothing for sale yet.</p>`
            : html`<h1>${c.shop}</h1>
                  <div class="grid">
                      ${products.map(
                          (p) => html`<a class="card" href="/p/${p.slug}">
                              <span class="name">${p.name}</span>
                              <span class="muted small">${p.description.length > 160 ? `${p.description.slice(0, 159)}…` : p.description}</span>
                              <span class="price">${fromPrice(p)}</span>
                          </a>`,
                      )}
                  </div>`;
    return layout(c.shop, c, body, "shop", "home");
}

export function productPage(c: Chrome, p: ProductJson, error: string | null = null): string {
    const variants = p.variants.filter((v) => !v.archived);
    const pwyw = variants.some((v) => v.priceType === "pwyw");
    const codes = variants.some((v) => v.priceType === "fixed" && v.amount > 0);
    const subscription = variants.every((v) => v.interval !== null);
    const first = variants[0];
    const buy =
        variants.length === 0
            ? html`<p class="muted">Not for sale yet.</p>`
            : html`<form method="post" action="/buy/${p.slug}">
                  ${error ? html`<p class="error">${error}</p>` : ""}
                  ${
                      variants.length > 1
                          ? variants.map(
                                (v, i) =>
                                    html`<label class="choice"><input type="radio" name="variant" value="${v.slug}" ${i === 0 ? new Html("checked") : ""}> ${v.name} <span class="price">${v.priceLabel}</span></label>`,
                            )
                          : html`<input type="hidden" name="variant" value="${first?.slug}"><p class="price">${first?.priceLabel}</p>`
                  }
                  ${
                      pwyw
                          ? html`<label for="price">Your price${variants.length > 1 ? " (pay-what-you-want options)" : ""}</label>
                                <input id="price" type="text" inputmode="decimal" name="price" placeholder="${first && first.priceType === "pwyw" ? plainMoney(first.amount, first.currency) : ""}" autocomplete="off">`
                          : ""
                  }
                  ${codes ? html`<label for="code">Discount code (optional)</label><input id="code" type="text" name="code" autocomplete="off">` : ""}
                  <label for="email">Email (optional; Stripe asks for it otherwise)</label>
                  <input id="email" type="email" name="email" autocomplete="email">
                  <button class="wide" type="submit">${subscription ? "Subscribe" : "Buy"}</button>
                  <p class="muted small">You pay on Stripe's secure checkout page.</p>
              </form>`;
    return layout(
        p.name,
        c,
        html`<div class="product">
            <div class="stack">
                <h1>${p.name}</h1>
                ${p.status !== "published" ? html`<p class="notice">This product is a ${p.status}; only sellers can see it.</p>` : ""}
                <div class="description">${p.description}</div>
                ${p.files.length > 0 ? html`<p class="muted small">Includes: ${p.files.join(", ")}</p>` : ""}
                ${p.licenceKeys ? html`<p class="muted small">Comes with a licence key.</p>` : ""}
            </div>
            <div class="card">${buy}</div>
        </div>`,
        "shop",
    );
}

function purchaseCard(c: Chrome, p: PurchaseJson, manage: boolean): Html {
    return html`<div class="card stack">
        <div class="row"><strong>${p.product}${p.variant && p.variant !== "Default" ? ` (${p.variant})` : ""}</strong>
            <span class="muted small">${date(p.paidAt)} · ${formatMoney(p.amountTotal, p.currency)} · ${p.ref}</span> ${badge(p.status)}</div>
        ${p.licences.map(
            (l) => html`<div>
                <p>Licence key: <span class="key">${l.key}</span> ${badge(l.status)}</p>
                <p class="muted small">${l.activations.length} of ${l.activationLimit ?? "unlimited"} activations${l.expiresAt ? `, expires ${date(l.expiresAt)}` : ""}</p>
                ${
                    manage && l.activations.length > 0
                        ? html`<ul class="plain">${l.activations.map(
                              (
                                  a,
                              ) => html`<li>${a.name} <span class="muted small">since ${date(a.createdAt)}</span>
                                  <form method="post" action="/account/do" class="inline">${csrfField(c)}
                                  <input type="hidden" name="key" value="${l.key}"><input type="hidden" name="instance" value="${a.instanceId}">
                                  <button class="secondary small" type="submit">Deactivate</button></form></li>`,
                          )}</ul>`
                        : ""
                }
            </div>`,
        )}
        ${
            p.downloads.length > 0
                ? html`<ul class="plain">${p.downloads.map((d) => html`<li><a href="${d.url}">Download ${d.name}</a></li>`)}</ul>`
                : p.status === "paid"
                  ? ""
                  : html`<p class="muted small">Downloads stopped when this order was ${p.status.replace(/_/g, " ")}.</p>`
        }
    </div>`;
}

export function thanksPage(
    c: Chrome,
    state: "pending" | "show" | "email" | "failed",
    purchase: PurchaseJson | null,
): string {
    const body =
        state === "pending"
            ? html`<h1>Almost there</h1><p>Stripe is still confirming your payment. Reload this page in a minute; your receipt will also arrive by email.</p>`
            : state === "failed"
              ? html`<h1>Payment not completed</h1><p>Your payment didn't go through, so nothing was charged. You can <a href="/">try again</a>.</p>`
              : state === "email" || purchase === null
                ? html`<h1>Thank you</h1><p>Your receipt, licence key and download links are in your email. You can also find them on <a href="/account">your purchases</a> page.</p>`
                : html`<h1>Thank you</h1><p>A receipt is on its way to your email. Your purchase:</p>${purchaseCard(c, purchase, false)}
                      <p class="muted small">These download links work for an hour. Get fresh ones any time on <a href="/account">your purchases</a> page.</p>`;
    return layout("Thank you", c, html`<div class="stack">${body}</div>`, "shop");
}

// --- the buyer's account -------------------------------------------------------------------

export function accountLoginPage(c: Chrome, sent: boolean, error: string | null = null): string {
    return layout(
        "Your purchases",
        c,
        html`<div class="card stack narrow">
            <h1>Your purchases</h1>
            ${
                sent
                    ? html`<p class="notice">If that address has bought something here, a sign-in link is on its way. It works once, for 30 minutes.</p>`
                    : html`<p>Enter the email you bought with; we'll send you a link to your licence keys and downloads.</p>`
            }
            ${error ? html`<p class="error">${error}</p>` : ""}
            <form method="post" action="/account/link">${csrfField(c)}
                <label for="email">Email</label><input id="email" type="email" name="email" required autocomplete="email">
                <button type="submit">Email me a link</button>
            </form>
        </div>`,
        "account",
    );
}

export function verifyPage(c: Chrome, token: string, valid: boolean): string {
    return layout(
        "Sign in",
        c,
        valid
            ? html`<div class="card stack narrow"><h1>Open your purchases</h1>
                  <form method="post" action="/account/verify">${csrfField(c)}<input type="hidden" name="token" value="${token}">
                  <button type="submit">Continue</button></form></div>`
            : html`<div class="card stack narrow"><h1>This link has expired</h1><p>Links work once, for 30 minutes. <a href="/account">Get a new one</a>.</p></div>`,
        "account",
    );
}

export function purchasesPage(c: Chrome, address: string, purchases: PurchaseJson[]): string {
    return layout(
        "Your purchases",
        c,
        html`<div class="stack">
            <div class="row"><h1>Your purchases</h1>
            <form method="post" action="/account/logout" class="inline">${csrfField(c)}<button class="secondary small" type="submit">Sign out</button></form></div>
            <p class="muted">Signed in as ${address}. Download links on this page work for an hour.</p>
            ${purchases.length === 0 ? html`<p>No purchases for this address.</p>` : purchases.map((p) => purchaseCard(c, p, true))}
        </div>`,
        "account",
    );
}

// --- the seller's pages --------------------------------------------------------------------

export function adminLoginPage(c: Chrome, error: string | null): string {
    return layout(
        "Sign in",
        c,
        html`<div class="card stack narrow">
            <h1>Seller sign-in</h1>
            ${error ? html`<p class="error">${error}</p>` : ""}
            <form method="post" action="/admin/login">${csrfField(c)}
                <label for="email">Email</label><input id="email" type="email" name="email" required autocomplete="username">
                <label for="password">Password</label><input id="password" type="password" name="password" required autocomplete="current-password">
                <label for="code">Code from your authenticator app</label><input id="code" type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" required autocomplete="one-time-code">
                <button type="submit">Sign in</button>
            </form>
        </div>`,
        "admin",
    );
}

const doForm = (
    c: Chrome,
    op: string,
    back: string,
    fields: Html | string,
    button: string,
    secondary = false,
) =>
    html`<form method="post" action="/admin/do" class="inline">${csrfField(c)}<input type="hidden" name="_op" value="${op}"><input type="hidden" name="_back" value="${back}">${fields}<button class="${secondary ? "secondary small" : "small"}" type="submit">${button}</button></form>`;

const hidden = (name: string, value: string | number) =>
    html`<input type="hidden" name="${name}" value="${value}">`;

function ordersTable(orders: OrderJson[]): Html {
    if (orders.length === 0) return html`<p class="muted">No orders yet.</p>`;
    return html`<div class="table"><table>
        <tr><th>Order</th><th>Date</th><th>Buyer</th><th>Product</th><th>Total</th><th>Status</th></tr>
        ${orders.map(
            (
                o,
            ) => html`<tr><td><a href="/admin/orders/${o.ref}"><code>${o.ref.slice(0, 12)}…</code></a></td><td>${date(o.paidAt ?? o.createdAt)}</td>
                <td>${o.email ?? ""}</td><td>${o.product ?? ""}${o.variant ? ` / ${o.variant}` : ""}</td>
                <td>${formatMoney(o.amountTotal, o.currency)}</td><td>${badge(o.status)}${o.testMode && o.status !== "test" ? html` <span class="muted small">test</span>` : ""}</td></tr>`,
        )}
    </table></div>`;
}

export function adminOrdersPage(c: Chrome, orders: OrderJson[], status: string): string {
    return layout(
        "Orders",
        c,
        html`<h1>Orders</h1>
        <form method="get" action="/admin" class="row">
            <div><label for="status">Payment status</label><select id="status" name="status">
                ${["", "paid", "pending", "failed", "expired"].map((s) => html`<option value="${s}" ${s === status ? new Html("selected") : ""}>${s || "any"}</option>`)}
            </select></div>
            <div><button class="secondary" type="submit">Filter</button></div>
        </form>
        <p><a href="/api/orders.csv${status ? `?status=${status}` : ""}">Download ${status ? `${status} orders` : "all orders"} as CSV</a></p>
        <h2>Latest</h2>${ordersTable(orders)}`,
        "admin",
        "orders",
    );
}

function licenceRows(c: Chrome, licences: LicenceJson[], back: string): Html {
    if (licences.length === 0) return html`<p class="muted">No licence keys.</p>`;
    return html`<div class="table"><table>
        <tr><th>Key</th><th>Buyer</th><th>Status</th><th>Activations</th><th></th></tr>
        ${licences.map(
            (
                l,
            ) => html`<tr><td><span class="key">${l.key}</span><br><span class="muted small">${l.product ?? ""}${l.order ? html` · <a href="/admin/orders/${l.order}">order</a>` : ""}</span></td>
                <td>${l.email ?? ""}</td>
                <td>${badge(l.status)}${l.disabledReason ? html`<br><span class="muted small">${l.disabledReason}</span>` : ""}</td>
                <td>${l.activations.length} / ${l.activationLimit ?? "∞"}
                    <ul class="plain small">${l.activations.map((a) => html`<li>${a.name} ${doForm(c, "removeActivation", back, html`${hidden("licence", l.id ?? 0)}${hidden("instance", a.instanceId)}`, "Remove", true)}</li>`)}</ul></td>
                <td>${
                    l.status === "disabled" && l.disabledReason === "seller"
                        ? doForm(
                              c,
                              "updateLicence",
                              back,
                              html`${hidden("licence", l.id ?? 0)}${hidden("disabled", "false")}`,
                              "Enable",
                              true,
                          )
                        : l.status === "disabled"
                          ? ""
                          : doForm(
                                c,
                                "updateLicence",
                                back,
                                html`${hidden("licence", l.id ?? 0)}${hidden("disabled", "true")}`,
                                "Disable",
                                true,
                            )
                }</td></tr>`,
        )}
    </table></div>`;
}

export function adminOrderPage(c: Chrome, o: OrderJson): string {
    const back = `/admin/orders/${o.ref}`;
    return layout(
        o.ref,
        c,
        html`<h1>Order <code>${o.ref}</code> ${badge(o.status)}</h1>
        <div class="card stack">
            <p>${o.product ?? "A deleted product"}${o.variant ? ` / ${o.variant}` : ""} for ${o.email ?? "an unknown buyer"}</p>
            <p>Subtotal ${formatMoney(o.amountSubtotal, o.currency)}${o.amountDiscount ? ` − ${formatMoney(o.amountDiscount, o.currency)} (${o.discountCode ?? "discount"})` : ""}, tax ${formatMoney(o.amountTax, o.currency)}, total <strong>${formatMoney(o.amountTotal, o.currency)}</strong>${o.amountRefunded ? `, refunded ${formatMoney(o.amountRefunded, o.currency)}` : ""}</p>
            ${o.disputeStatus ? html`<p class="error">Dispute: ${o.disputeStatus.replace(/_/g, " ")}</p>` : ""}
            ${o.subscription ? html`<p>Subscription ${badge(o.subscription.status)} ${o.subscription.currentPeriodEnd ? `, current period ends ${date(o.subscription.currentPeriodEnd)}` : ""}${o.subscription.cancelAt ? `, cancels ${date(o.subscription.cancelAt)}` : ""}</p>` : ""}
            <p class="muted small">Downloads used: ${o.downloads} of ${o.downloadLimit ?? "unlimited"}. Source: ${o.source}${o.testMode ? " (Stripe test mode: no real payment; it gives no access once the shop is live)" : ""}. Created ${date(o.createdAt)}${o.paidAt ? `, paid ${date(o.paidAt)}` : ""}.</p>
            <p>${doForm(c, "syncOrder", back, hidden("order", o.ref), "Read again from Stripe", true)}</p>
            <p class="muted small">Refunds are made in your Stripe dashboard; keystall follows them through webhooks. A full refund disables the key and the downloads.</p>
        </div>
        <h2>Licence keys</h2>${licenceRows(c, o.licences, back)}`,
        "admin",
        "orders",
    );
}

export function adminProductsPage(c: Chrome, products: ProductJson[]): string {
    return layout(
        "Products",
        c,
        html`<h1>Products</h1>
        ${
            products.length === 0
                ? html`<p class="muted">No products yet.</p>`
                : html`<div class="table"><table>
            <tr><th>Product</th><th>Status</th><th>Prices</th><th>Keys</th></tr>
            ${products.map(
                (
                    p,
                ) => html`<tr><td><a href="/admin/products/${p.slug}">${p.name}</a></td><td>${badge(p.status)}</td>
                <td>${p.variants.map((v) => html`${v.name}: ${v.priceLabel}${v.archived ? " (archived)" : ""}<br>`)}</td><td>${p.licenceKeys ? "yes" : "no"}</td></tr>`,
            )}
        </table></div>`
        }
        <h2>New product</h2>
        <form method="post" action="/admin/do" class="card">${csrfField(c)}${hidden("_op", "createProduct")}${hidden("_back", "/admin/products")}
            <div class="row"><div><label for="name">Name</label><input id="name" type="text" name="name" required></div>
            <div><label for="slug">Address (optional)</label><input id="slug" type="text" name="slug" pattern="[a-z0-9-]+"></div></div>
            <label for="description">Description</label><textarea id="description" name="description"></textarea>
            <label class="choice"><input type="checkbox" name="licenceKeys" value="true"> Issue a licence key with every order</label>
            <button type="submit">Create draft</button>
        </form>`,
        "admin",
        "products",
    );
}

export function adminProductPage(
    c: Chrome,
    p: ProductJson,
    files: { id: number; name: string; storage: string; location: string; size: number | null }[],
    baseUrl: string,
): string {
    const back = `/admin/products/${p.slug}`;
    const first = p.variants.find((v) => !v.archived);
    const embed = `<form method="post" action="${baseUrl}/buy/${p.slug}">${first ? `<input type="hidden" name="variant" value="${first.slug}">` : ""}<button type="submit">Buy ${p.name}</button></form>`;
    return layout(
        p.name,
        c,
        html`<h1>${p.name} ${badge(p.status)}</h1>
        <p><a href="/p/${p.slug}">Storefront page</a></p>
        <div class="card stack">
            <p>${
                p.status === "published"
                    ? doForm(
                          c,
                          "updateProduct",
                          back,
                          html`${hidden("product", p.slug)}${hidden("status", "draft")}`,
                          "Unpublish",
                          true,
                      )
                    : doForm(
                          c,
                          "updateProduct",
                          back,
                          html`${hidden("product", p.slug)}${hidden("status", "published")}`,
                          "Publish",
                      )
            }</p>
            <p class="muted small">Licence keys: ${p.licenceKeys ? `yes, format ${p.keyFormat ?? ""}` : "no"}.</p>
        </div>
        <h2>Prices</h2>
        ${
            p.variants.length === 0
                ? html`<p class="muted">No prices yet: add one below.</p>`
                : html`<div class="table"><table>
            <tr><th>Variant</th><th>Price</th><th>Activations</th><th>Downloads</th><th></th></tr>
            ${p.variants.map(
                (
                    v,
                ) => html`<tr><td>${v.name} <code class="muted">${v.slug}</code></td><td>${v.priceLabel}</td>
                <td>${v.activationLimit ?? "unlimited"}</td><td>${v.downloadLimit ?? "unlimited"}</td>
                <td>${doForm(c, "updateVariant", back, html`${hidden("product", p.slug)}${hidden("variant", v.slug)}${hidden("archived", v.archived ? "false" : "true")}`, v.archived ? "Restore" : "Archive", true)}</td></tr>`,
            )}
        </table></div>`
        }
        <form method="post" action="/admin/do" class="card">${csrfField(c)}${hidden("_op", "createVariant")}${hidden("_back", back)}${hidden("product", p.slug)}
            <div class="row">
                <div><label for="vname">Name</label><input id="vname" type="text" name="name" value="${p.variants.length === 0 ? "Default" : ""}" required></div>
                <div><label for="price">Price</label><input id="price" type="text" name="price" inputmode="decimal" placeholder="19.00" required></div>
                <div><label for="currency">Currency</label><input id="currency" type="text" name="currency" value="usd" maxlength="3"></div>
            </div>
            <div class="row">
                <div><label for="priceType">Pricing</label><select id="priceType" name="priceType"><option value="fixed">Fixed price</option><option value="pwyw">Pay what you want</option></select></div>
                <div><label for="minPrice">Minimum (pay what you want)</label><input id="minPrice" type="text" name="minPrice" inputmode="decimal" placeholder="5.00"></div>
                <div><label for="interval">Billing</label><select id="interval" name="interval"><option value="">One-time</option><option value="month">Monthly</option><option value="year">Yearly</option></select></div>
            </div>
            <div class="row">
                <div><label for="activationLimit">Activations per key (0 = unlimited)</label><input id="activationLimit" type="number" name="activationLimit" min="0" value="3"></div>
                <div><label for="downloadLimit">Downloads per order (0 = unlimited)</label><input id="downloadLimit" type="number" name="downloadLimit" min="0" value="10"></div>
            </div>
            <button type="submit">Add price</button>
        </form>
        <h2>Files</h2>
        ${files.length === 0 ? html`<p class="muted">No files. Add them with <code>keystall upload --product ${p.slug} FILE</code> or the addFile API.</p>` : html`<ul class="plain">${files.map((f) => html`<li>${f.name} <span class="muted small">${f.storage}: ${f.location}${f.size === null ? "" : `, ${Math.ceil(f.size / 1024)} KB`}</span> ${doForm(c, "removeFile", back, html`${hidden("product", p.slug)}${hidden("file", f.id)}`, "Remove", true)}</li>`)}</ul>`}
        <h2>Buy button for your website</h2>
        <p class="muted small">Paste this anywhere. It needs no script: the button opens Stripe Checkout for this product.</p>
        <pre>${embed}</pre>`,
        "admin",
        "products",
    );
}

export function adminLicencesPage(c: Chrome, licences: LicenceJson[], q: string): string {
    return layout(
        "Licences",
        c,
        html`<h1>Licence keys</h1>
        <form method="get" action="/admin/licences" class="row"><div><label for="q">Key, email or order</label><input id="q" type="search" name="q" value="${q}"></div><div><button class="secondary" type="submit">Find</button></div></form>
        <h2>${q ? "Found" : "Latest"}</h2>${licenceRows(c, licences, `/admin/licences${q ? `?q=${encodeURIComponent(q)}` : ""}`)}`,
        "admin",
        "licences",
    );
}

export function adminDiscountsPage(
    c: Chrome,
    discounts: {
        code: string;
        kind: string;
        value: number;
        currency: string | null;
        product: string | null;
        redemptions: number;
        maxRedemptions: number | null;
        expiresAt: string | null;
        active: boolean;
    }[],
): string {
    return layout(
        "Discounts",
        c,
        html`<h1>Discount codes</h1>
        ${
            discounts.length === 0
                ? html`<p class="muted">No codes yet.</p>`
                : html`<div class="table"><table>
            <tr><th>Code</th><th>Off</th><th>Product</th><th>Used</th><th>Expires</th><th></th></tr>
            ${discounts.map(
                (
                    d,
                ) => html`<tr><td><code>${d.code}</code></td><td>${d.kind === "percent" ? `${d.value}%` : formatMoney(d.value, d.currency ?? "usd")}</td>
                <td>${d.product ?? "all"}</td><td>${d.redemptions}${d.maxRedemptions ? ` / ${d.maxRedemptions}` : ""}</td><td>${date(d.expiresAt)}</td>
                <td>${doForm(c, "updateDiscount", "/admin/discounts", html`${hidden("code", d.code)}${hidden("active", d.active ? "false" : "true")}`, d.active ? "Turn off" : "Turn on", true)}</td></tr>`,
            )}
        </table></div>`
        }
        <h2>New code</h2>
        <form method="post" action="/admin/do" class="card">${csrfField(c)}${hidden("_op", "createDiscount")}${hidden("_back", "/admin/discounts")}
            <div class="row">
                <div><label for="code">Code</label><input id="code" type="text" name="code" required pattern="[A-Za-z0-9_-]{3,40}"></div>
                <div><label for="value">Percent off</label><input id="value" type="number" name="value" min="1" max="100" required></div>
                <div><label for="maxRedemptions">Uses (optional)</label><input id="maxRedemptions" type="number" name="maxRedemptions" min="1"></div>
                <div><label for="expiresAt">Expires (optional)</label><input id="expiresAt" type="text" name="expiresAt" placeholder="2027-03-31"></div>
            </div>
            <button type="submit">Create code</button>
        </form>`,
        "admin",
        "discounts",
    );
}

export function adminAuditPage(
    c: Chrome,
    entries: {
        at: string | null;
        actor: string;
        action: string;
        subject: string;
        detail: string;
    }[],
): string {
    return layout(
        "Audit log",
        c,
        html`<h1>Audit log</h1>
        <div class="table"><table><tr><th>When</th><th>Who</th><th>What</th><th>Subject</th><th>Detail</th></tr>
        ${entries.map((e) => html`<tr><td class="small">${(e.at ?? "").replace("T", " ").slice(0, 19)}</td><td class="small">${e.actor}</td><td>${e.action}</td><td><code>${e.subject}</code></td><td class="small"><code>${e.detail.slice(0, 200)}</code></td></tr>`)}
        </table></div>`,
        "admin",
        "audit",
    );
}

export function adminSettingsPage(
    c: Chrome,
    tokens: {
        id: number;
        label: string;
        owner: string | null;
        createdAt: string | null;
        lastUsedAt: string | null;
    }[],
    info: { baseUrl: string; payments: boolean; webhooks: boolean },
): string {
    return layout(
        "Settings",
        c,
        html`<h1>Settings</h1>
        <div class="card stack">
            <p>Mode: <strong>${c.live ? "live" : "test"}</strong>. Payments: ${info.payments ? "Stripe key set" : html`<span class="error">no Stripe key (KEYSTALL_STRIPE_SECRET_KEY)</span>`}. Webhooks: ${info.webhooks ? "signing secret set" : html`<span class="error">no signing secret (KEYSTALL_STRIPE_WEBHOOK_SECRET)</span>`}.</p>
            <p class="muted small">In Stripe, send these events to <code>${info.baseUrl}/stripe/webhook</code>: checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, checkout.session.expired, customer.subscription.updated, customer.subscription.deleted, invoice.paid, invoice.payment_failed, charge.refunded, charge.dispute.created, charge.dispute.closed.</p>
        </div>
        <h2>API tokens</h2>
        ${
            tokens.length === 0
                ? html`<p class="muted">No tokens.</p>`
                : html`<div class="table"><table><tr><th>Label</th><th>Owner</th><th>Created</th><th>Last used</th><th></th></tr>
            ${tokens.map((t) => html`<tr><td>${t.label}</td><td>${t.owner ?? ""}</td><td>${date(t.createdAt)}</td><td>${date(t.lastUsedAt)}</td><td>${doForm(c, "revokeApiToken", "/admin/settings", hidden("token", t.id), "Revoke", true)}</td></tr>`)}
        </table></div>`
        }
        <form method="post" action="/admin/do" class="card">${csrfField(c)}${hidden("_op", "createApiToken")}${hidden("_back", "/admin/settings")}
            <label for="label">New token for</label><input id="label" type="text" name="label" placeholder="CLI on my laptop" required>
            <button type="submit">Create token</button>
        </form>`,
        "admin",
        "settings",
    );
}

export function tokenPage(c: Chrome, token: string): string {
    return layout(
        "API token",
        c,
        html`<div class="card stack"><h1>Your new API token</h1><p>Copy it now: it is shown only once.</p><p><span class="key">${token}</span></p><p><a href="/admin/settings">Back to settings</a></p></div>`,
        "admin",
        "settings",
    );
}
