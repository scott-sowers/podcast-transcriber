import { config as loadDotEnv } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

loadDotEnv();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv({ path: path.resolve(__dirname, "..", ".env"), override: false });
