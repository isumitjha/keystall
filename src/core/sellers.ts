import {
    checkPassword,
    checkTotp,
    dummyHash,
    hashPassword,
    newSecret,
    newTotpSecret,
    otpauthUri,
} from "../auth.ts";
import { ApiError, conflict, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
import {
    actor,
    audit,
    type Ctx,
    email,
    iso,
    line,
    type P,
    type SellerRow,
    type Viewer,
} from "./context.ts";

// Sellers sign in with a password and a code from an authenticator app (TOTP). Accounts are
// made on the server with the CLI, which prints the password and the TOTP secret once.

export function sellerById(ctx: Ctx, id: number): SellerRow | null {
    return ctx.db.get<SellerRow>("SELECT * FROM sellers WHERE id = $id", { id }) ?? null;
}

function credentials(ctx: Ctx, address: string) {
    const password = newSecret(18);
    const totp = newTotpSecret();
    return {
        email: address,
        password,
        totpSecret: totp,
        otpauth: otpauthUri(totp, address, ctx.shop.name),
        hash: hashPassword(password),
    };
}

export function createSeller(ctx: Ctx, v: Viewer, p: P) {
    const address = email(p.email);
    if (ctx.db.get("SELECT 1 FROM sellers WHERE email = $e", { e: address }))
        throw conflict("that seller exists already; use reset-seller for new credentials");
    const c = credentials(ctx, address);
    ctx.db.run(
        "INSERT INTO sellers (email, password_hash, totp_secret, created_at) VALUES ($e, $h, $t, $now)",
        { e: address, h: c.hash, t: c.totpSecret, now: ctx.now() },
    );
    audit(ctx, actor(v), "seller.create", address);
    return { email: c.email, password: c.password, totpSecret: c.totpSecret, otpauth: c.otpauth };
}

/** New password and TOTP secret; every session and API token of the seller stops working. */
export function resetSeller(ctx: Ctx, v: Viewer, p: P) {
    const address = email(p.email);
    const row = ctx.db.get<SellerRow>("SELECT * FROM sellers WHERE email = $e", { e: address });
    if (row === undefined) throw notFound("no such seller");
    const c = credentials(ctx, address);
    ctx.db.run(
        "UPDATE sellers SET password_hash = $h, totp_secret = $t, totp_last_step = 0 WHERE id = $id",
        { h: c.hash, t: c.totpSecret, id: row.id },
    );
    ctx.db.run("DELETE FROM sessions WHERE seller_id = $id", { id: row.id });
    ctx.db.run("DELETE FROM api_tokens WHERE seller_id = $id", { id: row.id });
    audit(ctx, actor(v), "seller.reset", address);
    return { email: c.email, password: c.password, totpSecret: c.totpSecret, otpauth: c.otpauth };
}

const WRONG = "wrong email, password or code";

/**
 * Checks a sign-in. Limited per address and per IP; the same answer, after the same amount of
 * work, whichever part was wrong; each TOTP code works only once.
 */
export function signIn(
    ctx: Ctx,
    ip: string,
    address: string,
    password: string,
    code: string,
): number {
    ctx.limiter.take("loginIp", ipKey(ip));
    const normal = address.trim().toLowerCase();
    ctx.limiter.take("loginEmail", normal);
    const row = ctx.db.get<SellerRow>("SELECT * FROM sellers WHERE email = $e", { e: normal });
    const passwordOk = checkPassword(password.slice(0, 1000), row?.password_hash ?? dummyHash());
    const step =
        row === undefined
            ? null
            : checkTotp(row.totp_secret, code.trim(), ctx.now(), row.totp_last_step);
    if (row === undefined || !passwordOk || step === null) {
        audit(ctx, `ip:${ip}`, "seller.signin_failed", normal.slice(0, 254));
        throw new ApiError(401, WRONG);
    }
    // Only one sign-in can use a step, even if two arrive at once.
    const used = ctx.db.run(
        "UPDATE sellers SET totp_last_step = $s WHERE id = $id AND totp_last_step < $s",
        { s: step, id: row.id },
    );
    if (used.changes !== 1) throw new ApiError(401, WRONG);
    audit(ctx, `seller:${row.email}`, "seller.signin", "", { ip });
    return row.id;
}

// --- API tokens and the audit log ------------------------------------------------------------

export function listApiTokens(ctx: Ctx, _v: Viewer, _p: P) {
    const rows = ctx.db.all<{
        id: number;
        label: string;
        email: string;
        created_at: number;
        last_used_at: number | null;
    }>(
        `SELECT t.id, t.label, s.email, t.created_at, t.last_used_at FROM api_tokens t
         JOIN sellers s ON s.id = t.seller_id ORDER BY t.id`,
    );
    return {
        tokens: rows.map((t) => ({
            id: t.id,
            label: t.label,
            owner: t.email,
            createdAt: iso(t.created_at),
            lastUsedAt: iso(t.last_used_at),
        })),
    };
}

export function createApiToken(ctx: Ctx, v: Viewer, p: P) {
    const label = line(p.label, "label", 1, 80);
    let sellerId = v.seller?.id ?? null;
    if (sellerId === null) {
        const owner = ctx.db.get<{ id: number }>("SELECT id FROM sellers WHERE email = $e", {
            e: email(p.email),
        });
        if (owner === undefined) throw notFound("no such seller; create one with create-seller");
        sellerId = owner.id;
    }
    const { id, token } = ctx.auth.createApiToken(sellerId, label);
    audit(ctx, actor(v), "token.create", label);
    return { id, label, token };
}

export function revokeApiToken(ctx: Ctx, v: Viewer, p: P) {
    const r = ctx.db.run("DELETE FROM api_tokens WHERE id = $id", { id: Number(p.token) });
    if (r.changes === 0) throw notFound("no such token");
    audit(ctx, actor(v), "token.revoke", String(p.token));
    return { removed: Number(p.token) };
}

export function listAudit(ctx: Ctx, _v: Viewer, p: P) {
    const rows = ctx.db.all<{
        id: number;
        at: number;
        actor: string;
        action: string;
        subject: string;
        detail: string;
    }>(
        `SELECT * FROM audit WHERE ($action IS NULL OR action LIKE $action || '%')
         ORDER BY id DESC LIMIT $limit OFFSET $offset`,
        {
            action: (p.action as string | undefined) ?? null,
            limit: (p.limit as number | undefined) ?? 100,
            offset: (p.offset as number | undefined) ?? 0,
        },
    );
    return {
        entries: rows.map((r) => ({
            id: r.id,
            at: iso(r.at),
            actor: r.actor,
            action: r.action,
            subject: r.subject,
            detail: r.detail,
        })),
    };
}
