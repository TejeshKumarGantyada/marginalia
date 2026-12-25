// Puts the offline dictionary next to the server-less site (last step of `npm run build:site`).
import { cpSync, existsSync } from "node:fs";
const from = new URL("../data/dictionary/", import.meta.url);
if (!existsSync(new URL("index.json", from))) {
  console.error("No dictionary found: run tools/build_dictionary.py first");
  process.exit(1);
}
cpSync(from, new URL("./dist-site/dict/", import.meta.url), { recursive: true });
console.log("dictionary copied to dist-site/dict");
