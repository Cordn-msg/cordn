// The Docker workflow publishes on `v*` tags. @cordn/server is private, so
// `changeset publish` never tags it; derive the deploy tag from its manifest.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(
  readFileSync(new URL("../packages/server/package.json", import.meta.url)),
);
const tag = `v${version}`;

try {
  execFileSync("git", ["rev-parse", "--verify", `refs/tags/${tag}`], {
    stdio: "ignore",
  });
  console.log(`${tag} already exists`);
} catch {
  execFileSync("git", ["tag", "-a", tag, "-m", tag], { stdio: "inherit" });
  console.log(`tagged ${tag}`);
}
