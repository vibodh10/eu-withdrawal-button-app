import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import express from "express";
import { diagnosticCode, handled, log, requestDiagnostics, requestFailure } from "../src/lib/diagnostics.js";
import { createVerifyRequest } from "../src/middleware/verifyRequest.js";
import { exchangeIdTokenForOfflineToken } from "../src/lib/offlineTokens.js";
import { dpaState } from "../src/lib/dpa.js";
import { executeProtectedEmail } from "../src/lib/abuseProtection.js";
import { report, publicMessage } from "../web/src/diagnostics.js";
import { REENTER_SMTP_PASSWORD, smtpMessage } from "../shared/smtpMessages.js";

process.env.RESEND_API_KEY ||= "local-test";
process.env.SHOPIFY_API_KEY ||= "local-test";
process.env.SHOPIFY_API_SECRET ||= "local-test";
const { shopify } = await import("../src/lib/shopify.js");
const { adminRouter } = await import("../src/routes/admin.js");
const { default: cronRouter } = await import("../src/routes/cron.js");
const { prisma } = await import("../src/lib/db.js");
const { sendEmail } = await import("../src/lib/email.js");
const { reconcileStaleManagedPricingShops } = await import("../src/lib/pricingReconciliation.js");

const marker = "synthetic-private-canary";
const email = marker + "@example.invalid";
const query = new URLSearchParams(Object.fromEntries([
    "code", "state", "hmac", "host", "shop", "signature", "path_prefix", "timestamp",
    "logged_in_customer_id", "id_token", "session", "access_token", "refresh_token", "token",
    "client_secret", "email", "password", "customer", "unexpected",
].map(key => [key, marker + "-" + key]))).toString();
const headers = {
    Authorization: "Bearer " + marker, Cookie: "session=" + marker,
    "X-Shopify-Access-Token": marker, "X-Shopify-Hmac-Sha256": marker,
    "X-Cron-Secret": marker, "X-Request-Id": marker,
    Referer: "https://example.invalid/?" + query,
};
const sensitive = () => {
    const error = new AggregateError([new Error(email)], marker + "\n" + query, {
        cause: new Error("Bearer " + marker),
    });
    Object.assign(error, {
        code: marker, name: marker, type: marker, stack: marker, headers,
        config: { url: "/auth/callback?" + query, auth: marker },
        response: { data: { customer: { email }, token: marker }, headers },
        body: { customerName: marker, orderNumber: marker, reason: marker },
        meta: { accessToken: marker, refreshToken: marker },
    });
    error.circular = error;
    return error;
};

function clean(value) {
    assert.equal(JSON.stringify(value).includes(marker), false, "a synthetic private value escaped");
}

function capture(t) {
    const rows = [];
    for (const method of ["log", "info", "warn", "error", "debug"]) {
        t.mock.method(console, method, (...args) => rows.push(args));
    }
    return () => rows.map(args => {
        assert.equal(args.length, 1);
        assert.equal(typeof args[0], "string");
        assert.equal(args[0].includes("\n"), false);
        clean(args[0]);
        return JSON.parse(args[0]);
    });
}

function response() {
    return {
        statusCode: 200, headers: {},
        set(k, v) { this.headers[k] = v; },
        status(n) { this.statusCode = n; return this; },
        json(body) { this.body = body; return this; },
        send(body) { this.body = body; return this; },
    };
}

function stub(t, target, name, fn) {
    const before = target[name];
    target[name] = fn;
    t.after(() => { target[name] = before; });
    assert.equal(target[name], fn);
}

function environment(t, name, value) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
    });
}

test("every logging operation drops raw strings, request objects, cyclic errors and arbitrary metadata", t => {
    const read = capture(t);
    const error = sensitive();
    for (const emit of Object.values(log)) {
        for (const input of [marker, error, headers, [error], null]) emit(input, input, input);
    }
    assert.equal(read().length, Object.keys(log).length * 5);
    for (const row of read()) {
        assert.match(row.event, /^[a-z.]+$/);
        assert.ok(["info", "warn", "error"].includes(row.level));
        assert.ok(Number.isFinite(Date.parse(row.time)));
    }
});

