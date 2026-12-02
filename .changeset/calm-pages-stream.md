---
"@cordn/core": patch
"@cordn/cli": patch
"@cordn/server": patch
---

Add opt-in count- and byte-bounded pagination to `msg_fetch_many` and `kp_list`, with self-contained continuations and transparent CLI page collection. Preserve legacy complete responses when `limit` is omitted, cap multi-group fan-out, and leave transport fragmentation entirely to the SDK by writing one newline-delimited record per CEP-41 write.
