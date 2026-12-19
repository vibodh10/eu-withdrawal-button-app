import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import net from "node:net";
import vm from "node:vm";
import test from "node:test";
import nodemailer from "nodemailer";
import { smtpSettingsPatch, smtpSnapshot, readSmtpPassword } from "../src/lib/smtpSettings.js";

process.env.RESEND_API_KEY ||= "offline-test";
process.env.APP_URL ||= "https://app.example.invalid";
process.env.SHOPIFY_API_KEY ||= "local-test";
process.env.SHOPIFY_API_SECRET ||= "local-test";
const { verifyMerchantSmtp, sendCustomerConfirmation } = await import("../src/lib/merchantEmail.js");
const { adminRouter } = await import("../src/routes/admin.js");
const { prisma } = await import("../src/lib/db.js");

const secret = randomBytes(24).toString("hex");
const address = "93.184.216.34";
const lookup = async () => [{ address, family: 4 }];
const config = {
    smtpEnabled: true, smtpHost: "smtp.example.invalid", smtpPort: 587, smtpSecure: false,
    smtpUsername: "sender@example.invalid", smtpFromEmail: "sender@example.invalid",
    smtpFromName: "Store",
};
const initial = {
    id: "smtp-test", shopDomain: "smtp-test.myshopify.com", authVersion: 3,
    plan: "PRO", currentSubscriptionStatus: "ACTIVE", billingSyncedAt: new Date(),
    smtpEnabled: false, smtpSecure: false, smtpPort: null, smtpHost: null,
    smtpUsername: null, smtpPasswordEncrypted: null, smtpVerifiedAt: null,
    smtpFromName: null, smtpFromEmail: null, emailDeliveryMethod: "SMTP",
    brandingName: "Merchant", uninstalledAt: null, locale: "en", enabledLanguages: '["en","de"]',
};

function fixture(changes = {}) {
    const patch = smtpSettingsPatch(initial, { ...config, ...changes, smtpPassword: secret });
    return { ...initial, ...patch, smtpVerifiedAt: new Date() };
}

function setup(t) {
    const previous = process.env.EMAIL_DELIVERY_ENABLED;
    t.after(() => {
        if (previous === undefined) delete process.env.EMAIL_DELIVERY_ENABLED;
        else process.env.EMAIL_DELIVERY_ENABLED = previous;
    });
    const saved = process.env.SMTP_ENCRYPTION_KEY;
    process.env.SMTP_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    t.after(() => {
        if (saved === undefined) delete process.env.SMTP_ENCRYPTION_KEY;
        else process.env.SMTP_ENCRYPTION_KEY = saved;
    });
}

function stub(t, target, name, implementation) {
    // Prisma exposes delegate methods through a proxy without descriptors.
    const original = target[name];
    const fn = t.mock.fn(implementation);
    target[name] = fn;
    t.after(() => { target[name] = original; });
    assert.equal(target[name] === fn, true, "mock must be installed before the handler runs");
    return fn;
}

async function route(path, shop, body, method = "patch") {
    const layer = adminRouter.stack.find(item => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer);
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
    };
    await layer.route.stack[0].handle({ shop, body }, res);
    assert.ok(!JSON.stringify(res.body).includes(secret));
    assert.ok(!JSON.stringify(res.body).includes("smtpPasswordEncrypted"));
    return res;
}

function delivery(t, shop, smtpTransportOptions) {
    process.env.EMAIL_DELIVERY_ENABLED = "true";
    const decisions = [];
    const statusWrites = [];
    const protection = {
        acquireEmail: async () => "fixture",
        release: async () => {},
        recordEmailDecision: async item => decisions.push(item),
    };
    const result = sendCustomerConfirmation({
        shop, to: "recipient@example.invalid", subject: "Fixture", html: "<p>Fixture</p>",
        withdrawalRequestId: "offline-test",
    }, {
        smtpTransportOptions, protection,
        database: { shop: { updateMany: async args => { statusWrites.push(args); return { count: 1 }; } } },
        gl6Sender: () => assert.fail("Unexpected alternate delivery provider"),
    });
    return { result, decisions, statusWrites };
}

