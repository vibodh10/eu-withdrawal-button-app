import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildAsset, errorKeys, readTranslations, supportedLanguages, validateTranslations } from '../scripts/buildStorefrontTranslations.js';

const assetUrl = new URL('../extensions/eu-withdrawal-button/assets/withdrawal-button.js', import.meta.url);
const asset = fs.readFileSync(assetUrl, 'utf8');
const translations = readTranslations();
const languages = ['en','de','fr','it','es','pt','nl','pl','da','sv','fi','cs','sk','sl','hr','hu','ro','bg','el','et','lv','lt','ga','mt'];
const coreKeys = ['languageName','heading','name','email','orderNumber','reason','submit','submitting','success','invalidEmail','requiredName','requiredOrderNumber','connectionIssue','withdrawalNotice','fallbackTerms','terms','privacy','contact'];

// Contact and name are genuinely shared words in some languages, not missing translations.
const sharedWords = {
    de: ['name'], fr: ['contact'], nl: ['contact'], pl: ['contact'],
    da: ['contact'], cs: ['contact'], sk: ['contact'], sl: ['contact'], ro: ['contact'],
};

test('all 24 original locales cover every core, accessibility and response key', () => {
    assert.deepEqual(supportedLanguages, languages);
    const files = fs.readdirSync(new URL('../storefront/withdrawal/locales/', import.meta.url)).sort();
    assert.deepEqual(files, languages.map((code) => `${code}.json`).sort());
    validateTranslations(translations);
    for (const code of languages) {
        for (const key of [...coreKeys, 'close', 'language', 'launcher', 'duplicate', 'genericError', ...Object.values(errorKeys)]) {
            assert.ok(translations[code][key], `${code}.${key}`);
        }
        assert.equal((translations[code].withdrawalNotice.match(/\{days\}/g) || []).length, 1);
        if (code === 'en') continue;
        for (const key of Object.keys(translations.en)) {
            if ((sharedWords[code] || []).includes(key)) continue;
            assert.notEqual(translations[code][key], translations.en[key], `${code}.${key}: untranslated English`);
        }
    }
});

test('translation validation rejects missing keys, changed placeholders and markup', () => {
    for (const mutate of [
        (strings) => { delete strings.fr.close; },
        (strings) => { strings.mt.withdrawalNotice = 'Notice {day}'; },
        (strings) => { strings.lv.name = ''; },
        (strings) => { strings.de.name = '<img onerror="alert(1)">'; },
    ]) {
        const strings = structuredClone(translations);
        mutate(strings);
        assert.throws(() => validateTranslations(strings));
    }
});

test('the checked-in Shopify asset contains current resources and both blocks load it unchanged', () => {
    assert.equal(asset, buildAsset());
    for (const block of ['withdrawal-button', 'floating-withdrawal-button']) {
        const liquid = fs.readFileSync(new URL(`../extensions/eu-withdrawal-button/blocks/${block}.liquid`, import.meta.url), 'utf8');
        assert.match(liquid, /'withdrawal-button.js' \| asset_url/);
        assert.match(liquid, /defer/);
    }
    assert.doesNotMatch(asset, /import\s*\(|fetch\([^)]*(?:\.json|locales)/);
});

test('the presentation map covers every existing storefront API error without changing the API', () => {
    for (const file of ['src/routes/proxy.js', 'src/middleware/verifyAppProxy.js']) {
        const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        // Proxy settings errors are logged, not displayed by the form.
        const submission = source.split('proxyRouter.get(')[0];
        for (const match of submission.matchAll(/error:\s*"([^"]+)"/g)) {
            assert.ok(errorKeys[match[1]], `Unmapped API error: ${match[1]}`);
        }
    }
});

