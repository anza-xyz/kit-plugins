import {
    ClientWithPayer,
    ClusterUrl,
    createDefaultRpcTransport,
    createSolanaRpc,
    createSolanaRpcFromTransport,
    createSolanaRpcSubscriptions,
    DefaultRpcSubscriptionsChannelConfig,
    DevnetUrl,
    extendClient,
    ExtendedClient,
    MainnetUrl,
    pipe,
    Rpc,
    RpcSubscriptions,
    SolanaRpcApiFromClusterUrl,
    SolanaRpcSubscriptionsApi,
    TestnetUrl,
} from '@solana/kit';

import { rpcAirdrop } from './airdrop';
import { rpcGetMinimumBalance } from './get-minimum-balance';
import { getRateLimitedTransport } from './rate-limited-transport';
import { rpcSubscriptionsConnection } from './rpc';
import { rpcTransactionPlanSendingExecutor, rpcTransactionPlanSigningExecutor } from './transaction-plan-executor';
import { rpcTransactionPlanner, TransactionPlannerConfig } from './transaction-planner';

/**
 * Configuration for {@link solanaRpcConnection}.
 *
 * Describes the Solana RPC and RPC Subscriptions endpoints and any optional
 * transport configuration to forward to {@link createSolanaRpc} and
 * {@link createSolanaRpcSubscriptions}.
 *
 * @typeParam TClusterUrl - The type of the RPC endpoint URL.
 *
 * @example
 * ```ts
 * const config: SolanaRpcConnectionConfig = {
 *     rpcUrl: 'https://api.mainnet-beta.solana.com',
 *     rpcSubscriptionsUrl: 'wss://api.mainnet-beta.solana.com',
 * };
 * ```
 */
export type SolanaRpcConnectionConfig<TClusterUrl extends ClusterUrl = ClusterUrl> = {
    /**
     * The maximum number of HTTP requests to send to the RPC endpoint in any
     * one second period. Must be a positive integer.
     *
     * Up to this many requests are sent immediately. Requests over the limit
     * are queued and sent in order, as soon as the limit allows it. Requests
     * that are aborted while queued do not count towards the limit. Identical
     * requests that Kit coalesces into a single HTTP request count once.
     *
     * The limit applies to everything that goes through `client.rpc`, including
     * the requests made by other plugins. It does not apply to RPC
     * Subscriptions.
     *
     * Defaults to no limit.
     */
    maxRequestsPerSecond?: number;
    /** Optional configuration forwarded to {@link createSolanaRpc}. */
    rpcConfig?: Parameters<typeof createSolanaRpc>[1];
    /** Optional configuration forwarded to {@link createSolanaRpcSubscriptions}. */
    rpcSubscriptionsConfig?: Parameters<typeof createSolanaRpcSubscriptions>[1];
    /**
     * URL of the Solana RPC Subscriptions endpoint.
     * Defaults to the `rpcUrl` with the protocol changed from `http` to `ws`.
     */
    rpcSubscriptionsUrl?: TClusterUrl;
    /** URL of the Solana RPC endpoint. */
    rpcUrl: TClusterUrl;
};

/**
 * Configuration for the Solana RPC plugins.
 *
 * @typeParam TClusterUrl - The type of the RPC endpoint URL.
 */
export type SolanaRpcConfig<TClusterUrl extends ClusterUrl = ClusterUrl> = SolanaRpcConnectionConfig<TClusterUrl> & {
    /**
     * Maps the estimated compute unit consumption from simulation to the compute
     * unit limit to set on the transaction, adding headroom to account for
     * variation between simulation and execution.
     *
     * By default, a function is used that adds a buffer on top of the estimate
     * of at least 300 compute units, or a margin that decays linearly from 10%
     * at low estimates to 2% at 500,000 compute units and above, whichever is
     * greater.
     *
     * The returned value is always capped at 1,400,000, the maximum number of
     * compute units allowed per transaction.
     */
    getComputeUnitLimitFromEstimate?: (estimatedComputeUnits: number) => number;
    /**
     * The maximum number of transactions handled concurrently by each
     * installed executor. This limits transaction execution in the sending
     * executor and transaction preparation and signing in the signing
     * executor. The executors maintain independent concurrency budgets.
     * Defaults to 10 for each executor.
     */
    maxConcurrency?: number;
    /**
     * Whether to skip the preflight simulation when sending transactions.
     *
     * When `false` (default), preflight is skipped only if a resource limit
     * estimation simulation was already performed for that transaction.
     *
     * When `true`, preflight is always skipped and the transaction is sent
     * directly to the validator.
     *
     * This is independent of `transactionConfig.estimateResourceLimits`:
     * disabling estimation does not disable preflight. Set both to send a
     * transaction with no simulation at all.
     *
     * Defaults to `false`.
     */
    skipPreflight?: boolean;
    /**
     * Options to configure how transaction messages are created, such as
     * choosing a transaction version, configuring priority fees, toggling
     * resource limit estimation, or limiting the number of instructions per
     * transaction. See {@link rpcTransactionPlanner}. This is the single source for
     * `estimateResourceLimits`, which is applied to both the planner and the
     * executor.
     */
    transactionConfig?: TransactionPlannerConfig;
};

