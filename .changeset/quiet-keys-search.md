---
"@cordn/core": minor
"@cordn/cli": minor
---

Add an opt-in `search` filter to `kp_list`: request the key packages of up to 500 exact identities, as hex pubkeys or NIP-19 `npub`s. The filter is exact, applies before pagination, and every continuation repeats it, so a filtered catch-up can never widen into the full list. `search` without `limit` still returns every match. The `cordn` CLI's `available-kps` command accepts the identities as positional arguments.