for (const path of ["/settings", "/smtp"]) {
    test(path + " rejects credential reuse on every connection field, including while disabled", async t => {
        setup(t);
        const shop = fixture();
        const update = stub(t, prisma.shop, "update", async () => { throw new Error("unexpected write"); });
        for (const change of [
            { smtpHost: "other.example.invalid" }, { smtpPort: 465, smtpSecure: true },
            { smtpSecure: true }, { smtpUsername: "another" }, { smtpHost: null },
        ]) {
            for (const smtpEnabled of [false, true]) {
                for (const smtpPassword of ["", null, undefined]) {
                    const res = await route(path, shop, { ...change, smtpEnabled, smtpPassword });
                    assert.equal(res.statusCode, 400);
                    assert.match(res.body.error, /[Rr]e-enter/);
                }
            }
        }
        assert.equal(update.mock.callCount(), 0);
    });

    test(path + " atomically replaces credentials and clears verification when the host changes", async t => {
        setup(t);
        const shop = fixture();
        let saved;
        stub(t, prisma.shop, "update", async ({ data, where }) => {
            assert.deepEqual(where, smtpSnapshot(shop));
            saved = { ...shop, ...data };
            return saved;
        });
        const res = await route(path, shop, {
            ...config, smtpHost: "new.example.invalid", smtpPassword: secret + "new",
        });
        assert.equal(res.statusCode, 200);
        const publicShop = res.body.settings || res.body.shop;
        assert.equal(publicShop.smtpHasPassword, true);
        assert.equal(publicShop.smtpRequiresPassword, false);
        assert.equal(publicShop.smtpVerifiedAt, null);
        assert.ok(saved.smtpPasswordEncrypted !== shop.smtpPasswordEncrypted);
        assert.ok(!JSON.stringify(res.body).includes(saved.smtpPasswordEncrypted));
        assert.ok(readSmtpPassword(saved) === secret + "new");
        assert.equal(saved.brandingName, "Merchant");
        assert.equal(saved.emailDeliveryMethod, "SMTP");
    });

    test(path + " rejects stale writes instead of mixing two editors' settings", async t => {
        setup(t);
        const shop = fixture();
        stub(t, prisma.shop, "update", async ({ where }) => {
            assert.deepEqual(where, smtpSnapshot(shop));
            throw Object.assign(new Error(secret), { code: "P2025" });
        });
        const res = await route(path, shop, { smtpFromName: "New label" });
        assert.equal(res.statusCode, 409);
    });

    test(path + " preserves legacy settings and offers password recovery without using the old value", async t => {
        setup(t);
        const legacy = { ...fixture(), smtpPasswordEncrypted: "legacy.salt.ciphertext" };
        const writes = [];
        stub(t, prisma.shop, "update", async ({ data }) => {
            writes.push(data);
            return { ...legacy, ...data };
        });
        const res = await route(path, legacy, { ...config, smtpPassword: "" });
        assert.equal(res.statusCode, 200);
        const publicShop = res.body.settings || res.body.shop;
        assert.equal(publicShop.smtpHasPassword, true);
        assert.equal(publicShop.smtpRequiresPassword, true);
        assert.equal(publicShop.smtpVerifiedAt, null);
        assert.ok(writes.every(data => !Object.hasOwn(data, "smtpPasswordEncrypted")));
        const retry = await route(path, legacy, { ...config, smtpPassword: secret });
        assert.equal(retry.statusCode, 200);
        assert.ok(readSmtpPassword({ ...legacy, ...writes.at(-1) }) === secret);
    });
}

test("a partial update cannot bind a new password to an unconfirmed server", t => {
    setup(t);
    for (const missing of ["smtpHost", "smtpPort", "smtpUsername", "smtpSecure"]) {
        const body = { ...config, smtpPassword: secret };
        delete body[missing];
        assert.throws(() => smtpSettingsPatch(fixture(), body), /Re-enter/);
    }
});

test("unchanged identity, DNS case, a final dot and sender-only edits retain the bound password", t => {
    setup(t);
    const shop = fixture();
    assert.deepEqual(smtpSettingsPatch(shop, {
        ...config, smtpHost: "  SMTP.EXAMPLE.INVALID. ", smtpPort: "587", smtpPassword: "",
    }), {});
    const patch = smtpSettingsPatch(shop, { smtpFromName: "New name" });
    assert.deepEqual(patch, { smtpFromName: "New name", smtpVerifiedAt: null, smtpLastError: null });
    const disabled = { ...shop, ...smtpSettingsPatch(shop, { smtpEnabled: false }) };
    const enabled = { ...disabled, ...smtpSettingsPatch(disabled, { smtpEnabled: true }) };
    assert.ok(readSmtpPassword(enabled) === secret);
    assert.equal(enabled.smtpVerifiedAt, null);
});

