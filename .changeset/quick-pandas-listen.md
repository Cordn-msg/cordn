---
"@cordn/coordinator": patch
"@cordn/server": patch
---

Return bounded `kp_list` pages newest-first, so a client that asks for the latest key packages gets the ones people can actually be invited with. Legacy no-limit responses keep their ascending storage order, and descending continuations page downward from the last returned sequence.
