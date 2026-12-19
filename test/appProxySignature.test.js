import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyAppProxy } from "../src/middleware/verifyAppProxy.js";

const domain = "proxy-test.myshopify.com";
const secret = "synthetic-proxy-fixture";
const now = 1800000000;
const fields = {
    shop: domain, timestamp: String(now),
    path_prefix: "/apps/store-withdrawals", logged_in_customer_id: "",
};

function sign(message) {
    return createHmac("sha256", secret).update(message).digest("hex");
}

function signed(override = {}) {
    const data = { ...fields, ...override };
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(data)) {
        for (const part of [value].flat()) query.append(name, part);
    }
    const message = Object.keys(data).sort().map(k => k + "=" + data[k]).join("");
    query.set("signature", sign(message));
    return query;
}

function check(query, path = "settings") {
    const req = { originalUrl: "/proxy/" + path + "?" + query };
    const res = { status(code) { this.code = code; return this; }, json() {} };
    let calls = 0;
    verifyAppProxy(req, res, () => { calls++; });
    assert.equal(calls, res.code ? 0 : 1);
    assert.equal(req.shopDomain, res.code ? undefined : domain);
    return res.code ?? 200;
}

function proxyTest(name, verify) {
    test(name, t => {
        prepareEnvironment(t);
        verify();
    });
}

function prepareEnvironment(t) {
    t.mock.method(Date, "now", () => now * 1000);
    for (const [name, value] of Object.entries({ SHOPIFY_API_SECRET: secret, BLOCKED_SHOPS: "" })) {
        const previous = process.env[name];
        process.env[name] = value;
        t.after(() => {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
        });
    }
}

proxyTest("Shopify proxy format covers guest and logged-in requests, repeated values and decoded fields", () => {
    for (const customer of ["", "15"]) {
        // Construct expected bytes independently of the middleware's query parser.
        const message = "extra=1,2logged_in_customer_id=" + customer +
            "note=a b+cpath_prefix=/apps/store-withdrawalsshop=" + domain + "timestamp=" + now;
        const query = "signature=" + sign(message) + "&note=a+b%2Bc&extra=1&shop=" + domain +
            "&timestamp=" + now + "&extra=2&path_prefix=%2Fapps%2Fstore-withdrawals&logged_in_customer_id=" + customer;
        for (const path of ["settings", "withdrawal-request"]) assert.equal(check(query, path), 200);
        assert.equal(check(query.replace("extra=2", "extra=3")), 401);
    }
});

proxyTest("modified, absent, malformed and duplicate signed fields cannot establish the merchant", () => {
    for (const [name, value] of Object.entries({ ...fields, signature: "0".repeat(64) })) {
        const missing = signed();
        missing.delete(name);
        assert.equal(check(missing), 401);
        const modified = signed();
        modified.set(name, value + "1");
        assert.equal(check(modified), 401);
        const duplicate = signed();
        duplicate.append(name, value);
        assert.equal(check(duplicate), 401);
        if (name !== "signature") assert.equal(check(signed({ [name]: [value, value] })), 401);
    }
    const query = signed();
    query.set("shop", "different.myshopify.com");
    assert.equal(check(query), 401);
    assert.equal(check(signed() + "&x=1".repeat(1001) + "&shop=" + domain), 401);
    for (const shop of [" " + domain, domain + ".invalid", domain + "\n", "store.invalid"]) {
        assert.equal(check(signed({ shop })), 401);
    }
    process.env.SHOPIFY_API_SECRET = "";
    assert.equal(check(signed()), 401);
});

proxyTest("even authenticated bytes must designate only one shop and one timestamp", () => {
    for (const extra of ["shop=other.myshopify.com", "timestamp=" + now, "shop=" + domain]) {
        assert.equal(check(signed({ extra })), 401);
    }
    assert.equal(check(signed({ extra: ["one", "two"], campaign: "workshop" })), 200);
});

proxyTest("the existing freshness window and blocked-shop rule still apply", () => {
    for (const delta of [-301, -300, 0, 300, 301]) {
        assert.equal(check(signed({ timestamp: String(now + delta) })), Math.abs(delta) > 300 ? 401 : 200);
    }
    for (const timestamp of ["", "0" + now, now + ".0", "1.8e9", " " + now]) {
        assert.equal(check(signed({ timestamp })), 401);
    }
    process.env.BLOCKED_SHOPS = domain;
    assert.equal(check(signed()), 403);
    assert.equal(check("shop=" + domain), 401);
});