/**
 * Enhances a client with a full Solana RPC setup including RPC connection,
 * RPC Subscriptions, minimum balance computation, transaction planning,
 * transaction signing, and transaction execution.
 *
 * The client must have a `payer` set before applying this plugin.
 *
 * @param config - Configuration for the Solana RPC connection.
 * @return A plugin that adds `client.rpc`, `client.rpcSubscriptions`,
 * `client.getMinimumBalance`, `client.planTransaction`, `client.planTransactions`,
 * `client.signTransaction`, `client.signTransactions`, `client.sendTransaction`
 * and `client.sendTransactions`.
 *
 * @example
 * ```ts
 * import { createClient } from '@solana/kit';
 * import { solanaRpc } from '@solana/kit-plugin-rpc';
 * import { payer } from '@solana/kit-plugin-signer';
 *
 * const client = createClient()
 *     .use(payer(myPayer))
 *     .use(solanaRpc({ rpcUrl: 'https://api.mainnet-beta.solana.com' }));
 * ```
 *
 * @see {@link solanaMainnetRpc}
 * @see {@link solanaDevnetRpc}
 * @see {@link solanaTestnetRpc}
 * @see {@link solanaLocalRpc}
 */
export function solanaRpc<TClusterUrl extends ClusterUrl>(config: SolanaRpcConfig<TClusterUrl>) {
    return <T extends ClientWithPayer>(client: T) =>
        pipe(
            client,
            solanaRpcConnection<TClusterUrl>(config),
            rpcGetMinimumBalance(),
            rpcTransactionPlanner(config.transactionConfig),
            rpcTransactionPlanSigningExecutor({
                estimateResourceLimits: config.transactionConfig?.estimateResourceLimits,
                getComputeUnitLimitFromEstimate: config.getComputeUnitLimitFromEstimate,
                maxConcurrency: config.maxConcurrency,
            }),
            rpcTransactionPlanSendingExecutor({
                estimateResourceLimits: config.transactionConfig?.estimateResourceLimits,
                getComputeUnitLimitFromEstimate: config.getComputeUnitLimitFromEstimate,
                maxConcurrency: config.maxConcurrency,
                skipPreflight: config.skipPreflight,
            }),
        );
}

/**
 * Enhances a client with a full Solana mainnet RPC setup.
 *
 * This is a convenience wrapper around {@link solanaRpc} that types the
 * connection as a mainnet URL, preventing accidental use of devnet-only
 * features such as airdrops.
 *
 * @param config - Configuration for the Solana RPC connection.
 * @return A plugin that applies {@link solanaRpc} with a mainnet URL type.
 *
 * @example
 * ```ts
 * import { createClient } from '@solana/kit';
 * import { solanaMainnetRpc } from '@solana/kit-plugin-rpc';
 * import { payer } from '@solana/kit-plugin-signer';
 *
 * const client = createClient()
 *     .use(payer(myPayer))
 *     .use(solanaMainnetRpc({ rpcUrl: 'https://api.mainnet-beta.solana.com' }));
 * ```
 *
 * @see {@link solanaRpc}
 * @see {@link solanaDevnetRpc}
 * @see {@link solanaTestnetRpc}
 * @see {@link solanaLocalRpc}
 */
export function solanaMainnetRpc(config: SolanaRpcConfig<string>) {
    return <T extends ClientWithPayer>(client: T) =>
        pipe(client, solanaRpc<MainnetUrl>(config as SolanaRpcConfig<MainnetUrl>));
}

