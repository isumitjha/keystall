import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface StripeConfig {
    /** sk_test_… or rk_test_… unless `live`. Read from the environment, never stored. */
    secretKey: string;
    /** whsec_…; without it the webhook endpoint refuses every event. */
    webhookSecret: string | null;
    live: boolean;
    /** Stripe Tax: off (null), or the tax behaviour of every price. */
    tax: "exclusive" | "inclusive" | null;
    /** The custom domain set up for Checkout in Stripe, such as pay.example.com; null if none. */
    checkoutDomain: string | null;
    apiBase: string;
}

export interface S3Config {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    pathStyle: boolean;
}

export interface Config {
    dataDir: string;
    dbPath: string;
    /** Where files stored on disk live; every file path is resolved inside it. */
    filesDir: string;
    baseUrl: string;
    host: string;
    port: number;
    shopName: string;
    /** smtp:// or smtps:// URL; null logs emails instead of sending them (development). */
    smtpUrl: string | null;
    mailFrom: string;
    trustProxy: boolean;
    stripe: StripeConfig | null;
    s3: S3Config | null;
    /** How long a download link in a receipt email works. */
    downloadLinkHours: number;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A setting, or its value read from the file named by NAME_FILE (for container secrets). */
export function secret(env: Env, name: string): string | undefined {
    const file = env[`${name}_FILE`];
    if (file) return readFileSync(file, "utf8").trim();
    return env[name] || undefined;
}

export function dataDir(env: Env): string {
    return resolve(env.KEYSTALL_DATA_DIR || "./data");
}

export function dbPath(env: Env): string {
    return join(dataDir(env), "keystall.db");
}

const yes = (v: string | undefined) => ["1", "true", "yes"].includes((v ?? "").toLowerCase());

function stripeConfig(env: Env): StripeConfig | null {
    const secretKey = secret(env, "KEYSTALL_STRIPE_SECRET_KEY");
    if (secretKey === undefined) return null;
    const live = yes(env.KEYSTALL_STRIPE_LIVE);
    const mode = /^(?:sk|rk)_(test|live)_[A-Za-z0-9]+$/.exec(secretKey)?.[1];
    if (mode === undefined) {
        throw new ConfigError(
            "KEYSTALL_STRIPE_SECRET_KEY must be a Stripe secret or restricted key",
        );
    }
    if (mode === "live" && !live) {
        throw new ConfigError(
            "KEYSTALL_STRIPE_SECRET_KEY is a live key: set KEYSTALL_STRIPE_LIVE=1 to take real payments",
        );
    }
    if (mode === "test" && live) {
        throw new ConfigError("KEYSTALL_STRIPE_LIVE=1 needs a live key, not a test key");
    }
    const webhookSecret = secret(env, "KEYSTALL_STRIPE_WEBHOOK_SECRET") ?? null;
    if (webhookSecret !== null && !webhookSecret.startsWith("whsec_")) {
        throw new ConfigError("KEYSTALL_STRIPE_WEBHOOK_SECRET must start with whsec_");
    }
    const tax = (env.KEYSTALL_STRIPE_TAX ?? "").toLowerCase();
    if (tax !== "" && tax !== "exclusive" && tax !== "inclusive") {
        throw new ConfigError("KEYSTALL_STRIPE_TAX must be exclusive, inclusive or unset");
    }
    const domain = (env.KEYSTALL_STRIPE_CHECKOUT_DOMAIN ?? "").toLowerCase();
    if (
        domain !== "" &&
        !/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)
    ) {
        throw new ConfigError(
            "KEYSTALL_STRIPE_CHECKOUT_DOMAIN must be a host name such as pay.example.com, without https:// or a path",
        );
    }
    return {
        secretKey,
        webhookSecret,
        live,
        tax: tax === "" ? null : tax,
        checkoutDomain: domain === "" ? null : domain,
        apiBase: "https://api.stripe.com",
    };
}

function s3Config(env: Env): S3Config | null {
    const bucket = env.KEYSTALL_S3_BUCKET;
    if (!bucket) return null;
    const accessKeyId = secret(env, "KEYSTALL_S3_ACCESS_KEY_ID");
    const secretAccessKey = secret(env, "KEYSTALL_S3_SECRET_ACCESS_KEY");
    if (!accessKeyId || !secretAccessKey) {
        throw new ConfigError(
            "KEYSTALL_S3_BUCKET is set, so KEYSTALL_S3_ACCESS_KEY_ID and KEYSTALL_S3_SECRET_ACCESS_KEY are needed too",
        );
    }
    const region = env.KEYSTALL_S3_REGION || "us-east-1";
    const custom = env.KEYSTALL_S3_ENDPOINT;
    let endpoint: URL;
    try {
        endpoint = new URL(custom || `https://s3.${region}.amazonaws.com`);
    } catch {
        throw new ConfigError("KEYSTALL_S3_ENDPOINT is not a URL");
    }
    if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
        throw new ConfigError("KEYSTALL_S3_ENDPOINT must be an http or https URL");
    }
    return {
        endpoint: endpoint.origin,
        region,
        bucket,
        accessKeyId,
        secretAccessKey,
        // Custom endpoints (MinIO, R2, Backblaze and others) usually want path-style URLs.
        pathStyle: env.KEYSTALL_S3_PATH_STYLE ? yes(env.KEYSTALL_S3_PATH_STYLE) : Boolean(custom),
    };
}

export function loadConfig(env: Env): Config {
    const raw = (env.KEYSTALL_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`KEYSTALL_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash
    ) {
        throw new ConfigError(
            "KEYSTALL_BASE_URL must be an origin such as https://shop.example.com, without a path",
        );
    }
    const port = Number(env.KEYSTALL_PORT || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new ConfigError("KEYSTALL_PORT must be a port number");
    const smtpUrl = secret(env, "KEYSTALL_SMTP_URL") ?? null;
    if (smtpUrl !== null && !/^smtps?:\/\//.test(smtpUrl)) {
        throw new ConfigError("KEYSTALL_SMTP_URL must start with smtp:// or smtps://");
    }
    const hours = Number(env.KEYSTALL_DOWNLOAD_LINK_HOURS || 72);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 30)
        throw new ConfigError("KEYSTALL_DOWNLOAD_LINK_HOURS must be a whole number from 1 to 720");
    const dir = dataDir(env);
    return {
        dataDir: dir,
        dbPath: dbPath(env),
        filesDir: resolve(env.KEYSTALL_FILES_DIR || join(dir, "files")),
        baseUrl: base.origin,
        host: env.KEYSTALL_HOST || "127.0.0.1",
        port,
        shopName: (env.KEYSTALL_SHOP_NAME || "Shop").slice(0, 80),
        smtpUrl,
        mailFrom: env.KEYSTALL_MAIL_FROM || `keystall <noreply@${base.hostname}>`,
        trustProxy: yes(env.KEYSTALL_TRUST_PROXY),
        stripe: stripeConfig(env),
        s3: s3Config(env),
        downloadLinkHours: hours,
    };
}
