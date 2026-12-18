---
'@solana/kit-plugin-wallet': patch
---

Subscribe to `standard:events` changes for every registered wallet, even when several wallets share a name. Subscriptions were keyed by wallet name, so only the first wallet with a given name was subscribed, and account switches or revocations in a later wallet with the same name never reached the store.