/**
 * Enhances a client with a full Solana devnet RPC setup.
 *
 * This is a convenience wrapper around {@link solanaRpc} that defaults to
 * the public devnet endpoint and includes {@link rpcAirdrop} for requesting
 * SOL from the faucet.
 *
 * @param config - Optional configuration overrides. Defaults `rpcUrl` to
 * `https://api.devnet.solana.com`.
 * @return A plugin that applies {@link solanaRpc} with a devnet URL type
 * and airdrop support.
 *
 * @example
 * ```ts
 * import { createClient } from '@solana/kit';
 * import { solanaDevnetRpc } from '@solana/kit-plugin-rpc';
 * import { payerFromFile } from '@solana/kit-plugin-signer';
 *
 * const client = createClient()
 *     .use(payerFromFile("~/.config/solana/id.json"))
 *     .use(solanaDevnetRpc());
 * ```
 *
 * @see {@link solanaRpc}
 * @see {@link solanaMainnetRpc}
 * @see {@link solanaTestnetRpc}
 * @see {@link solanaLocalRpc}
 */
export function solanaDevnetRpc(config?: Partial<SolanaRpcConfig<string>>) {
    return <T extends ClientWithPayer>(client: T) =>
        pipe(
            client,
            solanaRpc<DevnetUrl>({
                ...config,
                rpcUrl: config?.rpcUrl ?? 'https://api.devnet.solana.com',
            } as SolanaRpcConfig<DevnetUrl>),
            rpcAirdrop(),
        );
}

/**
 * Enhances a client with a full Solana testnet RPC setup.
 *
 * This is a convenience wrapper around {@link solanaRpc} that defaults to
 * the public testnet endpoint and includes {@link rpcAirdrop} for requesting
 * SOL from the faucet.
 *
 * @param config - Optional configuration overrides. Defaults `rpcUrl` to
 * `https://api.testnet.solana.com`.
 * @return A plugin that applies {@link solanaRpc} with a testnet URL type
 * and airdrop support.
 *
 * @example
 * ```ts
 * import { createClient } from '@solana/kit';
 * import { solanaTestnetRpc } from '@solana/kit-plugin-rpc';
 * import { payerFromFile } from '@solana/kit-plugin-signer';
 *
 * const client = createClient()
 *     .use(payerFromFile("~/.config/solana/id.json"))
 *     .use(solanaTestnetRpc());
 * ```
 *
 * @see {@link solanaRpc}
 * @see {@link solanaMainnetRpc}
 * @see {@link solanaDevnetRpc}
 * @see {@link solanaLocalRpc}
 */
export function solanaTestnetRpc(config?: Partial<SolanaRpcConfig<string>>) {
    return <T extends ClientWithPayer>(client: T) =>
        pipe(
            client,
            solanaRpc<TestnetUrl>({
                ...config,
                rpcUrl: config?.rpcUrl ?? 'https://api.testnet.solana.com',
            } as SolanaRpcConfig<TestnetUrl>),
            rpcAirdrop(),
        );
}

const LOCAL_VALIDATOR_RPC_URL = 'http://127.0.0.1:8899';
const LOCAL_VALIDATOR_RPC_SUBSCRIPTIONS_URL = 'ws://127.0.0.1:8900';

// Lookup table for canonical solana-test-validator RPC endpoints, whose
// WebSocket listens on port 8900 rather than the RPC port 8899. The match is
// intentionally exact-string (not a hostname/port heuristic) to avoid silently
// rewriting user-customized validator setups that happen to use port 8899 —
// anything not in this table falls through to a plain protocol swap in
// {@link deriveRpcSubscriptionsUrl}.
const LOCAL_VALIDATOR_RPC_SUBSCRIPTIONS_URLS: { readonly [rpcUrl: string]: string } = {
    [LOCAL_VALIDATOR_RPC_URL]: LOCAL_VALIDATOR_RPC_SUBSCRIPTIONS_URL,
    'http://localhost:8899': 'ws://localhost:8900',
};

function deriveRpcSubscriptionsUrl(rpcUrl: string): string {
    return LOCAL_VALIDATOR_RPC_SUBSCRIPTIONS_URLS[rpcUrl] ?? rpcUrl.replace(/^http/, 'ws');
}