test("only known diagnostic codes survive, without invoking getters, toJSON or nested causes", t => {
    const read = capture(t);
    let called = false;
    const trap = () => { called = true; throw new Error(marker); };
    const hostile = { toJSON: trap, toString: trap };
    for (const key of ["message", "code", "type", "name", "cause", "errors", "stack"]) {
        Object.defineProperty(hostile, key, { get: trap });
    }
    log.sessionFailed(hostile);
    log.sessionFailed(new Proxy({}, { getOwnPropertyDescriptor() { throw new Error(marker); } }));
    log.sessionFailed({ code: "ERR_JWT_EXPIRED", cause: hostile });
    log.reconcileFailed({ code: "P2025", message: marker });
    log.refreshFailed({ code: "ETIMEDOUT\n" + marker });
    assert.equal(called, false);
    assert.deepEqual(read().map(row => row.code), [undefined, undefined, "ERR_JWT_EXPIRED", "P2025", undefined]);
    assert.equal(diagnosticCode({ code: { toString: trap } }), undefined);
});

test("Express logs only templates and server request IDs for OAuth, proxy, admin, malformed and unknown paths", async t => {
    const read = capture(t);
    const app = express();
    app.use(requestDiagnostics);
    app.use(express.json({ limit: "1kb" }));
    app.get("/auth/callback", handled(async (req, res) => {
        await new Promise(resolve => setImmediate(resolve));
        log.oauthCallbackFailed(sensitive());
        res.set("Set-Cookie", "sid=" + marker).sendStatus(401);
    }));
    const proxy = express.Router();
    proxy.post("/withdrawal-request", (req, res) => {
        log.submission();
        res.status(201).json({ ok: true });
    });
    app.use("/proxy", proxy);
    app.patch("/requests/:id", handled(async () => { throw sensitive(); }));
    app.get("/other/:id", () => { throw sensitive(); });
    app.use((_req, res) => res.sendStatus(404));
    app.use(requestFailure);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const base = "http://127.0.0.1:" + server.address().port;
    const requests = [
        ["GET", "/auth/callback", 401],
        ["POST", "/proxy/withdrawal-request", 201, JSON.stringify({ email, reason: marker })],
        ["PATCH", "/requests/" + marker, 500, "{}"],
        ["GET", "/other/" + marker, 500],
        ["GET", "/" + marker + "/%2F" + marker, 404],
        ["GET", "/other/%ZZ" + marker, 400],
        ["POST", "/proxy/withdrawal-request", 400, '{"email":"' + email],
        ["POST", "/proxy/withdrawal-request", 413, marker.repeat(60)],
    ];
    const ids = await Promise.all(requests.map(async ([method, path, status, body]) => {
        const res = await fetch(base + path + "?" + query + "&code=" + marker, {
            method, headers: { ...headers, "Content-Type": "application/json" }, body,
        });
        assert.equal(res.status, status);
        clean(await res.text());
        const id = res.headers.get("x-request-id");
        assert.match(id, /^[0-9a-f-]{36}$/);
        return id;
    }));
    assert.equal(new Set(ids).size, requests.length);
    const rows = read();
    const finished = rows.filter(r => r.event === "http.completed");
    assert.equal(finished.length, requests.length);
    assert.ok(rows.every(row => ids.includes(row.requestId)));
    for (const [index, id] of ids.entries()) {
        const row = finished.find(r => r.requestId === id);
        assert.equal(row.route, ["/auth/callback", "/withdrawal-request", "/requests/:id"][index] || "unmatched");
        assert.equal(row.method, requests[index][0]);
        assert.equal(row.status, requests[index][2]);
        assert.ok(row.durationMs >= 0);
    }
    assert.equal(rows.find(r => r.event === "oauth.callback.failed").requestId, ids[0]);
    assert.equal(rows.find(r => r.event === "withdrawal.submission").requestId, ids[1]);
    assert.ok(rows.some(r => r.code === "entity.parse.failed"));
    assert.ok(rows.some(r => r.code === "entity.too.large"));
});