test("unrelated merchant settings still save with an old insecure SMTP configuration", async t => {
    setup(t);
    const shop = { ...fixture(), smtpPort: 465, smtpSecure: false, smtpPasswordEncrypted: "old" };
    let data;
    stub(t, prisma.shop, "update", async input => {
        data = input.data;
        return { ...shop, ...data };
    });
    const res = await route("/settings", shop, { brandingName: "Updated" });
    assert.equal(res.statusCode, 200);
    assert.equal(data.brandingName, "Updated");
    assert.ok(!Object.keys(data).some(key => key.startsWith("smtp") || key === "emailDeliveryMethod"));
});

test("malformed connection values and insecure port 465 are rejected when saving fresh credentials", t => {
    setup(t);
    for (const change of [
        { smtpSecure: "false" }, { smtpPort: 465 }, { smtpSecure: null },
        { smtpPort: "587abc" }, { smtpPort: [587] }, { smtpPort: 25 },
        { smtpHost: "bad.host/path" }, { smtpHost: "" }, { smtpUsername: "" },
        { smtpPassword: {} }, { smtpFromEmail: "" },
    ]) assert.throws(() => smtpSettingsPatch(initial, { ...config, smtpPassword: secret, ...change }));
});

test("the authenticated envelope refuses credential substitution across tenants, servers and usernames", async t => {
    setup(t);
    const shop = fixture({ smtpSecure: true });
    let calls = 0;
    for (const change of [
        { id: "other" }, { smtpHost: "other.example.invalid" },
        { smtpPort: 465 }, { smtpSecure: false }, { smtpUsername: "Sender@example.invalid" },
        { smtpPasswordEncrypted: shop.smtpPasswordEncrypted.slice(3) },
        { smtpPasswordEncrypted: shop.smtpPasswordEncrypted.replace(/^v2\../, "v2.!") },
    ]) {
        const altered = { ...shop, ...change };
        const options = { lookup, transportFactory: () => { calls++; throw new Error("unexpected"); } };
        await assert.rejects(verifyMerchantSmtp(altered, options), { code: "SMTP_PASSWORD_REQUIRED" });
        const { result } = delivery(t, altered, options);
        await assert.rejects(result, { code: "SMTP_PASSWORD_REQUIRED" });
    }
    assert.equal(calls, 0);
});

test("unbound legacy credentials and wrong encryption keys fail closed with recovery instructions", async t => {
    setup(t);
    const shop = fixture();
    process.env.SMTP_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    for (const item of [shop, { ...shop, smtpPasswordEncrypted: "old.iv.value" }]) {
        const options = { lookup, transportFactory: () => assert.fail("no transport") };
        await assert.rejects(verifyMerchantSmtp(item, options), /Re-enter/);
        await assert.rejects(delivery(t, item, options).result, /Re-enter/);
    }
});

for (const [smtpPort, smtpSecure] of [[465, true], [587, false], [587, true]]) {
    test("verify and send enforce TLS and the configured certificate identity on " + smtpPort +
        (smtpSecure ? " implicit TLS" : " STARTTLS"), async t => {
        setup(t);
        const shop = fixture({ smtpPort, smtpSecure });
        const captured = [];
        let closes = 0;
        const options = {
            lookup, transportFactory: opts => {
                captured.push(opts);
                return {
                    verify: async () => true,
                    sendMail: async () => ({ messageId: "mock" }),
                    close: () => { closes++; },
                };
            },
        };
        assert.equal(await verifyMerchantSmtp(shop, options), true);
        const { result, decisions } = delivery(t, shop, options);
        assert.equal((await result).messageId, "mock");
        assert.deepEqual(decisions.map(d => d.status), ["IN_PROGRESS", "SENT"]);
        assert.equal(closes, 2);
        assert.equal(captured.length, 2);
        for (const opts of captured) {
            assert.equal(opts.host, address);
            assert.equal(opts.port, smtpPort);
            assert.equal(opts.secure, smtpSecure);
            assert.equal(opts.requireTLS, !smtpSecure);
            assert.equal(opts.ignoreTLS, false);
            assert.equal(opts.opportunisticTLS, false);
            assert.equal(opts.forceAuth, true);
            assert.equal(opts.tls.servername, config.smtpHost);
            assert.equal(opts.tls.minVersion, "TLSv1.2");
            assert.equal(opts.tls.rejectUnauthorized, true);
            assert.ok(opts.auth.pass === secret);
            assert.equal(opts.auth.user, config.smtpUsername);
            const check = opts.tls.checkServerIdentity;
            assert.equal(check(address, { subjectaltname: "DNS:" + config.smtpHost }), undefined);
            assert.ok(check(address, { subjectaltname: "IP Address:" + address }) instanceof Error);
            assert.ok(check(address, { subjectaltname: "DNS:other.example.invalid" }) instanceof Error);
        }
    });
}

