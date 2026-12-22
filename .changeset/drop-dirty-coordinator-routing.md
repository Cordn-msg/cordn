---
"@cordn/core": minor
"@cordn/cli": minor
---

Remove the accidentally merged `coordinator_routing` trailing group-metadata field from `@cordn/core` (it belongs to the unmerged coordinator-handoff work). Group metadata is encoded in the legacy five-field v1 layout again, so older CLI and web decoders can read new groups; decoding still ignores unknown trailing fields, including groups written while the empty field was emitted.
