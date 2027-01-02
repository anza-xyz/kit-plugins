---
'@solana/kit-plugin-rpc': minor
---

Add a buffer to the estimated loaded accounts data size limit of version 1 transactions, so they no longer fail when accounts grow between simulation and execution. The buffer defaults to 32 KiB or 10% of the estimate, whichever is greater, and can be customized with the new `getLoadedAccountsDataSizeLimitFromEstimate` option on `solanaRpc`, `rpcTransactionPlanSendingExecutor` and `rpcTransactionPlanSigningExecutor`.
