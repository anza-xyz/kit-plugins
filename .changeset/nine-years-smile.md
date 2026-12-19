---
'@solana/kit-plugin-rpc': patch
---

Reject non-positive `maxConcurrency` values when installing RPC executors so queued transactions cannot hang indefinitely.