/**
 * Enhances a client with a full Solana local validator RPC setup.
 *
 * This is a convenience wrapper around {@link solanaRpc} that defaults to
 * `http://127.0.0.1:8899` for the RPC and `ws://127.0.0.1:8900` for
 * subscriptions, and includes {@link rpcAirdrop} for requesting SOL from
 * the faucet.
 *
 * @param config - Optional configuration overrides.
 * @return A plugin that applies {@link solanaRpc} with localhost defaults
 * and airdrop support.
 *
 * @example
 * ```ts
 * import { createClient } from '@solana/kit';
 * import { solanaLocalRpc } from '@solana/kit-plugin-rpc';
 * import { payerFromFile } from '@solana/kit-plugin-signer';
 *
 * const client = createClient()
 *     .use(payerFromFile("~/.config/solana/id.json"))
 *     .use(solanaLocalRpc());
 * ```
 *
 * @see {@link solanaRpc}
 * @see {@link solanaMainnetRpc}
 * @see {@link solanaDevnetRpc}
 * @see {@link solanaTestnetRpc}
 */
export function solanaLocalRpc(config?: Partial<SolanaRpcConfig<string>>) {
    return <T extends ClientWithPayer>(client: T) =>
        pipe(
            client,
            solanaRpc({
                ...config,
                rpcSubscriptionsUrl: config?.rpcSubscriptionsUrl ?? LOCAL_VALIDATOR_RPC_SUBSCRIPTIONS_URL,
                rpcUrl: config?.rpcUrl ?? LOCAL_VALIDATOR_RPC_URL,
            }),
            rpcAirdrop(),
        );
}

/**
 * Enhances a client with a Solana RPC connection and a Solana RPC Subscriptions
 * connection created from a cluster URL.
 *
 * This plugin creates both a Solana RPC using {@link createSolanaRpc} and Solana
 * RPC Subscriptions using {@link createSolanaRpcSubscriptions}, then installs
 * them on the client. When `rpcSubscriptionsUrl` is omitted, it is derived from
 * `rpcUrl` by swapping the `http`/`https` protocol for `ws`/`wss`. As a
 * convenience, the exact strings `http://127.0.0.1:8899` and
 * `http://localhost:8899` (the canonical `solana-test-validator` RPC
 * endpoints) are rewritten to their matching subscriptions port `8900`. The
 * match is exact-string only — any other host, scheme, or port (including
 * `https://localhost:8899` or `http://0.0.0.0:8899`) is left untouched. Pass
 * `rpcSubscriptionsUrl` explicitly when your RPC and WebSocket endpoints use
 * different ports.
 *
 * @param config - Configuration describing the RPC and subscriptions endpoints.
 * @return A plugin that adds `client.rpc` and `client.rpcSubscriptions`.
 * @throws If `maxRequestsPerSecond` is provided and is not a positive integer.
 *
 * @example
 * ```ts
 * import { createClient } from '@solana/kit';
 * import { solanaRpcConnection } from '@solana/kit-plugin-rpc';
 *
 * const client = createClient().use(solanaRpcConnection({ rpcUrl: 'https://api.mainnet-beta.solana.com' }));
 * const { value: latestBlockhash } = await client.rpc.getLatestBlockhash().send();
 * ```
 *
 * @example
 * Narrowing the RPC API to a specific cluster using `mainnet`, `devnet`, or
 * `testnet` helpers from `@solana/kit`:
 *
 * ```ts
 * import { createClient, mainnet } from '@solana/kit';
 * import { solanaRpcConnection } from '@solana/kit-plugin-rpc';
 *
 * const client = createClient().use(
 *     solanaRpcConnection({ rpcUrl: mainnet('https://api.mainnet-beta.solana.com') }),
 * );
 * ```
 *
 * @example
 * Staying under the rate limit of an RPC provider:
 *
 * ```ts
 * const client = createClient().use(
 *     solanaRpcConnection({ maxRequestsPerSecond: 10, rpcUrl: 'https://api.mainnet-beta.solana.com' }),
 * );
 * ```
 *
 * @see {@link SolanaRpcConnectionConfig}
 * @see {@link solanaRpc}
 */
