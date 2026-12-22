---
"@cordn/cli": minor
---

feat(cli): let sendMessage shape the inner event's kind and tags

`CliSession.sendMessage` always built its envelope with the defaults of
`createUnsignedCordnMessageEvent` (kind 9, no tags), so a library consumer that
wanted to carry another kind in the group — a NIP-25 reaction, a pin, a `p`-tag
mention — had no way to say so: only `sendMedia` set tags, and only its own
`imeta` tag.

- `sendMessage(groupAlias, content, options?)` takes the new OPTIONAL
  `SendMessageOptions` (`kind`, `tags`), forwarded to
  `createUnsignedCordnMessageEvent`. Omitted, the envelope is unchanged, so
  every existing caller behaves exactly as before.
- `SendMessageOptions` is exported from the `@cordn/cli` barrel.
- The parameter is optional _without_ a default, which keeps
  `sendMessage.length === 3` so a caller can feature-detect it by arity.
