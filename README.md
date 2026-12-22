# keystall

**Lemon Squeezy stops taking payments on 31 March 2027 ([its notice](https://www.lemonsqueezy.com/blog/saying-goodbye-to-lemon-squeezy)). keystall sells your downloads and software licences from your own server, on your own Stripe account, with no platform fee, and keeps your customers' licence keys working.**

You get a storefront, Stripe Checkout, file delivery, receipts, licence keys with activation limits, and licence endpoints that answer exactly like Lemon Squeezy's (and Gumroad's licence calls), so your app moves by changing one base URL. Your existing products, orders, keys and activations come with you through an importer. One process, one SQLite file.

> **Early development.** Everything below is built and covered by tests, which run against a fake Stripe that signs its webhooks the way Stripe does, and against response shapes recorded from Lemon Squeezy's and Gumroad's API documentation. keystall has not yet taken a payment on a real Stripe account, sent mail through a real SMTP server, imported a real Lemon Squeezy or Gumroad account, or been run from its Docker image. Try it in Stripe's test mode first, keep the import dry runs on, and import before 31 March 2027, while Lemon Squeezy's API still answers.

## Why

Lemon Squeezy closed sign-ups on 16 November 2026 and stops processing payments on 31 March 2027. The replacement Stripe offers takes payments but leaves storefronts, file delivery and licence keys to "separate tools". Gumroad takes [10% + $0.50 of every direct sale](https://gumroad.com/pricing). The open-source options sell files or manage licences, but not both, and none of them imports from Lemon Squeezy or keeps old keys validating. keystall does the whole job on infrastructure you control, and charges nothing per sale: you pay only Stripe's own fees.

## What works today

- **Catalog.** Products with variants. One-time and subscription prices (any interval), pay what you want with a minimum, discount codes (percent or amount, per product or shop-wide, with expiry and use limits). Licence key format per product: `uuid`, or a pattern such as `APP-XXXXX-XXXXX-XXXXX-XXXXX` (each X is one of 32 letters and digits; at least 20 of them).
- **Payments on your Stripe account.** Buyers pay on Stripe Checkout, hosted by Stripe; card details never touch your server. Test mode unless you switch to live on purpose. Stripe Tax is one setting away. Free orders (a 100% code, or pay what you want from zero) skip Stripe.
- **Fulfilment that can't happen twice.** Webhooks are verified by signature; each event's object is read back from Stripe and applied once, in whatever order events arrive. Refunds, chargebacks, renewals, failed renewals and cancellations are followed through to keys and downloads.
- **Delivery.** Files on disk or in any S3-compatible bucket, behind signed links that expire, with a download limit per order. Receipts through your own SMTP server (or printed to the log while you develop). Buyers get fresh links and their keys any time from a page reached by an emailed sign-in link, where they can also free a seat.
- **Licences.** Keys per order, activation limits with instance IDs, expiry for fixed-length licences and for subscriptions that end. Endpoints compatible with Lemon Squeezy's licence API and Gumroad's licence calls.
- **Moving in.** `keystall import lemonsqueezy` and `keystall import gumroad`, both dry runs first.
- **API first.** Every page uses the JSON API described in [`openapi.json`](openapi.json). The `keystall` CLI and an MCP server for agents (read-only by default) use the same operations, generated from the same table. Every change can run as a dry run.
- **Pages.** A storefront, product pages, a buyer's page and seller pages. Light and dark, phone-friendly, no JavaScript, no third-party scripts, styles or fonts. A buy button for your own website that needs no script.
- **Operations.** Seller sign-in with a password and an authenticator code (TOTP). An audit log of sign-ins, payments, refunds, licence changes, imports and downloads. Orders as CSV for bookkeeping. `keystall backup` and `keystall restore`, `/healthz`, a Dockerfile and a compose example.

## Quick start in Stripe's test mode

With Node.js 24.15 or newer and the [Stripe CLI](https://docs.stripe.com/stripe-cli) for forwarding webhooks to your machine:

```sh
npm ci && npm run build
export KEYSTALL_DATA_DIR=./data KEYSTALL_BASE_URL=http://localhost:8080 KEYSTALL_SHOP_NAME="My Apps"
export KEYSTALL_STRIPE_SECRET_KEY=sk_test_...        # Stripe dashboard, test mode, API keys

node dist/bin.js create-seller --email you@example.com --yes   # prints a password and a TOTP secret once
node dist/bin.js create-product --name "My App" --licence-keys true --status published --yes
node dist/bin.js create-variant --product my-app --name Personal --amount 2900 \
  --activation-limit 3 --download-limit 10 --yes
node dist/bin.js upload --product my-app ./MyApp-1.0.zip --yes

stripe listen --forward-to localhost:8080/stripe/webhook       # prints a whsec_ signing secret
export KEYSTALL_STRIPE_WEBHOOK_SECRET=whsec_...
node dist/bin.js serve
```

Open <http://localhost:8080/p/my-app>, buy with Stripe's test card `4242 4242 4242 4242`, and the receipt with the licence key and download link appears in the server's log. Sign in to <http://localhost:8080/admin> with the password and a code from your authenticator app. Without `--yes`, every command above only shows what it would do.

With Docker, see [`compose.yaml`](compose.yaml): put the secrets in files, set the address, `docker compose up -d`, and put a reverse proxy that serves HTTPS in front of port 8080.

### Stripe setup

1. In Stripe's dashboard, add a webhook endpoint at `https://shop.example.com/stripe/webhook` for these events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`. Put its signing secret in `KEYSTALL_STRIPE_WEBHOOK_SECRET`.
2. A [restricted key](https://docs.stripe.com/keys#limit-access) is enough: write access to Checkout Sessions, read access to Charges, Disputes, Invoices, PaymentIntents and Subscriptions.
3. To take real payments, use a live key and set `KEYSTALL_STRIPE_LIVE=1`. keystall refuses to start with a live key otherwise, and refuses events from the other mode. Orders paid with test cards stop giving access once the shop is live: their keys answer as disabled, their downloads stop, and the seller pages mark them `test`.
4. If you set up a [custom domain for Checkout](https://docs.stripe.com/payments/checkout/custom-domains) in Stripe, put it in `KEYSTALL_STRIPE_CHECKOUT_DOMAIN`, such as `pay.example.com`. The content security policy lets forms lead only to `checkout.stripe.com` and that domain, so without the setting browsers would block the way to Checkout; if Stripe sends a buyer to a domain the pages don't allow, the product page says Checkout can't be opened and the log names the setting.
5. Refunds are made in Stripe's dashboard; keystall follows them. A full refund of the first payment disables the order's keys and downloads; a partial refund, or a refunded subscription renewal, is recorded and left to you (cancel the subscription to end access).

### Settings

All from the environment. Each secret can also be read from a file named in the same variable with `_FILE` added (for container secrets).

| Variable | Meaning |
|---|---|
| `KEYSTALL_BASE_URL` | The address buyers use, such as `https://shop.example.com`. Links in emails and Stripe redirects use it, never the Host header; `https://` turns on secure cookies. Default `http://localhost:8080` |
| `KEYSTALL_SHOP_NAME` | Shown on every page and email |
| `KEYSTALL_DATA_DIR` | Where `keystall.db` lives (default `./data`; `/data` in the container) |
| `KEYSTALL_FILES_DIR` | Where files on disk live (default `files` inside the data directory) |
| `KEYSTALL_STRIPE_SECRET_KEY` | `sk_test_…` or `rk_test_…`; a live key needs `KEYSTALL_STRIPE_LIVE=1` |
| `KEYSTALL_STRIPE_WEBHOOK_SECRET` | The endpoint's signing secret, `whsec_…` |
| `KEYSTALL_STRIPE_TAX` | `exclusive` or `inclusive` turns on Stripe Tax with that tax behaviour; unset, it's off |
| `KEYSTALL_STRIPE_CHECKOUT_DOMAIN` | The custom domain your Checkout pages use in Stripe, such as `pay.example.com`; unset, only `checkout.stripe.com` |
| `KEYSTALL_SMTP_URL` | `smtp://user:pass@host:587` (STARTTLS required) or `smtps://user:pass@host:465`. Unset: emails go to the log |
| `KEYSTALL_MAIL_FROM` | The From address of every email |
| `KEYSTALL_DOWNLOAD_LINK_HOURS` | How long links in receipts work (default 72; links on the buyer's page work for an hour) |
| `KEYSTALL_S3_BUCKET`, `KEYSTALL_S3_REGION`, `KEYSTALL_S3_ENDPOINT`, `KEYSTALL_S3_ACCESS_KEY_ID`, `KEYSTALL_S3_SECRET_ACCESS_KEY`, `KEYSTALL_S3_PATH_STYLE` | S3-compatible storage. Buyers are redirected to a presigned URL valid for five minutes |
| `KEYSTALL_HOST`, `KEYSTALL_PORT` | Where to listen (default `127.0.0.1:8080`; `0.0.0.0:8080` in the container) |
| `KEYSTALL_TRUST_PROXY` | `1` behind a reverse proxy, so rate limits see each buyer's address (the last entry of X-Forwarded-For) |
| `KEYSTALL_URL`, `KEYSTALL_TOKEN` | For the CLI and the MCP server: talk to a server instead of the local database |

## Moving from Lemon Squeezy

Do this before 31 March 2027, while Lemon Squeezy's API still answers.

1. In Lemon Squeezy, create an API key (Settings, API).
2. See what would be imported, then import:

   ```sh
   LEMONSQUEEZY_API_KEY=... keystall import lemonsqueezy          # dry run: prints counts, changes nothing
   LEMONSQUEEZY_API_KEY=... keystall import lemonsqueezy --yes
   ```

   It reads your store's products, variants, customers, orders, licence keys and their activations (`--store ID` if the key sees several stores). Keys keep their exact text, activation limits, status, expiry and instance IDs, and keystall remembers each record's Lemon Squeezy ID. Run it again later to pick up sales and activations made since: it adds what is new, and brings what it imported before up to date with refunds, disabled keys and new expiry dates in Lemon Squeezy, listing each change. Until you stop importing, Lemon Squeezy's state wins. Nobody is emailed. The API key is used for read-only requests and is not stored.
3. Upload your files (`keystall upload`), check prices, and publish.
4. Release an app update that sends licence calls to `https://shop.example.com` instead of `https://api.lemonsqueezy.com`. Nothing else changes: same paths, same fields, same answers, and customers keep their keys.

Not imported: files, discount codes, affiliates, and subscription billing (card subscriptions can't be moved by API). Keys from subscriptions keep the expiry Lemon Squeezy had.

## Moving from Gumroad

```sh
GUMROAD_ACCESS_TOKEN=... keystall import gumroad          # products and every sale, from the API
keystall import gumroad --csv Sales.csv                   # or the sales CSV from Gumroad's dashboard
```

Add `--yes` to import. Each sale becomes an order; its licence key keeps its text, its use count and whether it is disabled. Running it again applies later refunds, chargebacks and disabled keys to sales it imported before. Apps that call Gumroad's `POST /v2/licenses/verify` switch by changing the base URL from `https://api.gumroad.com` to your shop; servers that call its enable, disable or decrement calls also swap their Gumroad access token for one of your API tokens. The CSV has no product IDs, only permalinks, so apps verifying keys from a CSV import must send `product_permalink`.

## The licence API

Apps call these without authentication. Requests are form-encoded, as in Lemon Squeezy's examples, or JSON. They are limited to 120 a minute per address (per /64 for IPv6) and 60 a minute per key, and answer with CORS headers so browser apps can call them.

```sh
curl -X POST https://shop.example.com/v1/licenses/activate \
  -d "license_key=38b1460a-5104-4067-a91d-77b872934d51" -d "instance_name=Ana's laptop"
curl -X POST https://shop.example.com/v1/licenses/validate \
  -d "license_key=38b1460a-5104-4067-a91d-77b872934d51" -d "instance_id=f90ec370-fd83-46a5-8bbd-44a241e78665"
curl -X POST https://shop.example.com/v1/licenses/deactivate \
  -d "license_key=38b1460a-5104-4067-a91d-77b872934d51" -d "instance_id=f90ec370-fd83-46a5-8bbd-44a241e78665"
```

### What is compatible with Lemon Squeezy

Checked field by field against [Lemon Squeezy's licence API documentation](https://docs.lemonsqueezy.com/api/license-api), and covered by tests:

- The three paths, their fields (`license_key`, `instance_name`, `instance_id`) and their answers: `activated` / `valid` / `deactivated`, `error`, `license_key` (`id`, `status`, `key`, `activation_limit`, `activation_usage`, `created_at`, `expires_at`), `instance` (`id`, `name`, `created_at`; not in deactivate's answer) and `meta` (`store_id`, `order_id`, `order_item_id`, `product_id`, `product_name`, `variant_id`, `variant_name`, `customer_id`, `customer_name`, `customer_email`).
- Statuses `inactive`, `active`, `expired` and `disabled`; times written with microseconds, as Lemon Squeezy writes them.
- Status codes and messages: 404 `license_key not found.` and `instance_id not found.`; 400 `This license key is disabled.`, `This license key is expired.`, `This license key's subscription is not active.` (activate only) and `This license key has reached the activation limit.` (activate only); 422 for a missing field.
- Imported keys answer with their Lemon Squeezy IDs (key, order, order item, product, variant, customer and store), so apps that check `meta.product_id` or `meta.store_id` keep passing. New keys sold in keystall for an imported product report the same product, variant and store IDs.

### What differs

- Only the licence API is provided, not Lemon Squeezy's main API (products, checkouts, webhooks); keystall has its own API.
- Lemon Squeezy's documentation shows no body for 404 and 422 errors. keystall returns the usual top-level fields with `license_key`, `instance` and `meta` set to `null` when there is no key to describe.
- For keys created in keystall, `license_key.id`, `order_id`, `customer_id` and `order_item_id` are keystall's own numbers (`order_item_id` equals `order_id`), and `store_id` is 1 unless a store was imported.
- An unlimited key has `activation_limit: null`.
- Lemon Squeezy allows 60 calls a minute in all; keystall allows 120 a minute per address and 60 per key.
- Subscription keys: past-due, incomplete and paused subscriptions block new activations (validation still passes); subscriptions that Stripe marks canceled, unpaid or incomplete-expired make the key expired.

### Gumroad's licence calls

`POST /v2/licenses/verify` with `product_id` (or the older `product_permalink`), `license_key` and `increment_uses_count`, answering `{ success, uses, purchase }` or 404 `{ success: false, message }`, as [Gumroad documents it](https://gumroad.com/api). The `purchase` object carries the fields apps check (`product_id`, `permalink`, `email`, `license_key`, `refunded`, `disputed`, `chargebacked`, `subscription_ended_at`, `subscription_cancelled_at`, `subscription_failed_at`, `sale_id`, `sale_timestamp`, `price`, `currency`, `quantity`, `variants`) but not Gumroad's seller, card, referrer or location details. A disabled key answers 404.

Gumroad's calls for a seller's own servers answer with the same `{ success, uses, purchase }`, given `product_id` (or `product_permalink`), `license_key` and an `access_token`, which here is one of your API tokens (Settings), in the body or as `Authorization: Bearer ks_…`:

- `PUT /v2/licenses/disable` disables the key, as the seller pages do; `verify` then answers 404.
- `PUT /v2/licenses/enable` enables it again. A full refund or a chargeback still keeps it disabled.
- `PUT /v2/licenses/decrement_uses_count` takes one off `uses`, never below 0.

Without a valid token they answer 401 `{ success: false, message }`, and they send no CORS headers: the token belongs on a server, not in a web page.

## API, CLI and MCP

Every operation is in [`openapi.json`](openapi.json) and served at `/openapi.json`. Send an API token (create one under Settings) as `Authorization: Bearer ks_…`; add `?dryRun=true` to any change to see its result without making it.

```sh
keystall ops                                   # every operation
keystall list-orders --status paid
keystall update-licence --licence 12 --disabled true --yes
KEYSTALL_URL=https://shop.example.com KEYSTALL_TOKEN=ks_... keystall list-licences --q ana@example.com
keystall mcp                                   # read-only MCP server on stdin and stdout
keystall mcp --allow-changes                   # changes allowed, as dry runs unless dryRun is false
```

For bookkeeping, `GET /api/orders.csv` gives every order as CSV, oldest first; the seller's orders page links to it, and `?status=paid` keeps one payment status:

```sh
curl -H "Authorization: Bearer ks_..." "https://shop.example.com/api/orders.csv?status=paid" > orders.csv
```

Each row has the order, its dates, status, buyer, product and variant, the currency, and the first payment's subtotal, discount (and code), tax and total, with everything refunded on the order, subscription renewals included; the renewal payments themselves are in Stripe. Amounts are in the currency's main unit, written digit by digit from the stored integers, so `2900` USD is `29.00` and `500` JPY is `500`. A text cell that starts like a formula, such as an email address beginning with `=`, gets a leading `'` so spreadsheets show it instead of running it. Each export is recorded in the audit log.

## Security model

- **No card data.** Buyers pay on Stripe's hosted Checkout page; the server only ever sees Stripe object IDs and amounts. The content security policy allows forms to post only to the shop and to `checkout.stripe.com` (and your custom Checkout domain, if you set one), and no scripts at all.
- **Secrets stay in the environment.** The Stripe key, webhook secret, SMTP URL and S3 keys are read from the environment or from files named there, never stored in the database, never printed. The database holds buyers' email addresses, licence keys and a random key for signing links; it and every backup are readable by their owner only.
- **Webhooks are verified.** Each event needs a `Stripe-Signature` that matches the raw body (HMAC-SHA256 with the endpoint's secret, compared in constant time), dated within five minutes, from the shop's own mode. Even then the event is only a hint: keystall reads the object's current state from Stripe before acting, so a replayed or reordered event changes nothing. Fulfilment happens once per order, inside a database transaction.
- **Prices come from the catalog.** A checkout request names a product and variant; the amount is worked out on the server. Pay-what-you-want amounts below the minimum and unknown fields are refused. An unpaid checkout holds a limited discount code for at most an hour, while its Checkout Session is open.
- **Refunds and chargebacks revoke access.** Keys stop validating and download links stop working when the first payment is fully refunded or a chargeback is open or lost; a won dispute brings them back. When an order has several disputes (a first payment and renewals), the worst one counts.
- **Keys can't be guessed.** Generated keys carry 100 bits of randomness or more, and licence calls are rate limited per address and per key.
- **Downloads.** Links are signed for one file of one order, expire, count against the order's download limit, and stop working if the order is refunded. A link shared within its lifetime works for whoever has it, up to that limit. Only regular files inside the files directory are served; symbolic links are refused.
- **Sign-in.** Sellers use a password (scrypt) and a one-time TOTP code; each code works once. Buyers use single-use email links that expire in 30 minutes, and the shop never says whether an address has bought anything. Sessions, API tokens and sign-in links are stored only as hashes. Every form carries a CSRF token; cookies are `__Host-`, Secure, HttpOnly and SameSite=Lax.
- **Imports.** The importers only request fixed paths on Lemon Squeezy's and Gumroad's API origins, refuse redirects, never follow links found in the data, and never store or print the API key.

On your own Stripe account you are the merchant: sales tax and VAT, chargebacks and account reviews are yours to handle. Stripe Tax helps with the first. Report vulnerabilities as [SECURITY.md](SECURITY.md) describes.

## Development

```sh
npm ci
npm run check      # lint, typecheck, tests and build, as CI runs them
npm run openapi    # regenerate openapi.json after changing an operation
```

The tests call the server's request handler directly, without binding a port, and use an in-memory fake of Stripe's API.

## Licence

[AGPL-3.0-only](LICENSE). If you run a modified keystall for others, offer them its source.