export function solanaRpcConnection<TClusterUrl extends ClusterUrl>(config: SolanaRpcConnectionConfig<TClusterUrl>) {
    const rpc =
        config.maxRequestsPerSecond === undefined
            ? createSolanaRpc<TClusterUrl>(config.rpcUrl, config.rpcConfig)
            : createSolanaRpcFromTransport(
                  getRateLimitedTransport(
                      createDefaultRpcTransport<TClusterUrl>({ url: config.rpcUrl, ...config.rpcConfig }),
                      config.maxRequestsPerSecond,
                  ),
              );
    const rpcSubscriptionsUrl = config.rpcSubscriptionsUrl ?? (deriveRpcSubscriptionsUrl(config.rpcUrl) as TClusterUrl);
    const rpcSubscriptions = createSolanaRpcSubscriptions<TClusterUrl>(
        rpcSubscriptionsUrl,
        config.rpcSubscriptionsConfig,
    );
    return <T extends object>(
        client: T,
    ): ExtendedClient<
        T,
        {
            rpc: Rpc<SolanaRpcApiFromClusterUrl<TClusterUrl>>;
            rpcSubscriptions: RpcSubscriptions<SolanaRpcSubscriptionsApi>;
        }
    > => extendClient(client, { rpc, rpcSubscriptions });
}

/**
 * Enhances a client with a Solana RPC Subscriptions connection created from a cluster URL.
 *
 * @param url - The URL of the Solana cluster.
 * @param config - Optional configuration forwarded to {@link createSolanaRpcSubscriptions}.
 * @return A plugin that adds `client.rpcSubscriptions`.
 *
 * @deprecated {@link solanaRpcConnection} now installs both `rpc` and
 * `rpcSubscriptions`, so this dedicated helper is no longer needed. If you only
 * need subscriptions, inline a call to `extendClient` using
 * {@link createSolanaRpcSubscriptions}:
 *
 * ```ts
 * // Before
 * const client = createClient()
 *     .use(solanaRpcSubscriptionsConnection('wss://api.mainnet-beta.solana.com'));
 *
 * // After — full Solana RPC + subscriptions setup in a single plugin
 * const client = createClient()
 *     .use(solanaRpcConnection({ rpcUrl: 'https://api.mainnet-beta.solana.com' }));
 *
 * // Or — subscriptions only
 * import { createSolanaRpcSubscriptions, extendClient } from '@solana/kit';
 *
 * const rpcSubscriptions = createSolanaRpcSubscriptions('wss://api.mainnet-beta.solana.com');
 * const client = createClient().use(c => extendClient(c, { rpcSubscriptions }));
 * ```
 */
export function solanaRpcSubscriptionsConnection<TClusterUrl extends ClusterUrl>(
    url: TClusterUrl,
    config?: Parameters<typeof createSolanaRpcSubscriptions<TClusterUrl>>[1],
) {
    return rpcSubscriptionsConnection(createSolanaRpcSubscriptions<TClusterUrl>(url, config));
}

/**
 * Enhances a client with Solana RPC and RPC Subscriptions capabilities.
 *
 * @deprecated Use {@link solanaRpcConnection} instead.
 * ```ts
 * // Before
 * const client = createClient().use(rpc('https://api.mainnet-beta.solana.com'));
 *
 * // After
 * const client = createClient()
 *     .use(solanaRpcConnection({ rpcUrl: 'https://api.mainnet-beta.solana.com' }));
 * ```
 */
export function rpc<TClusterUrl extends ClusterUrl>(
    url: TClusterUrl,
    rpcSubscriptionsConfig?: DefaultRpcSubscriptionsChannelConfig<TClusterUrl>,
) {
    const rpc = createSolanaRpc(url);
    const rpcSubscriptionsUrl = rpcSubscriptionsConfig?.url ?? deriveRpcSubscriptionsUrl(url);
    const rpcSubscriptions = createSolanaRpcSubscriptions(rpcSubscriptionsUrl, rpcSubscriptionsConfig);
    return <T extends object>(client: T) => extendClient(client, { rpc, rpcSubscriptions });
}

/**
 * Enhances a client with Solana RPC and RPC Subscriptions capabilities
 * using a local validator.
 *
 * @deprecated Use {@link solanaRpcConnection} or {@link solanaLocalRpc} instead.
 * ```ts
 * // Before
 * const client = createClient().use(localhostRpc());
 *
 * // After
 * const client = createClient()
 *     .use(solanaRpcConnection({
 *         rpcUrl: 'http://127.0.0.1:8899',
 *         rpcSubscriptionsUrl: 'ws://127.0.0.1:8900',
 *     }));
 * ```
 */
export function localhostRpc(url?: string, rpcSubscriptionsConfig?: DefaultRpcSubscriptionsChannelConfig<string>) {
    return rpc<string>(
        url ?? LOCAL_VALIDATOR_RPC_URL,
        rpcSubscriptionsConfig ?? { url: LOCAL_VALIDATOR_RPC_SUBSCRIPTIONS_URL },
    );
}