// Exercise the shipped classic script. Record the nodes it actually creates
// and fail if any part of the modal is sent through an HTML parser.
class Element {
    constructor(tag = 'div') {
        this.tag = tag;
        this.dataset = {};
        this.style = {};
        this.attributes = {};
        this.childNodes = [];
        this.events = {};
        this.classList = { contains: () => false };
        if (tag === 'form') {
            this.values = { customerName: 'Customer', customerEmail: 'customer@example.com', orderNumber: '#1234', reason: '' };
        }
    }
    get children() { return this.childNodes.filter((child) => child instanceof Element); }
    get firstElementChild() { return this.children[0] || null; }
    appendChild(child) { this.childNodes.push(child); return child; }
    append(...nodes) { this.childNodes.push(...nodes); }
    replaceChildren(...nodes) { this.childNodes = nodes; }
    set textContent(value) { this.childNodes = [String(value)]; }
    get textContent() { return this.childNodes.map((child) => typeof child === 'string' ? child : child.textContent).join(''); }
    set innerHTML(_) { assert.fail('Dynamic form content must not be parsed as HTML'); }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    setCustomValidity(message) { this.validationMessage = message; }
    reset() { this.wasReset = true; }
    addEventListener(name, callback) { (this.events[name] ||= []).push(callback); }
    async fire(name, event = {}) {
        for (const callback of this.events[name] || []) await callback({ target: this, currentTarget: this, preventDefault() {}, ...event });
    }
    querySelectorAll(selector) {
        const matches = (child) => {
            if (selector === 'button[type="submit"]') return child.tag === 'button' && child.type === 'submit';
            if (selector.startsWith('[')) return child.getAttribute(selector.slice(1, -1)) !== null;
            return child.tag === selector;
        };
        return this.children.flatMap((child) => [
            ...(matches(child) ? [child] : []), ...child.querySelectorAll(selector),
        ]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    get close() { return this.querySelector('[data-close]'); }
    get status() { return this.querySelector('[data-status]'); }
    get select() { return this.querySelector('[data-language-select]'); }
    get form() { return this.querySelector('[data-form]'); }
    get submit() { return this.querySelector('button[type="submit"]'); }
    get fields() { return this.querySelectorAll('input'); }
}

function storefront({ settings = {}, locale = 'en', label = 'EU Withdrawal Request', floating = false, dataset = {}, failSettings = false, code = asset } = {}) {
    const root = new Element();
    root.dataset = { locale, buttonLabel: label, ...dataset };
    root.classList.contains = () => floating;
    const body = new Element('body');
    const requests = [];
    let response = { ok: true, data: { reference: 'REF-1' } };
    const document = { baseURI: 'https://shop.example/de/products/item', querySelectorAll: () => [root], createElement: (tag) => new Element(tag), body };
    const context = vm.createContext({
        document, URL,
        console: { log() {}, error() {} },
        setTimeout() {},
        FormData: class { constructor(form) { this.form = form; } entries() { return Object.entries(this.form.values); } },
        fetch: async (url, options) => {
            requests.push({ url, options });
            if (url.endsWith('/settings')) {
                if (failSettings) throw new Error('Offline');
                return { ok: true, json: async () => ({ withdrawalAvailable: true, ...settings }) };
            }
            if (response.networkError) throw new Error('Offline');
            return { ok: response.ok, json: async () => response.data };
        },
    });
    vm.runInContext(code, context);
    const wrapper = floating ? body.children[0] : root.children[0];
    const modal = body.children.at(-1);
    return {
        root, body, wrapper, modal, button: wrapper.children[0], requests,
        replay: () => vm.runInContext(code, context),
        respond: (next) => { response = next; },
    };
}

for (const language of languages) {
    test(`${language}: resources render, switch, validate, translate API responses and preserve submission payload`, async () => {
        const page = storefront({ settings: { defaultLanguage: `${language}-XX`, enabledLanguages: languages, withdrawalDays: 30 } });
        assert.equal(page.requests.length, 0, 'no translation resource request during startup');
        await page.button.fire('click');
        assert.equal(page.modal.lang, language);
        assert.equal(page.button.textContent, translations[language].launcher);
        assert.equal(page.modal.querySelector('p').textContent, translations[language].withdrawalNotice.replace('{days}', '30'));
        assert.equal(page.modal.close.getAttribute('aria-label'), translations[language].close);
        assert.equal(page.modal.select.getAttribute('aria-label'), translations[language].language);
        assert.equal(page.modal.status.getAttribute('role'), 'status');
        assert.equal(page.modal.status.getAttribute('aria-live'), 'polite');
        assert.equal(page.modal.querySelector('h3').textContent, translations[language].heading);
        assert.equal(page.modal.form.submit.textContent, translations[language].submit);
        assert.deepEqual(page.modal.form.fields.map((input) => input.name), ['customerName', 'customerEmail', 'orderNumber']);
        for (const field of page.modal.form.fields) {
            await field.fire('invalid');
            const key = field.name === 'customerEmail' ? 'invalidEmail' : field.name === 'customerName' ? 'requiredName' : 'requiredOrderNumber';
            assert.equal(field.validationMessage, translations[language][key]);
            await field.fire('input');
            assert.equal(field.validationMessage, '');
        }
        for (const [message, key] of Object.entries(errorKeys)) {
            page.respond({ ok: false, data: { error: message } });
            await page.modal.form.fire('submit');
            assert.equal(page.modal.status.textContent, translations[language][key]);
            assert.equal(page.modal.form.submit.disabled, false);
        }
        page.respond({ ok: false, data: { error: '<img src=x onerror=alert(1)>' } });
        await page.modal.form.fire('submit');
        assert.equal(page.modal.status.textContent, translations[language].genericError);
        page.respond({ ok: true, data: { duplicate: true, message: 'English server duplicate text' } });
        await page.modal.form.fire('submit');
        assert.equal(page.modal.status.textContent, translations[language].duplicate);
        page.respond({ ok: true, data: { reference: 'REF-1' } });
        page.modal.form.values.customerName = ' Customer ';
        await page.modal.form.fire('submit');
        assert.equal(page.modal.status.textContent, `${translations[language].success} REF-1`);
        assert.equal(page.modal.form.wasReset, true);
        const request = page.requests.at(-1);
        assert.equal(request.url, '/apps/eu-withdrawal/withdrawal-request');
        assert.equal(request.options.method, 'POST');
        assert.deepEqual(JSON.parse(request.options.body), {
            customerName: 'Customer', customerEmail: 'customer@example.com', orderNumber: '#1234', reason: '', locale: language, legalCopyVersion: 'v1',
        });
        page.respond({ networkError: true });
        await page.modal.form.fire('submit');
        assert.equal(page.modal.status.textContent, translations[language].connectionIssue);
        const next = language === 'en' ? 'de' : 'en';
        await page.modal.select.fire('change', { target: { value: next } });
        assert.equal(page.modal.lang, next);
        assert.equal(page.button.textContent, translations[next].launcher);
    });
}

test('language fallback, merchant-enabled languages and custom launcher labels are preserved', async () => {
    for (const [settings, expected] of [
        [{ defaultLanguage: 'xx', enabledLanguages: ['xx','de','fr'] }, 'de'],
        [{ defaultLanguage: 'fr', enabledLanguages: ['en','de'] }, 'en'],
        [{ defaultLanguage: '', enabledLanguages: ['fr','de'] }, 'fr'],
        [{ defaultLanguage: 'de', enabledLanguages: ['de'] }, 'de'],
        [{ defaultLanguage: 'xx', enabledLanguages: [] }, 'en'],
    ]) {
        const page = storefront({ settings, locale: 'fr-CA', label: 'Merchant wording' });
        await page.button.fire('click');
        assert.equal(page.modal.lang, expected);
        assert.equal(page.button.textContent, 'Merchant wording');
        assert.equal(!!page.modal.select, (settings.enabledLanguages.filter((code) => languages.includes(code)).length > 1));
        assert.ok(!page.modal.querySelectorAll('option').some((option) => option.value === 'xx'));
    }
    const page = storefront({ failSettings: true, locale: 'de-DE' });
    assert.equal(page.button.textContent, translations.de.launcher);
    await page.button.fire('click');
    assert.equal(page.modal.lang, 'de', 'unverified availability uses the supported theme language');
    assert.equal(page.modal.querySelector('p').textContent, translations.de.withdrawalUnavailable);
});

test('repeated asset loads initialise each root once and retain floating positioning', async () => {
    for (const floating of [false, true]) {
        const page = storefront({ floating });
        page.replay();
        assert.equal(page.body.children.length, floating ? 2 : 1);
        assert.equal(page.root.children.length, floating ? 0 : 1);
        assert.equal(page.button.events.click.length, 1);
        if (floating) {
            assert.equal(page.wrapper.style.position, 'fixed');
            assert.equal(page.wrapper.style.bottom, '24px');
            assert.equal(page.wrapper.style.right, '24px');
        }
        await page.button.fire('click');
        await page.modal.close.fire('click');
        assert.equal(page.modal.style.display, 'none');
    }
});

test('translated quotes stay in the intended attributes and interpolated text cannot inject HTML', async () => {
    const resources = structuredClone(translations);
    resources.en.name = 'Name " autofocus onfocus="alert(1)';
    resources.en.close = 'Close & "return"';
    const page = storefront({ code: buildAsset(resources), settings: { withdrawalDays: '<img src=x onerror=alert(1)>' } });
    await page.button.fire('click');
    const name = page.modal.form.fields[0];
    assert.equal(name.getAttribute('aria-label'), resources.en.name);
    assert.equal(name.placeholder, resources.en.name);
    assert.equal(name.getAttribute('onfocus'), null);
    assert.equal(page.modal.close.getAttribute('aria-label'), resources.en.close);
    assert.ok(page.modal.querySelector('p').textContent.includes('<img src=x onerror=alert(1)>'));
    assert.equal(page.modal.querySelector('img'), null);
});

test('stored markup and unsafe links stay out of both storefront forms, including after a language change', async () => {
    for (const floating of [false, true]) {
        const label = '<b>Returns & exchanges</b>';
        const page = storefront({ floating, label, settings: {
            legalPageUrl: 'https://shop.example/" data-unexpected="yes',
            privacyPageUrl: 'JaVaScRiPt:void(0)',
            supportEmail: 'help@example.com"><img src="invalid">',
        } });
        await page.button.fire('click');
        for (const language of ['en', 'de']) {
            if (language === 'de') await page.modal.select.fire('change', { target: { value: language } });
            assert.equal(page.button.textContent, label);
            assert.equal(page.button.children.length, 0);
            assert.equal(page.modal.querySelectorAll('a').length, 0);
            assert.equal(page.modal.querySelector('img'), null);
            assert.equal(page.modal.querySelectorAll('form').length, 1);
            assert.equal(page.modal.form.querySelector('p').textContent, translations[language].withdrawalNotice.replace('{days}', '14'));
        }
        await page.modal.form.fire('submit');
        assert.equal(page.requests.length, 3);
        assert.equal(page.requests[1].url, '/apps/eu-withdrawal/settings');
        assert.equal(JSON.parse(page.requests[2].options.body).locale, 'de');
        assert.equal(page.modal.status.textContent, translations.de.success + ' REF-1');
    }
});

test('invalid policy links are dropped independently without losing a valid sibling or leaving a separator', async () => {
    for (const invalid of [
        'javascript:void(0)', 'java\nscript:void(0)', 'data:text/html,invalid', 'vbscript:invalid',
        'file:///private', 'blob:https://other.example/id', 'mailto:help@example.com', 'ftp://other.example',
        'https://user@example.com/', 'https://', 'https:/other.example', 'https:///other.example',
        'https://bad host/', '//other.example/path', '  JAVASCRIPT:void(0)', 'https://shop.example/\rpolicy',
        '/\\other.example/path', '/pages/<tag>', '   ', null, 123, ['https://other.example'], {},
    ]) {
        for (const field of ['legalPageUrl', 'privacyPageUrl']) {
            const page = storefront({ settings: { legalPageUrl: '/terms', privacyPageUrl: '/privacy', [field]: invalid } });
            await page.button.fire('click');
            const links = page.modal.querySelectorAll('a');
            assert.equal(links.length, 1, `${field}: ${JSON.stringify(invalid)}`);
            const key = field === 'legalPageUrl' ? 'privacy' : 'terms';
            assert.equal(links[0].href, 'https://shop.example/' + key);
            assert.equal(page.modal.querySelectorAll('p')[1].textContent, translations.en[key]);
        }
    }
});

test('support links accept a single address and reject markup, control characters, extra recipients and mail headers', async () => {
    for (const supportEmail of [
        'missing-at', 'a@@example.com', 'mailto:returns@example.com', 'a@example.com?bcc=b@example.com',
        'a@example.com,b@example.com', 'a@example.com;b@example.com', 'a@example.com\r\nSubject: test',
        'a%0D%0A@example.com', 'a@example.com?subject=test', 'Name <a@example.com>',
        'a" data-test="@example.com', 'a@bad domain', 'a@.example.com', '', null, ['a@example.com'], {},
    ]) {
        const page = storefront({ settings: { supportEmail, legalPageUrl: '/terms' } });
        await page.button.fire('click');
        assert.deepEqual(page.modal.querySelectorAll('a').map((link) => link.href), ['https://shop.example/terms']);
        assert.equal(page.modal.querySelectorAll('p').length, 3, 'notice, policy and submission status only');
    }
});

test('merchant links, support alias, translations and native form attributes survive rendering and reopening', async () => {
    const settings = {
        legalPageUrl: '  /policies/terms-of-service?region=eu&lang=de#return  ',
        privacyPageUrl: 'https://legal.example/Privacy%20Policy?q=A&B=2',
        supportEmail: '  Returns+eu@merchant.example  ',
        defaultLanguage: 'de', enabledLanguages: ['de', 'en'], withdrawalDays: 45,
    };
    const page = storefront({ settings });
    await page.button.fire('click');
    for (const language of ['de', 'en']) {
        if (language === 'en') await page.modal.select.fire('change', { target: { value: language } });
        const [terms, privacy, support] = page.modal.querySelectorAll('a');
        const copy = translations[language];
        assert.equal(terms.href, 'https://shop.example/policies/terms-of-service?region=eu&lang=de#return');
        assert.equal(privacy.href, settings.privacyPageUrl);
        for (const anchor of [terms, privacy]) {
            assert.equal(anchor.target, '_blank');
            assert.match(anchor.rel, /\bnoopener\b/);
        }
        assert.equal(page.modal.querySelectorAll('p')[1].textContent, `${copy.terms} · ${copy.privacy}`);
        assert.equal(page.modal.querySelectorAll('p')[2].textContent, `${copy.contact}: Returns+eu@merchant.example`);
        assert.equal(decodeURIComponent(support.href), 'mailto:Returns+eu@merchant.example');
        assert.equal(support.textContent, settings.supportEmail.trim());
        assert.equal(page.modal.select.children.find((option) => option.selected).value, language);
        const form = page.modal.form;
        assert.ok(form.fields.every((field) => field.required));
        assert.equal(form.fields[0].autocomplete, 'name');
        assert.equal(form.fields[1].type, 'email');
        assert.equal(form.fields[2].autocomplete, 'off');
        assert.equal(form.querySelector('textarea').name, 'reason');
        assert.equal(form.querySelector('textarea').rows, 4);
        assert.equal(form.querySelector('textarea').placeholder, copy.reason);
        assert.equal(page.modal.close.type, 'button');
        assert.match(form.style.cssText, /display:\s*grid/);
    }
    const form = page.modal.form;
    await page.modal.fire('click');
    assert.equal(page.modal.style.display, 'none');
    await page.button.fire('click');
    assert.equal(page.modal.form, form);
    assert.equal(page.requests.length, 2, 'reopening rechecks availability without replacing an eligible form');
    assert.equal(form.events.submit.length, 1);
});

test('policy URL parsing preserves ordinary relative, localized and external web links', async () => {
    for (const [legalPageUrl, expected] of [
        ['../pages/terms', 'https://shop.example/de/pages/terms'],
        ['#legal', 'https://shop.example/de/products/item#legal'],
        ['?page=policy', 'https://shop.example/de/products/item?page=policy'],
        ['/fr/confidentialité', 'https://shop.example/fr/confidentialit%C3%A9'],
        ['http://merchant.example/policy', 'http://merchant.example/policy'],
        ['HTTPS://Merchant.Example:8443/a%20b', 'https://merchant.example:8443/a%20b'],
    ]) {
        const page = storefront({ settings: { legalPageUrl } });
        await page.button.fire('click');
        assert.equal(page.modal.querySelector('a').href, expected);
    }
});

test('support aliases and international addresses are displayed literally with only one encoded recipient', async () => {
    for (const address of ["o'brien+help@example.com", 'équipe@bücher.example', 'customer&care@example.eu']) {
        const page = storefront({ settings: { supportEmail: address } });
        await page.button.fire('click');
        const [link] = page.modal.querySelectorAll('a');
        assert.equal(link.textContent, address);
        assert.equal(decodeURIComponent(link.href), 'mailto:' + address);
        assert.doesNotMatch(link.href, /[?&#]/);
    }
});

test('floating theme styles and modal controls are independent of settings content', async () => {
    for (const position of ['bottom-left', 'bottom-right', 'bottom-center']) {
        const page = storefront({
            floating: true,
            dataset: { position, bottomOffset: '45', sideOffset: '35', buttonBg: '#123456', buttonText: '#ffffee' },
            settings: { enabledLanguages: ['fr', ['de'], 'unavailable'], supportEmail: '<div>invalid</div>' },
        });
        assert.equal(page.wrapper.style.bottom, '45px');
        if (position === 'bottom-center') {
            assert.equal(page.wrapper.style.left, '50%');
            assert.equal(page.wrapper.style.transform, 'translateX(-50%)');
        } else {
            assert.equal(page.wrapper.style[position.split('-')[1]], '35px');
        }
        assert.equal(page.button.style.background, '#123456');
        assert.equal(page.button.style.color, '#ffffee');
        await page.button.fire('click');
        assert.equal(page.modal.select, null);
        assert.equal(page.modal.lang, 'fr');
        assert.equal(page.modal.style.display, 'block');
        assert.equal(page.modal.querySelector('a'), null);
        await page.modal.close.fire('click');
        assert.equal(page.modal.style.display, 'none');
    }
});

test("both launchers keep localized withdrawal help available without collecting personal data", async () => {
    for (const language of languages) {
        for (const floating of [false, true]) {
            const settings = {
                withdrawalAvailable: false, defaultLanguage: language, enabledLanguages: languages,
                supportEmail: "returns+eu@example.invalid", legalPageUrl: "/pages/withdrawals",
                privacyPageUrl: "javascript:void(0)",
            };
            const page = storefront({ settings, floating });
            await page.button.fire("click");
            assert.equal(page.modal.style.display, "block");
            assert.equal(page.modal.form, null);
            assert.equal(page.modal.querySelector("input"), null);
            assert.equal(page.modal.querySelector("textarea"), null);
            assert.equal(page.modal.querySelector("p").textContent, translations[language].withdrawalUnavailable);
            assert.deepEqual(page.modal.querySelectorAll("a").map(a => a.href), [
                "https://shop.example/pages/withdrawals", "mailto:returns%2Beu@example.invalid",
            ]);
            await page.modal.select.fire("change", { target: { value: "de" } });
            assert.equal(page.modal.form, null);
            assert.equal(page.modal.querySelector("p").textContent, translations.de.withdrawalUnavailable);
            assert.equal(page.requests.length, 1);
            assert.equal(page.requests[0].options.cache, "no-store");
            assert.equal(page.requests[0].options.body, undefined);
            await page.modal.close.fire("click");
            settings.withdrawalAvailable = true;
            await page.button.fire("click");
            assert.ok(page.modal.form);
            assert.equal(page.requests.length, 2);
        }
    }
});

test("unverified, unavailable and malformed eligibility never show a form or an unsafe contact", async () => {
    for (const withdrawalAvailable of [undefined, null, 1, "true", false, {}]) {
        const page = storefront({ settings: {
            withdrawalAvailable, supportEmail: "one@example.invalid?cc=two@example.invalid",
            legalPageUrl: "javascript:void(0)", privacyPageUrl: "//example.invalid/",
        } });
        await page.button.fire("click");
        assert.equal(page.modal.form, null);
        assert.equal(page.modal.querySelector("a"), null);
        assert.equal(page.modal.querySelector("p").textContent, translations.en.withdrawalUnavailable);
    }
    const offline = storefront({ failSettings: true });
    await offline.button.fire("click");
    assert.equal(offline.modal.form, null);
    assert.equal(offline.modal.querySelector("p").textContent, translations.en.withdrawalUnavailable);
});

test("a closed form cannot be reopened after eligibility changes", async () => {
    const settings = { withdrawalAvailable: true };
    const page = storefront({ settings });
    await page.button.fire("click");
    assert.ok(page.modal.form);
    await page.modal.close.fire("click");
    settings.withdrawalAvailable = false;
    await page.button.fire("click");
    assert.equal(page.modal.form, null);
    assert.equal(page.modal.querySelector("p").textContent, translations.en.withdrawalUnavailable);
    assert.ok(page.requests.every(r => r.options.body === undefined));
});

test("an open form rechecks eligibility before reading any fields and never posts on a policy change", async () => {
    const settings = { withdrawalAvailable: true, defaultLanguage: "de" };
    const page = storefront({ settings });
    await page.button.fire("click");
    const form = page.modal.form;
    Object.defineProperty(form, "values", { get() { assert.fail("Customer fields were read"); } });
    settings.withdrawalAvailable = false;
    await form.fire("submit");
    assert.equal(page.modal.form, null);
    assert.equal(page.modal.querySelector("p").textContent, translations.de.withdrawalUnavailable);
    assert.equal(page.requests.length, 2);
    assert.ok(page.requests.every(r => r.url.endsWith("/settings") && r.options.body === undefined));
});

test("a policy change during submission shows contact options without success, retry or echoed server text", async () => {
    const page = storefront({ settings: { supportEmail: "help@example.invalid" } });
    await page.button.fire("click");
    page.respond({ ok: false, data: { code: "WITHDRAWAL_UNAVAILABLE", error: "private" } });
    await page.modal.form.fire("submit");
    assert.equal(page.modal.form, null);
    assert.equal(page.modal.querySelector("p").textContent, translations.en.withdrawalUnavailable);
    assert.equal(page.modal.querySelector("a").href, "mailto:help@example.invalid");
    assert.equal(page.requests.filter(r => r.options.method === "POST").length, 1);
});

test('page and floating blocks coexist without sharing selected-language state', async () => {
    const roots = [new Element(), new Element()];
    roots[0].dataset = { locale: 'fr', buttonLabel: 'EU Withdrawal Request' };
    roots[1].dataset = { locale: 'fr', buttonLabel: 'EU Withdrawal Request' };
    roots[1].classList.contains = () => true;
    const body = new Element('body');
    const context = vm.createContext({
        document: { querySelectorAll: () => roots, createElement: (tag) => new Element(tag), body },
        console: { log() {}, error() {} },
        fetch: async () => ({ ok: true, json: async () => ({ withdrawalAvailable: true, defaultLanguage: 'fr', enabledLanguages: ['fr', 'de'] }) }),
    });
    vm.runInContext(asset, context);
    vm.runInContext(asset, context);
    assert.equal(roots[0].children.length, 1);
    assert.equal(body.children.length, 3);
    const pageButton = roots[0].children[0].children[0];
    const floatingButton = body.children[1].children[0];
    const pageModal = body.children[0];
    const floatingModal = body.children[2];
    await pageButton.fire('click');
    await floatingButton.fire('click');
    await pageModal.select.fire('change', { target: { value: 'de' } });
    assert.equal(pageModal.lang, 'de');
    assert.equal(floatingModal.lang, 'fr');
    assert.equal(pageButton.textContent, translations.de.launcher);
    assert.equal(floatingButton.textContent, translations.fr.launcher);
});
