import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const primary = fileURLToPath(new URL("./ultraagent.mjs", import.meta.url));
const recovered = fileURLToPath(new URL("./ultraagent-recovered.mjs", import.meta.url));

export const ultraagentEntry = existsSync(primary) || !existsSync(recovered) ? primary : recovered;
