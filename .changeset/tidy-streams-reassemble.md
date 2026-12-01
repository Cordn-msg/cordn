---
'@cordn/cli': patch
'@cordn/server': patch
---

Fragment oversized CEP-41 group-message records before relay publication and reassemble newline-delimited records in the CLI. Backlog replay and live delivery now tolerate single MLS messages larger than strfry's 128 KiB WebSocket frame limit, while legacy complete-record chunks remain accepted.
