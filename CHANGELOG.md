# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- `KEYSTALL_STRIPE_CHECKOUT_DOMAIN` for a custom Checkout domain set up in Stripe, such as `pay.example.com`. The pages' content security policy lets the buy form lead there as well as to `checkout.stripe.com`. If Stripe sends a buyer to a domain the pages don't allow, the product page says so and the log names the setting, instead of the browser blocking the redirect silently.
- Gumroad's `PUT /v2/licenses/enable`, `disable` and `decrement_uses_count`, for the seller's own servers, with one of the seller's API tokens as the access token. They answer like `verify`; enabling leaves a refund or chargeback in force, and uses never go below 0.
- `GET /api/orders.csv`, linked from the seller's orders page: every order as CSV for bookkeeping, optionally for one payment status, with amounts written exactly in the currency's main unit. Cells that start like a formula are quoted, and each export is audited.

## [0.1.0]

### Added

- Products with variants: one-time and subscription prices, pay what you want with a minimum, activation limits, licence lengths and download limits per variant. Discount codes by percent or amount, for one product or all, with expiry dates and use limits.
- Payments through Stripe Checkout on the seller's own Stripe account, in test mode unless live mode is turned on with a live key. Optional Stripe Tax. Free orders (a 100% code, or pay what you want from zero) are fulfilled without Stripe.
- Fulfilment from Stripe webhooks: each event's object is read back from Stripe and applied once, whatever order the events arrive in. Refunds, disputes, renewals, failed renewals and cancellations are followed. The thank-you page confirms a payment itself if the webhook is late.
- Licence keys in a configurable format, with activation limits and instance IDs. Endpoints with Lemon Squeezy's licence API shapes (`/v1/licenses/activate`, `validate`, `deactivate`) and Gumroad's (`/v2/licenses/verify`).
- Downloads from disk or S3-compatible storage through signed, expiring links, with a download limit per order. Receipts through your SMTP server, or printed to the log without one.
- A buyer's page, reached by an emailed sign-in link, with keys, fresh download links and a button to free a seat.
- A storefront and product pages, light and dark, phone-friendly, with no scripts; a buy button to paste into any website.
- Seller pages for orders, products, prices, files, licence keys, discount codes, the audit log and API tokens. Seller sign-in with a password and a TOTP code.
- A JSON API described in `openapi.json`, built from the same table of operations that the pages, the `keystall` CLI and the MCP server use. Every change can run as a dry run. The MCP server is read-only unless started with `--allow-changes`.
- `keystall import lemonsqueezy` (products, variants, customers, orders, licence keys and their activations, from the API) and `keystall import gumroad` (products and sales with their keys, from the API or the sales CSV export). Dry runs unless `--yes`. Running them again adds what is new and applies later refunds, chargebacks, disabled keys and expiry dates to what was imported before, listing each change.
- `keystall backup` and `keystall restore`, a health endpoint, a Dockerfile and a compose example.

### Security

- Card details never reach the server: buyers pay on Stripe's hosted Checkout page. Stripe keys come only from the environment (or a file named there) and are never stored or printed.
- Webhooks are accepted only with a valid `Stripe-Signature` (HMAC-SHA256 over the raw body, compared in constant time, at most five minutes old) and only in the shop's own mode (test or live).
- Prices are worked out on the server from the catalog; unknown checkout fields are refused.
- A full refund or an open or lost chargeback disables the order's keys and downloads; a won dispute restores them; keys a seller disabled stay disabled. With several disputes on one order, the worst one counts.
- Once the shop takes live payments, orders paid in Stripe's test mode give no access.
- An unpaid checkout holds a limited discount code only while its Checkout Session is open (one hour).
- Rate limits on licence calls (per address, per /64 for IPv6, and per key), downloads, checkouts, sign-ins and sign-in emails.
- CSRF tokens on every form, `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax, a Content-Security-Policy that allows no scripts, and links built from the configured address, never the Host header.
- Passwords are hashed with scrypt; each TOTP code works once; sessions, API tokens and sign-in links are stored only as hashes. The database and backups are readable by their owner only.
- Download files must be regular files inside the files directory; symbolic links are refused when a file is added and when it is downloaded.
- The importers request only fixed paths on Lemon Squeezy's and Gumroad's API origins, refuse redirects, never follow links found in the data, and never store or print the API key.