test("the real server entry point protects OAuth, admin, webhook and proxy logs with debugging requested", async () => {
    // Run in an empty working directory with no inherited credentials, .env
    // or session database. Bind only to loopback and replace both SDK calls.
    const cwd = await mkdtemp(join(tmpdir(), "withdrawal-logging-"));
    const serverUrl = new URL("../src/server.js", import.meta.url).href;
    const shopifyUrl = new URL("../src/lib/shopify.js", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { Server } from "node:http";
        import { once } from "node:events";
        const listen = Server.prototype.listen;
        let server;
        Server.prototype.listen = function (_port, ready) {
            server = this;
            return listen.call(this, 0, "127.0.0.1", ready);
        };
        const localFetch = globalThis.fetch;
        globalThis.fetch = async () => { throw new Error("Remote HTTP disabled"); };
        await import(${JSON.stringify(serverUrl)});
        const { shopify } = await import(${JSON.stringify(shopifyUrl)});
        const reject = async () => { throw new Error("${marker}", { cause: ${JSON.stringify(headers)} }); };
        shopify.auth.callback = shopify.auth.begin = reject;
        if (!server.listening) await once(server, "listening");
        try {
            for (const [path, status] of [
                ["/auth?shop=mock.myshopify.com&state=${marker}", 500],
                ["/auth/callback?${query}", 500],
                ["/proxy/settings?${query}", 401],
                ["/admin/requests?${query}", 401],
                ["/webhooks/customers/redact?${query}", 401],
            ]) {
                const response = await localFetch("http://127.0.0.1:" + server.address().port + path, {
                    method: path.startsWith("/webhooks") ? "POST" : "GET",
                    headers: ${JSON.stringify(headers)}, redirect: "manual",
                });
                if (response.status !== status || (await response.text()).includes("${marker}")) {
                    process.exitCode = 2;
                }
            }
        } finally {
            server.close();
        }
    `], {
        cwd, encoding: "utf8", timeout: 20000,
        env: {
            SystemRoot: process.env.SystemRoot || "", DEBUG: "*", SHOPIFY_API_KEY: "test",
            SHOPIFY_API_SECRET: "test", RESEND_API_KEY: "test", EMAIL_DELIVERY_ENABLED: "false",
            APP_URL: "https://app.example.invalid",
        },
    });
    await rm(cwd, { recursive: true, force: true });
    clean([child.stdout, child.stderr]);
    assert.equal(child.status, 0);
    const rows = [child.stdout, child.stderr].flatMap(s => s.split(/\r?\n/))
        .filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    assert.equal(rows.filter(r => r.event === "http.completed").length, 5);
    for (const event of ["oauth.start.failed", "oauth.callback.failed", "session.verify.failed"]) {
        assert.ok(rows.some(row => row.event === event && row.requestId), event);
    }
});

test("an aborted response logs once and a late exception never reaches the default error handler", t => {
    const read = capture(t);
    const res = Object.assign(new EventEmitter(), { setHeader() {}, headersSent: true, statusCode: 200,
        destroy() { this.emit("close"); } });
    const req = { method: marker, route: { path: marker }, url: marker, originalUrl: marker, headers };
    requestDiagnostics(req, res, () => requestFailure(sensitive(), req, res, assert.fail));
    res.emit("finish");
    const rows = read();
    assert.deepEqual(rows.map(row => row.event), ["http.failed", "http.aborted"]);
    assert.equal(rows[1].method, "OTHER");
    assert.equal(rows[1].route, "unmatched");
});

test("Shopify SDK logger drops message and context even at warning and error levels", async t => {
    const read = capture(t);
    await shopify.logger.warning(marker, { shop: marker, headers: marker });
    await shopify.logger.error(query, { customer: email });
    await shopify.logger.debug(marker);
    assert.deepEqual(read().map(r => r.event), ["shopify.sdk.warning", "shopify.sdk.error"]);
});

for (const phase of ["session", "installation"]) {
    test(phase + " exceptions do not expose session JWTs, headers, token pairs or customer details", async t => {
        const read = capture(t);
        const verify = createVerifyRequest({
            verifyToken: async () => { if (phase === "session") throw sensitive(); return { sub: marker }; },
            getShopDomain: () => "mock.myshopify.com",
            isBlocked: () => false,
            ensureInstallation: async () => { throw sensitive(); },
        });
        const res = response();
        await verify({ headers: { authorization: headers.Authorization } }, res, assert.fail);
        assert.equal(res.statusCode, phase === "session" ? 401 : 502);
        if (phase === "session") assert.equal(res.headers["X-Shopify-Retry-Invalid-Session-Request"], "1");
        clean(res);
        assert.equal(read().length, 1);
    });
}

test("token exchange preserves session retry behavior without propagating provider descriptions", async () => {
    await assert.rejects(exchangeIdTokenForOfflineToken({
        shop: "mock.myshopify.com", idToken: marker,
        fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({
            error: marker, error_description: query, nested: headers,
        }) }),
    }), error => {
        clean([error.message, error.stack, error]);
        return error.retryInvalidSession && error.status === 400;
    });
});

function handler(router, path, method) {
    const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
    return layer.route.stack.at(-1).handle;
}

test("admin exception paths and token maintenance never echo database inputs to logs or responses", async t => {
    const read = capture(t);
    const fail = async () => { throw sensitive(); };
    stub(t, prisma.shop, "update", fail);
    stub(t, prisma.shop, "findMany", fail);
    const admin = response();
    await handler(adminRouter, "/dpa/accept", "post")({
        shop: { id: marker, dpaAcceptedAt: null },
        body: { adminLocale: "en", accepted: true, dpaRequiredFrom: dpaState({}).requiredFrom },
    }, admin);
    assert.equal(admin.statusCode, 500);
    clean(admin);
    const cron = response();
    await handler(cronRouter, "/refresh-shopify-tokens", "post")({ headers }, cron);
    assert.equal(cron.statusCode, 500);
    clean(cron);
    assert.deepEqual(read().map(r => r.event), ["dpa.accept.failed", "cron.refresh.failed"]);
});

test("pricing batch failures contain a safe diagnostic, not the Partner or Admin response", async t => {
    environment(t, "SHOPIFY_APP_PRICING_PAID_HANDLES", "pro");
    environment(t, "SHOPIFY_MANAGED_PRICING_PRO_HANDLE", "pro");
    environment(t, "SHOPIFY_MANAGED_PRICING_BASIC_HANDLE", "basic");
    environment(t, "SHOPIFY_PARTNER_APP_ID", "gid://shopify/App/123");
    let called = false;
    const result = await reconcileStaleManagedPricingShops({
        prisma: { shop: { findMany: async () => [{ shopDomain: "mock.myshopify.com", accessToken: marker }] } },
        adminQuery: async () => { called = true; throw sensitive(); },
        partnerQuery: assert.fail,
    });
    assert.equal(called, true);
    assert.equal(result.failed, 1);
    assert.equal(result.failures[0].error, "Pricing reconciliation failed.");
    clean(result);
});

test("legacy SMTP errors are masked while known recovery instructions remain available", async t => {
    const shop = {
        id: "mock", plan: "PRO", currentSubscriptionStatus: "ACTIVE", billingSyncedAt: new Date(),
        smtpLastError: marker, smtpPasswordEncrypted: marker,
    };
    stub(t, prisma.shop, "findUnique", async () => shop);
    const res = response();
    await handler(adminRouter, "/smtp", "get")({ shop }, res);
    assert.equal(res.statusCode, 200);
    assert.match(res.body.settings.smtpLastError, /test the connection/);
    clean(res);
    assert.equal(smtpMessage(REENTER_SMTP_PASSWORD), REENTER_SMTP_PASSWORD);
    assert.equal(publicMessage(REENTER_SMTP_PASSWORD), REENTER_SMTP_PASSWORD);
    clean(smtpMessage(REENTER_SMTP_PASSWORD + marker));
});

test("mock email delivery never logs recipients, provider IDs, raw replies or failed decision details", async t => {
    const read = capture(t);
    environment(t, "EMAIL_DELIVERY_ENABLED", "true");
    const decisions = [];
    const protection = {
        acquireEmail: async () => "lease",
        recordEmailDecision: async ({ status, reason }) => {
            decisions.push({ status, reason });
            if (status === "SENT") throw sensitive();
        },
        release: async () => { throw sensitive(); },
    };
    const attempt = send => sendEmail({ to: email, subject: marker, html: marker }, {
        resendClient: { emails: { send } }, protection,
        deliveryContext: { shopDomain: marker, withdrawalRequestId: marker },
    });
    assert.equal((await attempt(async () => ({ data: { id: marker } }))).id, marker);
    await assert.rejects(attempt(async () => ({ error: { message: marker } })), /provider rejected/);
    await assert.rejects(executeProtectedEmail({
        protection, shopDomain: marker, recipient: email, provider: "SMTP",
        deliveryOperation: async () => { throw sensitive(); },
    }));
    clean(decisions);
    assert.equal(decisions.at(-1).reason, "DELIVERY_FAILED");
    const rows = read();
    assert.ok(rows.some(r => r.event === "email.sent"));
    assert.ok(rows.some(r => r.event === "email.failed"));
    assert.ok(rows.some(r => r.event === "email.record.failed"));
    assert.ok(rows.some(r => r.event === "email.release.failed"));
});

test("admin browser events and API errors contain no nested responses, stack text or credentials", async t => {
    const rows = [];
    t.mock.method(console, "error", (...args) => rows.push(args));
    for (const event of Object.values(report)) event(sensitive(), marker);
    clean(rows);
    assert.ok(rows.every(([row]) => Object.keys(row).join() === "event"));
    const source = await readFile(new URL("../web/src/api.js", import.meta.url), "utf8");
    const context = vm.createContext({ publicMessage, i18next: { t: key => key } });
    vm.runInContext(source.replace(/^import .+;\r?$/gm, "").replace(/^export /gm, ""), context);
    for (const value of [marker, "<html>" + email, JSON.stringify({ error: marker, data: headers }),
        JSON.stringify({ message: { nested: email } }), '{"error":"__proto__"}']) {
        const error = await context.parseResponseError({ status: 503, text: async () => value });
        clean([error, error.message, error.stack, context.apiErrorMessage(error)]);
        assert.equal(error.status, 503);
        assert.equal(error.message, "Request failed.");
    }
    const res = await context.parseResponseError({
        status: 401, text: async () => JSON.stringify({ error: "Shop not found", redirectTo: marker, headers }),
    });
    clean([res, res.message, res.stack]);
    assert.equal(context.apiErrorMessage(res), "apiErrors.shopNotFound");
    assert.equal(context.apiRedirect(res), marker);
    assert.equal(context.apiErrorMessage(sensitive()), undefined);
});

test("Vite proxy failure logs discard the URL, error options and stack", async t => {
    const rows = [];
    t.mock.method(console, "error", (...args) => rows.push(args));
    const { default: config } = await import("../web/vite.config.js");
    config.customLogger.error("http proxy error: /admin?" + query + "\n" + marker, { error: sensitive() });
    clean(rows);
    assert.match(JSON.stringify(rows), /dev\.proxy\.failed/);
});

for (const [kind, statement] of [
    ["exception", "setImmediate(() => { throw error; });"],
    ["rejection", "Promise.reject(error);"],
]) {
    test("a fatal " + kind + " terminates with a sanitized diagnostic", () => {
        const moduleUrl = new URL("../src/lib/processDiagnostics.js", import.meta.url).href;
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
            import ${JSON.stringify(moduleUrl)};
            const error = new Error("${marker}", { cause: { token: "${marker}" } });
            error.code = "ETIMEDOUT";
            ${statement}
        `], { encoding: "utf8", timeout: 10000, env: { SystemRoot: process.env.SystemRoot || "" } });
        assert.equal(result.status, 1);
        clean([result.stdout, result.stderr]);
        assert.deepEqual(JSON.parse(result.stderr), {
            level: "error", event: "process." + kind, code: "ETIMEDOUT",
        });
    });
}