test("IP literals require a matching certificate IP SAN and never use DNS", async t => {
    setup(t);
    let options;
    await verifyMerchantSmtp(fixture({ smtpHost: address }), {
        lookup: () => assert.fail("no DNS for IP"),
        transportFactory: opts => { options = opts; return { verify: async () => true }; },
    });
    assert.equal(options.tls.servername, undefined);
    assert.equal(options.tls.checkServerIdentity("localhost", { subjectaltname: "IP Address:" + address }), undefined);
    assert.ok(options.tls.checkServerIdentity(address, { subjectaltname: "DNS:localhost" }) instanceof Error);
});

test("both transport paths reject disallowed ports, private IPs and mixed DNS answers", async t => {
    setup(t);
    let calls = 0;
    const options = {
        lookup: async () => [{ address }, { address: "127.0.0.1" }],
        transportFactory: () => { calls++; throw new Error("unexpected transport"); },
    };
    for (const shop of [fixture(), fixture({ smtpHost: "10.2.3.4" }),
        { ...fixture(), smtpPort: 25 }, { ...fixture(), smtpPort: 465 }]) {
        await assert.rejects(verifyMerchantSmtp(shop, options), e => e.name === "SmtpSecurityError");
        await assert.rejects(delivery(t, shop, options).result, e => e.name === "SmtpSecurityError");
    }
    assert.equal(calls, 0);
});

test("private DNS results are rejected before even resolving the password", async t => {
    setup(t);
    let reads = 0;
    await assert.rejects(verifyMerchantSmtp(fixture(), {
        lookup: async () => [{ address: "169.254.169.254" }],
        passwordResolver: () => { reads++; return secret; },
        transportFactory: () => assert.fail("no transport"),
    }), { code: "SMTP_DESTINATION_REJECTED" });
    assert.equal(reads, 0);
});

test("a settings change during DNS cannot mix identities in an in-flight transport", async t => {
    setup(t);
    const shop = fixture();
    let called = false;
    await verifyMerchantSmtp(shop, {
        lookup: async host => {
            assert.equal(host, config.smtpHost);
            Object.assign(shop, fixture({ smtpHost: "changed.example.invalid", smtpUsername: "changed" }));
            return [{ address }];
        },
        transportFactory: options => {
            called = true;
            assert.equal(options.tls.servername, config.smtpHost);
            assert.equal(options.auth.user, config.smtpUsername);
            assert.equal(options.host, address);
            return { verify: async () => true };
        },
    });
    assert.ok(called);
});

test("unverified SMTP and failed TLS never send through a fallback provider or expose replies", async t => {
    setup(t);
    const shop = fixture();
    let transports = 0;
    const options = {
        lookup, transportFactory: () => {
            transports++;
            return { sendMail: async () => { throw new Error("provider echoed " + secret); } };
        },
    };
    const pending = delivery(t, { ...shop, smtpVerifiedAt: null }, options);
    await assert.rejects(pending.result, { code: "SMTP_NOT_VERIFIED" });
    assert.equal(transports, 0);
    const { result, decisions } = delivery(t, shop, options);
    await assert.rejects(result, e => e.code === "SMTP_DELIVERY_FAILED" && !e.message.includes(secret));
    assert.equal(transports, 1);
    assert.deepEqual(decisions.map(d => d.status), ["IN_PROGRESS", "FAILED"]);
    assert.ok(!JSON.stringify(decisions).includes(secret));
});

