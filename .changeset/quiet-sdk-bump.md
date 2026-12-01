---
"@cordn/cli": patch
"@cordn/server": patch
---

Bump `@contextvm/sdk` to `^0.14.4`, which splits CEP-41 chunks against the complete published event and refuses permanently oversized events instead of retrying forever. Also align `zod` on `^4.6.7` so the workspace resolves a single `@contextvm/mcp-sdk` instance.
