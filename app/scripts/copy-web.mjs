// 저장소 루트의 웹 파일(index·방침·약관·지원)을 Capacitor www/ 로 복사
import { mkdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(appDir, "..");
const www = join(appDir, "www");
mkdirSync(www, { recursive: true });
for (const f of ["index.html", "privacy.html", "terms.html", "support.html"]) {
  copyFileSync(join(root, f), join(www, f));
}
console.log("copied web files → www/");
