// Import before the application modules in executable entry points only.
// Preserve fail-stop behavior without printing arbitrary rejection/exception
// objects (including request bodies and nested causes) to stderr.
import { writeSync } from "node:fs";
import { diagnosticCode } from "./diagnostics.js";

// Express, body-parser and Prisma can independently dump URLs, bodies or
// queries via DEBUG. Set this before loading those modules or dotenv.
process.env.DEBUG = "";

function stop(error, origin) {
    try {
        writeSync(2, JSON.stringify({
            level: "error",
            event: origin === "unhandledRejection" ? "process.rejection" : "process.exception",
            code: diagnosticCode(error),
        }) + "\n");
    } finally {
        process.exit(1);
    }
}

process.on("uncaughtException", stop);
process.on("unhandledRejection", error => stop(error, "unhandledRejection"));
