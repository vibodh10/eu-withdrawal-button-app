(function () {
    const roots = document.querySelectorAll(
        '.eu-withdrawal-button-root, .eu-withdrawal-floating-root'
    );

    roots.forEach((root) => {
        if (root.dataset.euWithdrawalInitialized === "true") {
            return;
        }

        root.dataset.euWithdrawalInitialized = "true";

        const appUrl = root.dataset.appUrl;
        const shopDomain = root.dataset.shopDomain;
        const locale = root.dataset.locale || 'en';
        const buttonLabel = root.dataset.buttonLabel;
        const defaultButtonLabels = ['EU Withdrawal Request', 'Exercise your right to withdraw'];
        const customButtonLabel = buttonLabel && !defaultButtonLabels.includes(buttonLabel);
        const isFloating = root.classList.contains('eu-withdrawal-floating-root');
        const position = root.dataset.position || 'bottom-right';
        const bottomOffset = Number(root.dataset.bottomOffset || 24);
        const sideOffset = Number(root.dataset.sideOffset || 24);
        const buttonBg = root.dataset.buttonBg || '#0041c2';
        const buttonText = root.dataset.buttonText || '#fff';

        const wrapper = document.createElement('div');

        if (isFloating) {
            wrapper.style.position = 'fixed';
            wrapper.style.zIndex = '9998';
            wrapper.style.bottom = `${bottomOffset}px`;

            if (position === 'bottom-left') {
                wrapper.style.left = `${sideOffset}px`;
            } else if (position === 'bottom-center') {
                wrapper.style.left = '50%';
                wrapper.style.transform = 'translateX(-50%)';
            } else {
                wrapper.style.right = `${sideOffset}px`;
            }
        } else {
            wrapper.style.margin = '0';
        }

        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = customButtonLabel
            ? buttonLabel
            : translationForLanguage(normaliseLanguage(locale)).launcher;
        button.style.padding = '12px 18px';
        button.style.borderRadius = '999px';
        button.style.border = `1px solid ${buttonBg}`;
        button.style.background = buttonBg;
        button.style.color = buttonText;
        button.style.cursor = 'pointer';
        button.style.boxShadow = isFloating ? '0 8px 24px rgba(0,0,0,.18)' : 'none';
        button.style.fontWeight = '600';

        const modal = document.createElement('div');
        modal.style.display = 'none';
        modal.style.position = 'fixed';
        modal.style.inset = '0';
        modal.style.background = 'rgba(0,0,0,.5)';
        modal.style.zIndex = '9999';

        // 🧠 SETTINGS (will be fetched)
        let settings = {
            withdrawalAvailable: false,
            withdrawalDays: 14,
            legalPageUrl: null,
            privacyPageUrl: null,
            supportEmail: null,
            showPoweredBy: true,
            poweredByText: "Powered by GL6",
            defaultLanguage: "en",
            enabledLanguages: ["en", "de"]
        };

        let currentLanguage = "en";

        function normaliseLanguage(code) {
            return String(code || "en").toLowerCase().split("-")[0];
        }

        function getEnabledLanguages() {
            const enabled = Array.isArray(settings.enabledLanguages)
                ? settings.enabledLanguages
                : ["en", "de"];

            return enabled.filter((code) => typeof code === "string" && Object.hasOwn(TRANSLATIONS, code));
        }

        function translationForLanguage(code) {
            return Object.hasOwn(TRANSLATIONS, code) ? TRANSLATIONS[code] : TRANSLATIONS.en;
        }

        function t(key) {
            const lang = translationForLanguage(currentLanguage);
            return lang[key] || TRANSLATIONS.en[key] || key;
        }

        // Only fixed tags and styles are constructed here. Settings and translations
        // go into text nodes or specific DOM properties, never an HTML template.
        function appendElement(parent, tag, cssText) {
            const element = document.createElement(tag);
            if (cssText) element.style.cssText = cssText;
            parent.appendChild(element);
            return element;
        }

        function updateLauncher() {
            if (!customButtonLabel) button.textContent = t("launcher");
        }

        function errorText(message) {
            const key = Object.hasOwn(ERROR_KEYS, message) ? ERROR_KEYS[message] : "genericError";
            return t(key);
        }

        function formatText(value) {
            return String(value || "").replaceAll("{days}", settings.withdrawalDays || 14);
        }

        function appendLanguageSelect(parent) {
            const enabled = getEnabledLanguages();
            if (enabled.length <= 1) return;

            const select = appendElement(parent, "select",
                "padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;background:#fff;font-size:14px;cursor:pointer;");
            select.setAttribute("data-language-select", "");
            select.setAttribute("aria-label", t("language"));
            for (const code of enabled) {
                const option = appendElement(select, "option");
                option.value = code;
                option.selected = code === currentLanguage;
                option.textContent = TRANSLATIONS[code].languageName || code.toUpperCase();
            }
        }

        async function loadSettings(keepLanguage = false) {
            try {
                const res = await fetch("/apps/eu-withdrawal/settings", { cache: "no-store" });
                if (!res.ok) throw new Error();

                const data = await res.json();
                settings = { ...settings, ...data, withdrawalAvailable: data?.withdrawalAvailable === true };
                if (keepLanguage) return;

                const enabled = getEnabledLanguages();

                const preferredLanguage = normaliseLanguage(
                    settings.defaultLanguage || locale || "en"
                );

                currentLanguage = enabled.includes(preferredLanguage)
                    ? preferredLanguage
                    : enabled.includes("en")
                        ? "en"
                        : enabled[0];
            } catch {
                settings.withdrawalAvailable = false;
                if (!keepLanguage) {
                    const themeLanguage = normaliseLanguage(locale);
                    currentLanguage = Object.hasOwn(TRANSLATIONS, themeLanguage) ? themeLanguage : "en";
                }
                console.error({ event: "storefront.settings.failed" });
            }
        }

        function policyUrl(value) {
            if (typeof value !== "string" || /[\u0000-\u001f\u007f\\<>"]/.test(value)) return null;
            const text = value.trim();
            if (!text || text.startsWith("//")) return null;
            if (/^https?:/i.test(text) && !/^https?:\/\/[^/]/i.test(text)) return null;

            try {
                // Resolve storefront paths as the browser would, then use only the
                // parsed URL. External destinations must specify a web scheme.
                const url = new URL(text, document.baseURI);
                if (url.protocol !== "https:" && url.protocol !== "http:") return null;
                if (url.username || url.password) return null;
                return url.href;
            } catch {
                return null;
            }
        }

        function supportAddress(value) {
            if (typeof value !== "string" || /[\u0000-\u001f\u007f]|%0[ad]/i.test(value)) return null;
            const address = value.trim();
            // A single mailbox, without a display name, recipient list or mail headers.
            const parts = address.split("@");
            if (parts.length !== 2) return null;
            const [local, domain] = parts;
            const labels = domain.split(".");
            const domainLabel = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?$/u;
            const mailboxPart = /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~-]+$/u;
            if (labels.length < 2 || !labels.every((label) => domainLabel.test(label))) return null;
            if (!local.split(".").every((part) => mailboxPart.test(part))) return null;

            // Keep aliases and international addresses as typed in the label.
            // Encode delimiters in the local part before building the mail link.
            return { address, href: "mailto:" + encodeURIComponent(local) + "@" + domain };
        }

        function appendCompliance(parent) {
            const paragraphStyle = "margin:6px 0 0;";
            if (settings.withdrawalAvailable) {
                appendElement(parent, "p", paragraphStyle).textContent = formatText(t("withdrawalNotice"));
            }

            let policies;
            for (const [value, key] of [[settings.legalPageUrl, "terms"], [settings.privacyPageUrl, "privacy"]]) {
                const href = policyUrl(value);
                if (!href) continue;
                if (policies) policies.append(" · ");
                else policies = appendElement(parent, "p", paragraphStyle);

                const link = appendElement(policies, "a");
                link.href = href;
                link.target = "_blank";
                link.rel = "noopener noreferrer";
                link.textContent = t(key);
            }

            const email = supportAddress(settings.supportEmail);
            if (email) {
                const contact = appendElement(parent, "p", paragraphStyle);
                contact.textContent = t("contact") + ": ";
                const link = appendElement(contact, "a");
                link.href = email.href;
                link.textContent = email.address;
            }
        }

        function buildModal() {
            modal.lang = currentLanguage || "en";
            updateLauncher();
            modal.replaceChildren();

            const panel = appendElement(modal, "div",
                "max-width:520px;margin:8vh auto;background:#fff;border-radius:16px;padding:24px;font-family:Arial,sans-serif;");
            const header = appendElement(panel, "div",
                "display:flex;justify-content:space-between;align-items:center;gap:16px;");
            appendElement(header, "h3", "margin:0;").textContent = t("heading");

            const controls = appendElement(header, "div", "display:flex;align-items:center;gap:8px;");
            appendLanguageSelect(controls);
            const close = appendElement(controls, "button",
                "border:0;background:transparent;font-size:24px;cursor:pointer;");
            close.type = "button";
            close.setAttribute("data-close", "");
            close.setAttribute("aria-label", t("close"));
            close.textContent = "×";

            if (!settings.withdrawalAvailable) {
                // Never create customer fields when eligibility is unknown.
                const notice = appendElement(panel, "p", "margin:16px 0;");
                notice.setAttribute("role", "status");
                notice.textContent = t("withdrawalUnavailable");
                appendCompliance(panel);
                return;
            }

            const form = appendElement(panel, "form", "margin-top:20px;display:grid;gap:12px;");
            form.setAttribute("data-form", "");
            const fieldStyle = "padding:12px;border:1px solid #ccc;border-radius:10px;";
            for (const [name, key] of [
                ["customerName", "name"], ["customerEmail", "email"],
                ["orderNumber", "orderNumber"], ["reason", "reason"],
            ]) {
                const field = appendElement(form, name === "reason" ? "textarea" : "input", fieldStyle);
                field.name = name;
                field.setAttribute("aria-label", t(key));
                field.placeholder = t(key);
                if (name === "reason") field.rows = 4;
                else field.required = true;
                if (name === "customerName") field.autocomplete = "name";
                if (name === "customerEmail") field.type = "email";
                if (name === "orderNumber") field.autocomplete = "off";
            }

            const compliance = appendElement(form, "div", "font-size:12px;color:#666;line-height:1.5;");
            appendCompliance(compliance);

            const submit = appendElement(form, "button",
                "padding:12px 18px;border-radius:999px;border:0;background:#0041c2;color:#fff;cursor:pointer;");
            submit.type = "submit";
            submit.textContent = t("submit");

            const status = appendElement(form, "p", "margin:0;font-size:14px;min-height:18px;");
            status.setAttribute("data-status", "");
            status.setAttribute("role", "status");
            status.setAttribute("aria-live", "polite");
        }

        button.addEventListener('click', async () => {
            const hasForm = Boolean(modal.querySelector("[data-form]"));
            await loadSettings(hasForm);
            if (!hasForm || !settings.withdrawalAvailable) {
                buildModal();
                attachModalEvents();
            }
            modal.style.display = 'block';
        });

        modal.addEventListener('click', (event) => {
            if (event.target === modal) modal.style.display = 'none';
        });

        function attachModalEvents() {
            modal.querySelector('[data-close]').addEventListener('click', () => {
                modal.style.display = 'none';
            });

            const languageSelect = modal.querySelector("[data-language-select]");

            if (languageSelect) {
                languageSelect.addEventListener("change", (event) => {
                    currentLanguage = event.target.value;
                    buildModal();
                    attachModalEvents();
                });
            }

            const formElement = modal.querySelector('[data-form]');
            if (!formElement) return;
            // Keep native required/email validation, using the selected form language
            // rather than the browser UI language for its validation bubble.
            formElement.querySelectorAll('input').forEach((input) => {
                input.addEventListener('input', () => input.setCustomValidity(""));
                input.addEventListener('invalid', () => {
                    const key = input.name === "customerEmail" ? "invalidEmail"
                        : input.name === "customerName" ? "requiredName" : "requiredOrderNumber";
                    input.setCustomValidity(t(key));
                });
            });

            formElement.addEventListener('submit', async (event) => {
                event.preventDefault();

                const form = event.currentTarget;
                const status = modal.querySelector('[data-status]');
                const submitBtn = form.querySelector('button[type="submit"]');

                if (submitBtn.disabled) return;
                submitBtn.disabled = true;
                status.style.color = '#666';
                status.textContent = t("submitting");

                // A modal can stay open across a policy change. Recheck before
                // reading the fields, independently of the server-side guard.
                await loadSettings(true);
                if (!settings.withdrawalAvailable) {
                    buildModal();
                    attachModalEvents();
                    return;
                }
                if (modal.querySelector('[data-form]') !== form) return;
                const formData = new FormData(form);
                const payload = Object.fromEntries(formData.entries());

                payload.customerName = String(payload.customerName || "").trim();
                payload.customerEmail = String(payload.customerEmail || "").trim();
                payload.orderNumber = String(payload.orderNumber || "").trim();
                payload.reason = String(payload.reason || "").trim();

                payload.locale = currentLanguage;
                payload.legalCopyVersion = 'v1';

                if (!payload.customerName) {
                    status.style.color = 'red';
                    status.textContent = t("requiredName");
                    submitBtn.disabled = false;
                    return;
                }

                if (!payload.customerEmail || !payload.customerEmail.includes("@")) {
                    status.style.color = 'red';
                    status.textContent = t("invalidEmail");
                    submitBtn.disabled = false;
                    return;
                }

                if (!payload.orderNumber) {
                    status.style.color = 'red';
                    status.textContent = t("requiredOrderNumber");
                    submitBtn.disabled = false;
                    return;
                }

                try {
                    const response = await fetch("/apps/eu-withdrawal/withdrawal-request", {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify(payload),
                    });

                    const data = await response.json();

                    if (!response.ok) {
                        if (data?.code === "WITHDRAWAL_UNAVAILABLE") {
                            settings.withdrawalAvailable = false;
                            buildModal();
                            attachModalEvents();
                            return;
                        }
                        status.style.color = 'red';
                        status.textContent = errorText(data.error);
                        return;
                    }

                    // ✅ SUCCESS
                    status.style.color = 'green';

                    if (data.duplicate) {
                        status.textContent = t("duplicate");
                    } else {
                        status.textContent =
                            `${t("success")} ${data.reference}`;
                    }

                    form.reset();

                    setTimeout(() => {
                        modal.style.display = 'none';
                    }, 2500);

                } catch {
                    console.error({ event: "storefront.withdrawal.failed" });

                    // 🔥 ONLY true network failures hit this
                    status.style.color = 'red';
                    status.textContent = t("connectionIssue");
                } finally {
                    submitBtn.disabled = false;
                }
            });
        }

        wrapper.appendChild(button);

        if (isFloating) {
            document.body.appendChild(wrapper);
        } else {
            root.appendChild(wrapper);
        }

        document.body.appendChild(modal);
    });
})();
