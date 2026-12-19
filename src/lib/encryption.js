import crypto from "crypto";

const ALGORITHM = "aes-256-gcm";

function getEncryptionKey() {
    const encodedKey =
        process.env.SMTP_ENCRYPTION_KEY;

    if (!encodedKey) {
        throw new Error(
            "SMTP_ENCRYPTION_KEY is not configured"
        );
    }

    const key = Buffer.from(
        encodedKey,
        "base64"
    );

    if (key.length !== 32) {
        throw new Error(
            "SMTP_ENCRYPTION_KEY must be a base64-encoded 32-byte key"
        );
    }

    return key;
}

// Previous three-part ciphertexts have no authenticated recipient. Their
// original destination cannot be recovered from the mutable Shop settings.
export function isBoundSecret(value) {
    return typeof value === "string" &&
        /^v2\.[A-Za-z0-9+/]{16}\.[A-Za-z0-9+/]{22}==\.[A-Za-z0-9+/]+={0,2}$/.test(value);
}

export function encryptSecret(value, identity) {
    if (!value || !identity) throw new Error("SMTP password and identity required");

    const key = getEncryptionKey();
    const iv = crypto.randomBytes(12);

    const cipher = crypto.createCipheriv(
        ALGORITHM,
        key,
        iv
    );
    cipher.setAAD(Buffer.from(identity, "utf8"));

    const encrypted = Buffer.concat([
        cipher.update(
            String(value),
            "utf8"
        ),
        cipher.final(),
    ]);

    const authTag = cipher.getAuthTag();

    return [
        "v2",
        iv.toString("base64"),
        authTag.toString("base64"),
        encrypted.toString("base64"),
    ].join(".");
}

export function decryptSecret(value, identity) {
    if (!identity || !isBoundSecret(value)) throw new Error("Invalid SMTP credential");
    const [, ivPart, authTagPart, encryptedPart] = value.split(".");

    const key = getEncryptionKey();

    const decipher =
        crypto.createDecipheriv(
            ALGORITHM,
            key,
            Buffer.from(ivPart, "base64"),
            { authTagLength: 16 }
        );
    decipher.setAAD(Buffer.from(identity, "utf8"));

    decipher.setAuthTag(
        Buffer.from(
            authTagPart,
            "base64"
        )
    );

    const decrypted = Buffer.concat([
        decipher.update(
            Buffer.from(
                encryptedPart,
                "base64"
            )
        ),
        decipher.final(),
    ]);

    return decrypted.toString("utf8");
}