test("runtime code uses centralized sinks and the generated storefront logs only constant events", async () => {
    for (const dir of ["src", "scripts", "web/src"]) {
        const root = new URL("../" + dir + "/", import.meta.url);
        for (const filename of await readdir(root, { recursive: true })) {
            if (!/\.jsx?$/.test(filename) || /(?:^|[\\/])(?:processDiagnostics|diagnostics)\.js$/.test(filename)) continue;
            const source = await readFile(new URL(filename.replaceAll("\\", "/"), root), "utf8");
            assert.equal(/\bconsole\s*[.[]|\bprocess\.std(?:out|err)\.write|\bmorgan\b/.test(source), false, filename);
        }
    }
    const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
    assert.ok(server.includes("app.use(requestDiagnostics);"));
    assert.ok(server.indexOf("app.use(requestDiagnostics);") < server.indexOf("express.json("));
    assert.ok(server.indexOf("app.use(requestFailure);") > server.indexOf("proxyRouter);"));
    for (const path of ["storefront/withdrawal/runtime.js", "extensions/eu-withdrawal-button/assets/withdrawal-button.js"]) {
        const source = await readFile(new URL("../" + path, import.meta.url), "utf8");
        const calls = source.split(/\r?\n/).filter(line => line.includes("console.")).map(line => line.trim());
        assert.deepEqual(calls, [
            'console.error({ event: "storefront.settings.failed" });',
            'console.error({ event: "storefront.withdrawal.failed" });',
        ]);
    }
});
