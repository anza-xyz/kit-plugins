---
'@solana/kit-plugin-wallet': patch
---

Reject transactions before contacting a connected wallet when its signing feature does not declare support for their version. The error lists the wallet's supported versions when available.
