---
'@solana/kit-plugin-wallet': patch
---

Identify wallets by their underlying `Wallet` rather than their name, since wallet names aren't unique. When several registered wallets shared a name, the store could miss account switches and revocations from the connected wallet, stay connected after it unregistered, complete a connect to a wallet that unregistered during its prompt, or disconnect the connected wallet when asked to disconnect another wallet with the same name.
