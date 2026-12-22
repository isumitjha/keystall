import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";

export const SESSION_MS = 12 * 3_600_000;
export const CUSTOMER_SESSION_MS = 24 * 3_600_000;
export const MAGIC_LINK_MS = 30 * 60_000;

export function newSecret(bytes = 32): string {
    return randomBytes(bytes).toString("base64url");
}

export function sha256(text: string): string {
    return createHash("sha256").update(text).digest("base64url");
}

export function sameText(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

/** A path on this server, never another site: "/x" yes; "//evil.example", "/\\evil" or "x" no. */
export function localPath(next: string | null | undefined, fallback: string): string {
    if (typeof next !== "string" || !/^\/(?![/\\])[\x21-\x7e]*$/.test(next)) return fallback;
    return next;
}

// --- passwords ------------------------------------------------------------------------------

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** scrypt with a random salt, stored as scrypt$N$r$p$salt$hash. */
export function hashPassword(password: string): string {
    const salt = randomBytes(16);
    const key = scryptSync(password.normalize("NFKC"), salt, 32, SCRYPT);
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export function checkPassword(password: string, stored: string): boolean {
    const parts = stored.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const [N, r, p] = parts.slice(1, 4).map(Number) as [number, number, number];
    if (![N, r, p].every((n) => Number.isSafeInteger(n) && n > 0) || N > 1 << 20) return false;
    const salt = Buffer.from(parts[4] as string, "base64url");
    const expected = Buffer.from(parts[5] as string, "base64url");
    const key = scryptSync(password.normalize("NFKC"), salt, expected.length, {
        N,
        r,
        p,
        maxmem: 256 * N * r,
    });
    return key.length === expected.length && timingSafeEqual(key, expected);
}

let dummy: string | null = null;
/** Checked against when the email is unknown, so a wrong address takes as long as a wrong password. */
export function dummyHash(): string {
    dummy ??= hashPassword(newSecret());
    return dummy;
}

// --- TOTP (RFC 6238: SHA-1, 30-second steps, 6 digits) ---------------------------------------

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Buffer): string {
    let bits = 0;
    let value = 0;
    let out = "";
    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += BASE32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
    return out;
}

export function base32Decode(text: string): Buffer {
    const clean = text.toUpperCase().replace(/[\s=-]/g, "");
    const out: number[] = [];
    let bits = 0;
    let value = 0;
    for (const c of clean) {
        const i = BASE32.indexOf(c);
        if (i < 0) throw new Error("not base32");
        value = (value << 5) | i;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(out);
}

export function hotp(key: Buffer, counter: number, digits = 6): string {
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(counter));
    const mac = createHmac("sha1", key).update(msg).digest();
    const offset = (mac[mac.length - 1] as number) & 15;
    const code = mac.readUInt32BE(offset) & 0x7fffffff;
    return String(code % 10 ** digits).padStart(digits, "0");
}

export const totpStep = (nowMs: number) => Math.floor(nowMs / 1000 / 30);

export function newTotpSecret(): string {
    return base32Encode(randomBytes(20));
}

/**
 * The step a code is valid for (one step of clock drift either way), if it is newer than
 * `lastStep`; null otherwise. Accepting only newer steps makes every code single-use.
 */
export function checkTotp(secret: string, code: string, nowMs: number, lastStep: number) {
    if (!/^\d{6}$/.test(code)) return null;
    const key = base32Decode(secret);
    const now = totpStep(nowMs);
    for (const step of [now - 1, now, now + 1]) {
        if (step > lastStep && sameText(hotp(key, step), code)) return step;
    }
    return null;
}

export function otpauthUri(secret: string, account: string, issuer: string): string {
    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
    return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

/**
 * Seller sessions, API tokens, customer magic links and sessions, and signed values. Every
 * secret token is stored only as a SHA-256 hash.
 */
export class Auth {
    private readonly db: Db;
    private readonly key: string;
    private readonly now: () => number;

    constructor(db: Db, now: () => number) {
        this.db = db;
        this.key = db.meta("secret") as string;
        this.now = now;
    }

    sign(purpose: string, data: string): string {
        return createHmac("sha256", this.key).update(`${purpose}\u0000${data}`).digest("base64url");
    }

    checkSigned(purpose: string, data: string, mac: string | null | undefined): boolean {
        return typeof mac === "string" && sameText(mac, this.sign(purpose, data));
    }

    createSession(sellerId: number): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM sessions WHERE expires_at <= $now", { now });
        this.db.run(
            "INSERT INTO sessions (token_hash, seller_id, created_at, expires_at) VALUES ($h, $s, $now, $exp)",
            { h: sha256(token), s: sellerId, now, exp: now + SESSION_MS },
        );
        return token;
    }

    sessionSeller(token: string | undefined): number | null {
        if (token === undefined || token.length > 200) return null;
        const row = this.db.get<{ seller_id: number }>(
            "SELECT seller_id FROM sessions WHERE token_hash = $h AND expires_at > $now",
            { h: sha256(token), now: this.now() },
        );
        return row?.seller_id ?? null;
    }

    endSession(token: string | undefined): void {
        if (token !== undefined)
            this.db.run("DELETE FROM sessions WHERE token_hash = $h", { h: sha256(token) });
    }

    createApiToken(sellerId: number, label: string): { id: number; token: string } {
        const token = `ks_${newSecret()}`;
        const { id } = this.db.run(
            "INSERT INTO api_tokens (seller_id, token_hash, label, created_at) VALUES ($s, $h, $l, $now)",
            { s: sellerId, h: sha256(token), l: label, now: this.now() },
        );
        return { id, token };
    }

    apiTokenSeller(token: string): number | null {
        if (!token.startsWith("ks_") || token.length > 200) return null;
        const h = sha256(token);
        const row = this.db.get<{ seller_id: number }>(
            "SELECT seller_id FROM api_tokens WHERE token_hash = $h",
            { h },
        );
        if (row === undefined) return null;
        this.db.run("UPDATE api_tokens SET last_used_at = $now WHERE token_hash = $h", {
            h,
            now: this.now(),
        });
        return row.seller_id;
    }

    createMagicLink(email: string): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM magic_links WHERE expires_at <= $now", { now });
        this.db.run(
            "INSERT INTO magic_links (token_hash, email, created_at, expires_at) VALUES ($h, $e, $now, $exp)",
            { h: sha256(token), e: email, now, exp: now + MAGIC_LINK_MS },
        );
        return token;
    }

    /** Whether a magic link can still be used, without using it. */
    peekMagicLink(token: string): boolean {
        return (
            this.db.get(
                "SELECT 1 FROM magic_links WHERE token_hash = $h AND used_at IS NULL AND expires_at > $now",
                { h: sha256(token), now: this.now() },
            ) !== undefined
        );
    }

    /** Uses a magic link once, before it expires; other unused links for the address go too. */
    consumeMagicLink(token: string): string | null {
        return this.db.tx(() => {
            const now = this.now();
            const h = sha256(token);
            const used = this.db.run(
                "UPDATE magic_links SET used_at = $now WHERE token_hash = $h AND used_at IS NULL AND expires_at > $now",
                { h, now },
            );
            if (used.changes !== 1) return null;
            const { email } = this.db.get<{ email: string }>(
                "SELECT email FROM magic_links WHERE token_hash = $h",
                { h },
            ) as { email: string };
            this.db.run(
                "UPDATE magic_links SET used_at = $now WHERE email = $e AND used_at IS NULL",
                { now, e: email },
            );
            return email;
        });
    }

    createCustomerSession(email: string): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM customer_sessions WHERE expires_at <= $now", { now });
        this.db.run(
            "INSERT INTO customer_sessions (token_hash, email, created_at, expires_at) VALUES ($h, $e, $now, $exp)",
            { h: sha256(token), e: email, now, exp: now + CUSTOMER_SESSION_MS },
        );
        return token;
    }

    customerEmail(token: string | undefined): string | null {
        if (token === undefined || token.length > 200) return null;
        return (
            this.db.get<{ email: string }>(
                "SELECT email FROM customer_sessions WHERE token_hash = $h AND expires_at > $now",
                { h: sha256(token), now: this.now() },
            )?.email ?? null
        );
    }

    endCustomerSession(token: string | undefined): void {
        if (token !== undefined)
            this.db.run("DELETE FROM customer_sessions WHERE token_hash = $h", {
                h: sha256(token),
            });
    }
}