for (const code of ["EAUTH", "ETLS", "ESOCKET"]) {
    test(code + " gives safe recovery guidance only for the tested settings", async t => {
        setup(t);
        const shop = fixture();
        const { result, statusWrites } = delivery(t, shop, {
            lookup, transportFactory: () => ({
                sendMail: async () => { throw Object.assign(new Error(secret), { code }); },
            }),
        });
        await assert.rejects(result, { code: "SMTP_DELIVERY_FAILED" });
        assert.equal(statusWrites.length, 1);
        assert.deepEqual(statusWrites[0].where, { ...smtpSnapshot(shop), emailDeliveryMethod: "SMTP" });
        const data = statusWrites[0].data;
        assert.ok(!JSON.stringify(data).includes(secret));
        assert.match(data.smtpLastError, /test the connection/i);
        assert.equal(data.smtpVerifiedAt, code === "ESOCKET" ? undefined : null);
    });
}

for (const failure of [false, true]) {
    test("verification " + (failure ? "failure" : "success") + " cannot update a newer configuration", async t => {
        setup(t);
        const shop = fixture({ smtpHost: address });
        stub(t, prisma.shop, "findUnique", async () => shop);
        const updated = stub(t, prisma.shop, "updateMany", async ({ where, data }) => {
            assert.deepEqual(where, smtpSnapshot(shop));
            assert.ok(!JSON.stringify(data).includes(secret));
            return { count: 0 };
        });
        stub(t, nodemailer, "createTransport", () => ({
            verify: async () => {
                if (failure) throw new Error("server echoed " + secret);
                return true;
            },
        }));
        const res = await route("/smtp/test", shop, {}, "post");
        assert.equal(res.statusCode, 409);
        assert.equal(updated.mock.callCount(), 1);
    });
}

test("Settings discards typed passwords on identity edits and keeps them out of the hidden save-bar input", async () => {
    const source = await readFile(new URL("../web/src/pages/SettingsPage.jsx", import.meta.url), "utf8");
    const context = { clearError() {}, setForm(update) { context.form = update(context.form); } };
    vm.runInNewContext(
        source.slice(source.indexOf("function normaliseForm"), source.indexOf("function statusLabel")) +
        source.slice(source.indexOf("function updateSmtpField"), source.indexOf("function updateEnabledLanguages")) +
        "\nthis.update = updateSmtpField; this.normalize = normaliseForm;", context
    );
    for (const [field, value] of Object.entries({
        smtpHost: "changed.example.invalid", smtpPort: "465", smtpSecure: true, smtpUsername: "other",
    })) {
        context.form = { ...config, smtpPort: "587", smtpPassword: secret };
        assert.ok(!JSON.stringify(context.normalize(context.form)).includes(secret));
        context.update(field, value);
        assert.equal(context.form.smtpPassword, "");
        if (field === "smtpPort") assert.equal(context.form.smtpSecure, true);
    }
});

// Exercise the installed Nodemailer negotiation over loopback only. Replace
// the address in the test factory after the app's public DNS checks.
for (const ehloRejected of [false, true]) {
    test("no AUTH when a loopback server " + (ehloRejected ? "rejects EHLO" : "refuses STARTTLS"), async t => {
        setup(t);
        const commands = [];
        const server = net.createServer(socket => {
            socket.on("error", () => {});
            socket.setEncoding("utf8");
            socket.write("220 local fixture\r\n");
            let input = "";
            socket.on("data", chunk => {
                input += chunk;
                while (input.includes("\r\n")) {
                    const end = input.indexOf("\r\n");
                    const verb = input.slice(0, end).split(" ")[0];
                    input = input.slice(end + 2);
                    commands.push(["EHLO", "HELO", "STARTTLS", "AUTH"].includes(verb) ? verb : "OTHER");
                    if (verb === "EHLO") socket.write(ehloRejected ? "500 unsupported\r\n" :
                        "250-hello\r\n250 AUTH PLAIN LOGIN\r\n");
                    else socket.end("454 encryption unavailable\r\n");
                }
            });
        });
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        t.after(() => server.close());
        await assert.rejects(verifyMerchantSmtp(fixture(), {
            lookup,
            transportFactory: options => nodemailer.createTransport({
                ...options, host: "127.0.0.1", port: server.address().port,
            }),
        }));
        assert.deepEqual(commands, ehloRejected ? ["EHLO"] : ["EHLO", "STARTTLS"]);
    });
}
