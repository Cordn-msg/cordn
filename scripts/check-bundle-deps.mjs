// The image ships only `pnpm deploy --filter=@cordn/server --prod`, whose tree
// matches server dependencies. The bundle marks every bare import external and
// inlines @cordn/* from source, so a package imported by inlined code but not
// declared by the server is missing at runtime — it starts fine in the
// workspace, where hoisting hides it.
import { readFileSync } from "node:fs";

const root = new URL("..", import.meta.url);
const bundle = readFileSync(new URL("dist/main.js", root), "utf8");
const { dependencies = {} } = JSON.parse(
  readFileSync(new URL("packages/server/package.json", root), "utf8"),
);

const imported = new Set();
for (const match of bundle.matchAll(/from\s*["']([^"']+)["']/g)) {
  const specifier = match[1];
  if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;
  imported.add(
    specifier.startsWith("@")
      ? specifier.split("/").slice(0, 2).join("/")
      : specifier.split("/")[0],
  );
}

const missing = [...imported].filter((name) => !(name in dependencies));
if (missing.length > 0) {
  console.error(
    `Bundle imports packages the server does not deploy: ${missing.join(", ")}`,
  );
  process.exit(1);
}

console.log(`bundle externals covered by @cordn/server: ${imported.size}`);
