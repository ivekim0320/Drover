// 드로버 웹앱 빌드: app/src/drover.jsx → 저장소 루트 index.html (Netlify 배포본 = 앱 내장본)
// - React와 Capacitor JS까지 한 파일에 넣는다 (CDN 의존 없음)
// - <head>는 기존 index.html의 것을 그대로 재사용
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");
const rootIndex = join(appDir, "..", "index.html");
const tmpDir = join(appDir, ".build");
mkdirSync(tmpDir, { recursive: true });

// 1) 진입점: 소스의 default export를 화면에 붙이는 코드 추가
let src = readFileSync(join(appDir, "src", "drover.jsx"), "utf8");
src = src.replace("export default function Budget", "function Budget");
src += '\n\nimport { createRoot } from "react-dom/client";\ncreateRoot(document.getElementById("root")).render(<Budget />);\n';
const entry = join(appDir, "src", ".entry.jsx");
writeFileSync(entry, src);

// 2) 번들
const out = await build({
  entryPoints: [entry],
  bundle: true,
  minify: true,
  format: "iife",
  loader: { ".jsx": "jsx" },
  define: { "process.env.NODE_ENV": '"production"' },
  write: false,
  logLevel: "warning",
});
const bundle = out.outputFiles[0].text;

// 3) 기존 index.html의 <head>…<div id="root"> 부분 재사용
const head = readFileSync(rootIndex, "utf8").split("  <script>")[0];
const html = head + "  <script>\n" + bundle + "\n  </script>\n</body>\n</html>\n";
writeFileSync(rootIndex, html);
console.log("index.html", html.length, "bytes");
