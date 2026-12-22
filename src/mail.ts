import { createTransport, type Transporter } from "nodemailer";
import type { Ctx } from "./core/context.ts";
import type { Db } from "./db.ts";
import { clip, printable } from "./text.ts";

export interface Mail {
    to: string;
    subject: string;
    text: string;
}

export interface Mailer {
    send(mail: Mail): Promise<void>;
}

/** Development mode: prints each email instead of sending it. Links in it work as sent. */
export class LogMailer implements Mailer {
    private readonly log: (line: string) => void;

    constructor(log: (line: string) => void) {
        this.log = log;
    }

    async send(mail: Mail): Promise<void> {
        this.log(`mail (log only) to ${mail.to}: ${mail.subject}\n${mail.text}`);
    }
}

/** Sends through the seller's SMTP server: smtp://user:pass@host:587 (STARTTLS) or smtps://…:465. */
export class SmtpMailer implements Mailer {
    private readonly transport: Transporter;
    private readonly from: string;

    constructor(url: string, from: string) {
        const parsed = new URL(url);
        if (parsed.protocol !== "smtp:" && parsed.protocol !== "smtps:") {
            throw new Error("the SMTP URL must start with smtp:// or smtps://");
        }
        this.transport = createTransport({
            host: decodeURIComponent(parsed.hostname),
            port: Number(parsed.port) || (parsed.protocol === "smtps:" ? 465 : 587),
            secure: parsed.protocol === "smtps:",
            // Plain smtp:// still upgrades with STARTTLS and refuses to send without it.
            requireTLS: parsed.protocol === "smtp:" && parsed.searchParams.get("tls") !== "off",
            ...(parsed.username
                ? {
                      auth: {
                          user: decodeURIComponent(parsed.username),
                          pass: decodeURIComponent(parsed.password),
                      },
                  }
                : {}),
            connectionTimeout: 15_000,
            greetingTimeout: 15_000,
            socketTimeout: 30_000,
        });
        this.from = from;
    }

    async send(mail: Mail): Promise<void> {
        await this.transport.sendMail({
            from: this.from,
            to: mail.to,
            subject: mail.subject,
            text: mail.text,
        });
    }
}

/** Queues an email in the same transaction as the change that causes it. */
export function enqueue(ctx: Ctx, mail: Mail): void {
    const now = ctx.now();
    ctx.db.run(
        `INSERT INTO outbox (to_addr, subject, body, created_at, send_after)
         VALUES ($to, $subject, $body, $now, $now)`,
        {
            to: mail.to,
            // One line: a product name can't add headers to the email.
            subject: clip(printable(mail.subject), 200),
            body: mail.text,
            now,
        },
    );
}

const MAX_ATTEMPTS = 8;

/**
 * Sends what is due in the outbox. A failed email is retried later, backing off from two minutes
 * to several hours, and given up after MAX_ATTEMPTS (kept a week for inspection).
 */
export async function deliver(
    db: Db,
    mailer: Mailer,
    now: () => number,
    log: (line: string) => void,
): Promise<{ sent: number; failed: number }> {
    const due = db.all<{
        id: number;
        to_addr: string;
        subject: string;
        body: string;
        attempts: number;
    }>(
        `SELECT id, to_addr, subject, body, attempts FROM outbox
         WHERE sent_at IS NULL AND attempts < ${MAX_ATTEMPTS} AND send_after <= $now
         ORDER BY id LIMIT 50`,
        { now: now() },
    );
    let sent = 0;
    let failed = 0;
    for (const m of due) {
        try {
            await mailer.send({ to: m.to_addr, subject: m.subject, text: m.body });
            // Nothing is kept once sent: receipts and sign-in emails hold live links.
            db.run("DELETE FROM outbox WHERE id = $id", { id: m.id });
            sent++;
        } catch (err) {
            const attempts = m.attempts + 1;
            const message = clip(printable(err instanceof Error ? err.message : String(err)), 300);
            db.run(
                "UPDATE outbox SET attempts = $a, last_error = $e, send_after = $after WHERE id = $id",
                {
                    id: m.id,
                    a: attempts,
                    e: message,
                    after: now() + 60_000 * 2 ** Math.min(attempts, 8),
                },
            );
            log(`email ${m.id} failed (attempt ${attempts} of ${MAX_ATTEMPTS}): ${message}`);
            failed++;
        }
    }
    db.run(`DELETE FROM outbox WHERE attempts >= ${MAX_ATTEMPTS} AND created_at < $cutoff`, {
        cutoff: now() - 7 * 86_400_000,
    });
    return { sent, failed };
}
