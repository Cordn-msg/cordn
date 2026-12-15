---
"@cordn/core": minor
"@cordn/cli": minor
---

Add coordinator contracts for live group signals: `msg_post_live` and the batched `msg_post_live_many` (at most 500 items, 1 MiB combined decoded payload), plus the optional `include_live` flag on `msg_sub_many` and the cursorless `live` frame schema. `@cordn/core` also provides the shared live-signal codec, MLS leaf-signature attribution, sealed payload helpers, and lease/timeout state engine. The CLI exposes `PostLiveGroupMessage` / `PostLiveGroupMessages`, decodes live frames from `msg_sub_many` streams, and adds `CliSession` presence heartbeats, typing, and call-presence methods plus live-state events.
