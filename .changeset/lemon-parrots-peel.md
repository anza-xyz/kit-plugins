---
'@solana/kit-plugin-rpc': minor
---

Add a `maxRequestsPerSecond` option to `solanaRpcConnection`, `solanaRpc` and its cluster-specific variants, so apps can stay under the rate limit of their RPC provider. When set, requests made through `client.rpc` over the limit are queued and sent in order as soon as the limit allows it. Defaults to no limit.

```ts
const client = createClient()
    .use(payer(myPayer))
    .use(solanaRpc({ maxRequestsPerSecond: 10, rpcUrl: 'https://api.mainnet-beta.solana.com' }));
```
