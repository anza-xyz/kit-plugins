import {
    type Address,
    assertOffchainMessageV1Equal,
    bytesEqual,
    compileOffchainMessageV1Envelope,
    getAddressEncoder,
    getOffchainMessageDecoder,
    getPublicKeyFromAddress,
    getTransactionVersionDecoder,
    isSignatureBytes,
    isTransactionModifyingSigner,
    isTransactionSendingSigner,
    type OffchainMessage,
    type OffchainMessageEnvelope,
    type ReadonlyUint8Array,
    type SignatureBytes,
    SOLANA_ERROR__OFFCHAIN_MESSAGE__ADDRESSES_CANNOT_SIGN_OFFCHAIN_MESSAGE,
    SOLANA_ERROR__OFFCHAIN_MESSAGE__CONTENT_DOES_NOT_MATCH_EXPECTED,
    SOLANA_ERROR__OFFCHAIN_MESSAGE__SIGNATURE_VERIFICATION_FAILURE,
    SOLANA_ERROR__OFFCHAIN_MESSAGE__UNEXPECTED_VERSION,
    SOLANA_ERROR__OFFCHAIN_MESSAGE__VERSION_NUMBER_NOT_SUPPORTED,
    SOLANA_ERROR__WALLET__ACCOUNT_NOT_AVAILABLE,
    SOLANA_ERROR__WALLET__FEATURE_VERSION_UNSUPPORTED,
    SOLANA_ERROR__WALLET__INVALID_NUMBER_OF_OUTPUTS,
    SOLANA_ERROR__WALLET__NOT_CONNECTED,
    SolanaError,
    type Transaction,
    verifySignature,
} from '@solana/kit';
import { createSignerFromWalletAccount } from '@solana/wallet-account-signer';
import {
    SolanaSignAndSendTransaction,
    type SolanaSignAndSendTransactionFeature,
    SolanaSignIn,
    type SolanaSignInFeature,
    type SolanaSignInInput,
    type SolanaSignInOutput,
    SolanaSignMessage,
    type SolanaSignMessageFeature,
    SolanaSignTransaction,
    type SolanaSignTransactionFeature,
    type SolanaTransactionVersion,
    SolanaSignOffchainMessage,
    type SolanaSignOffchainMessageFeature,
} from '@solana/wallet-standard-features';
import { getWallets } from '@wallet-standard/app';
import type { Wallet } from '@wallet-standard/base';
import {
    StandardConnect,
    type StandardConnectFeature,
    StandardDisconnect,
    type StandardDisconnectFeature,
    StandardEvents,
    type StandardEventsFeature,
} from '@wallet-standard/features';
import type { UiWallet, UiWalletAccount } from '@wallet-standard/ui';
import { getWalletAccountFeature, getWalletFeature } from '@wallet-standard/ui-features';
import {
    getOrCreateUiWalletForStandardWallet,
    getWalletAccountForUiWalletAccount,
    getWalletForHandle,
} from '@wallet-standard/ui-registry';

import {
    copyBytes,
    hardenUiWallet,
    isOffchainSignInVersion,
    OFFCHAIN_SIGN_IN_VERSION,
    publicKeyMatches,
    verifySignInOutputFormat,
} from './harden';
import { isWalletWarmingUp } from './status';
import type {
    WalletActionOptions,
    WalletNamespace,
    WalletPluginConfig,
    WalletSigner,
    WalletSignOffchainMessageInput,
    WalletState,
    WalletStatus,
    WalletStorage,
} from './types';

// -- Internal types ---------------------------------------------------------

/** @internal */
export type WalletStore = WalletNamespace & {
    /**
     * Registers a listener notified only when the wallet signer may
     * have changed.
     * Returns an idempotent unsubscribe function.
     *
     * @internal
     */
    subscribeSigner: (listener: () => void) => () => void;
    [Symbol.dispose]: () => void;
};

// Flat internal state for easier updates
type WalletStoreState = {
    account: UiWalletAccount | null;
    connectedWallet: UiWallet | null;
    reconnectingTo: UiWalletAccount | null;
    signer: WalletSigner | null;
    status: WalletStatus;
    supportedTransactionVersions: ReadonlySet<SolanaTransactionVersion>;
    wallets: readonly UiWallet[];
};

// The subset of the state derived from a single wallet account's chains and
// features. Derived together so the two can never disagree about the account
// they describe.
type AccountSignerState = Pick<WalletStoreState, 'signer' | 'supportedTransactionVersions'>;

// Shared empty set for accounts that support no transaction versions, so the
// value stays referentially stable while no account (or a read-only one) is
// active.
const NO_TRANSACTION_VERSIONS: ReadonlySet<SolanaTransactionVersion> = new Set();

// The features that carry `supportedTransactionVersions`.
const TRANSACTION_SIGNING_FEATURES = [SolanaSignAndSendTransaction, SolanaSignTransaction] as const;

function getTransactionSigningFeature(account: UiWalletAccount, name: (typeof TRANSACTION_SIGNING_FEATURES)[number]) {
    return getWalletAccountFeature(account, name) as
        | SolanaSignAndSendTransactionFeature[typeof SolanaSignAndSendTransaction]
        | SolanaSignTransactionFeature[typeof SolanaSignTransaction];
}

function assertSupportedTransactionVersions(
    account: UiWalletAccount,
    name: (typeof TRANSACTION_SIGNING_FEATURES)[number],
    transactions: readonly Transaction[],
): void {
    if (transactions.length === 0) return;
    const { supportedTransactionVersions } = getTransactionSigningFeature(account, name);
    const versions = Array.isArray(supportedTransactionVersions) ? supportedTransactionVersions : [];
    const decoder = getTransactionVersionDecoder();
    for (const { messageBytes } of transactions) {
        const version = decoder.decode(messageBytes);
        if (!versions.includes(version)) {
            const walletName = getWalletForHandle(account).name;
            throw new Error(
                `${walletName} does not support transaction version ${version}. ` +
                    (versions.length
                        ? `Supported versions: ${versions.join(', ')}.`
                        : 'The wallet declares no supported versions.'),
            );
        }
    }
}

// -- Store ------------------------------------------------------------------

/** @internal */
export function createWalletStore(config: WalletPluginConfig): WalletStore {
    // -- SSR guard: on the server, return an inert stub ---------------------

    if (!__BROWSER__ || __REACTNATIVE__) {
        const ssrSnapshot: WalletState = Object.freeze({
            connected: null,
            reconnectingTo: null,
            status: 'pending' as const,
            wallets: Object.freeze([]) as readonly UiWallet[],
        });
        return {
            connect: () =>
                Promise.reject(new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'connect' })),
            disconnect: () => Promise.resolve(),
            getState: () => ssrSnapshot,
            selectAccount: () => {
                throw new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'selectAccount' });
            },
            signIn: () => Promise.reject(new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'signIn' })),
            signMessage: () =>
                Promise.reject(new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'signMessage' })),
            signOffchainMessage: () =>
                Promise.reject(
                    new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'signOffchainMessage' }),
                ),
            subscribe: () => () => {},
            subscribeSigner: () => () => {},
            whenReady: () => Promise.resolve(),
            [Symbol.dispose]: () => {},
        };
    }

    // -- Browser-only initialization below this point ----------------------

    let state: WalletStoreState = {
        account: null,
        connectedWallet: null,
        reconnectingTo: null,
        signer: null,
        status: 'pending',
        supportedTransactionVersions: NO_TRANSACTION_VERSIONS,
        wallets: [],
    };

    const listeners = new Set<() => void>();
    const signerListeners = new Set<() => void>();
    // One `standard:events change` subscription per discovered wallet, keyed by
    // the underlying `Wallet` (the stable identity; the UiWallet handle
    // regenerates on changes, and names aren't unique). The subscription attaches
    // to the raw wallet's events, so it survives handle regeneration — no need to
    // resubscribe when a wallet's accounts change.
    const walletEventSubscriptions = new Map<Wallet, () => void>();
    let reconnectCleanup: (() => void) | null = null;
    let userHasSelected = false;
    let connectGeneration = 0;
    let disposed = false;
    // Wallet that is in the process of disconnecting, stored to guard against re-connecting to it if a future connect fails
    let disconnectingWallet: Wallet | null = null;
    // Deferred backing `whenReady`. Created lazily while the status is transient
    // (see `isWalletWarmingUp`) and resolved by `updateState` once the status
    // settles, so `whenReady` can hand out a stable promise for the duration of
    // one warm-up episode (required by React Suspense).
    let readyDeferred: PromiseWithResolvers<void> | null = null;

    // Resolve storage: default to localStorage in browser, null to disable.
    // Merely *accessing* `localStorage` throws a `SecurityError` in sandboxed
    // iframes or when third-party storage is blocked, so the default resolution
    // degrades to `null` rather than letting the whole plugin-install chain
    // throw. This matches the best-effort persistence applied to reads/writes.
    function resolveDefaultStorage(): WalletStorage | null {
        try {
            return localStorage;
        } catch {
            return null;
        }
    }

    const storage: WalletStorage | null = config.storage === null ? null : (config.storage ?? resolveDefaultStorage());
    const storageKey = config.storageKey ?? 'kit-wallet';

    // -- State management --------------------------------------------------

    function deriveSnapshot(s: WalletStoreState): WalletState {
        return Object.freeze({
            connected:
                s.connectedWallet && s.account
                    ? Object.freeze({
                          account: s.account,
                          signer: s.signer,
                          supportedTransactionVersions: s.supportedTransactionVersions,
                          wallet: s.connectedWallet,
                      })
                    : null,
            reconnectingTo: s.status === 'reconnecting' ? s.reconnectingTo : null,
            status: s.status,
            wallets: s.wallets,
        });
    }

    let snapshot: WalletState = deriveSnapshot(state);

    // We set `client.{payer,identity}` to `getState().connected?.signer
    // This is `undefined` if disconnected, `null` if connected to a read-only wallet,
    // or the signer reference otherwise.
    function observableSigner(s: WalletStoreState): WalletSigner | null | undefined {
        return s.connectedWallet && s.account ? s.signer : undefined;
    }

    function updateState(updates: Partial<WalletStoreState>): void {
        const prev = state;
        // Maintain the invariant: `reconnectingTo` is only populated when status === 'reconnecting'.
        // If a future call site passes an explicit `reconnectingTo` with a non-reconnecting status, this clears it.
        const nextUpdates =
            updates.status !== undefined && updates.status !== 'reconnecting'
                ? { ...updates, reconnectingTo: null }
                : updates;
        state = { ...state, ...nextUpdates };

        // Resolve `whenReady` the moment the status leaves the transient
        // warm-up set. `readyDeferred` is only ever created while transient (in
        // `whenReady`), so clearing it here lets the next transient episode arm
        // a fresh one.
        if (isWalletWarmingUp(prev.status) && !isWalletWarmingUp(state.status)) {
            readyDeferred?.resolve();
            readyDeferred = null;
        }

        if (state.wallets !== prev.wallets) {
            syncWalletEventSubscriptions(state.wallets);
        }

        // Signer subscribers (`subscribeToPayer` / `subscribeToIdentity`) fire
        // only when the observed signer changes.
        const signerChanged = observableSigner(state) !== observableSigner(prev);

        if (
            state.connectedWallet !== prev.connectedWallet ||
            state.account !== prev.account ||
            state.reconnectingTo !== prev.reconnectingTo ||
            state.status !== prev.status ||
            state.signer !== prev.signer ||
            state.supportedTransactionVersions !== prev.supportedTransactionVersions ||
            state.wallets !== prev.wallets
        ) {
            snapshot = deriveSnapshot(state);
            listeners.forEach(l => l());
        }

        if (signerChanged) {
            signerListeners.forEach(l => l());
        }
    }

    // Advanced: see the `whenReady` docblock on `WalletNamespace`. Returns a
    // stable, already-resolved promise once the initial warm-up has settled;
    // while transient, returns the same pending promise on every call so it is
    // safe to throw for React Suspense.
    function whenReady(): Promise<void> {
        if (!isWalletWarmingUp(state.status)) {
            return Promise.resolve();
        }
        readyDeferred ??= Promise.withResolvers<void>();
        return readyDeferred.promise;
    }

    // -- Signer creation ---------------------------------------------------

    function tryCreateSigner(account: UiWalletAccount): WalletSigner | null {
        try {
            // `createSignerFromWalletAccount` throws for chains the wallet
            // doesn't support — which we catch below. Non-Solana chains
            // therefore degrade to `signer: null`, matching the read-only
            // wallet contract.
            const signer = createSignerFromWalletAccount(account, config.chain);
            return Object.freeze({
                ...signer,
                ...(isTransactionModifyingSigner(signer) && {
                    async modifyAndSignTransactions(transactions, options) {
                        options?.abortSignal?.throwIfAborted();
                        assertSupportedTransactionVersions(account, SolanaSignTransaction, transactions);
                        return await signer.modifyAndSignTransactions(transactions, options);
                    },
                }),
                ...(isTransactionSendingSigner(signer) && {
                    async signAndSendTransactions(transactions, options) {
                        options?.abortSignal?.throwIfAborted();
                        assertSupportedTransactionVersions(account, SolanaSignAndSendTransaction, transactions);
                        return await signer.signAndSendTransactions(transactions, options);
                    },
                }),
            } satisfies WalletSigner);
        } catch {
            // Wallet doesn't support signing (read-only / watch wallet, or a
            // non-Solana chain).
            return null;
        }
    }

    // The transaction versions the account can sign, intersected across every
    // signing feature it has. `createSignerFromWalletAccount` exposes one
    // method per feature — `modifyAndSignTransactions` for
    // `solana:signTransaction`, `signAndSendTransactions` for
    // `solana:signAndSendTransaction` — and the call site, not this plugin,
    // decides which one Kit reaches for. A version is therefore only safe to
    // report if every path the signer exposes accepts it: picking one feature's
    // list would over-report for whichever path the app happens to take.
    // An account with no signing feature (read-only, or message-signing only)
    // supports no versions at all.
    //
    // Read account-scoped rather than wallet-scoped for the same reason the
    // signer is: an account may expose a narrower feature set than its wallet,
    // and the registry regenerates the account handle precisely when that set
    // changes. Feature resolution can still throw for a malformed or stale
    // wallet, which degrades to the empty set rather than failing the
    // connection over a metadata read.
    function getSupportedTransactionVersions(account: UiWalletAccount): ReadonlySet<SolanaTransactionVersion> {
        const featureNames = TRANSACTION_SIGNING_FEATURES.filter(name => account.features.includes(name));
        if (featureNames.length === 0) return NO_TRANSACTION_VERSIONS;
        try {
            const [first, ...rest] = featureNames.map(
                name => getTransactionSigningFeature(account, name).supportedTransactionVersions,
            );
            return new Set(first.filter(version => rest.every(versions => versions.includes(version))));
        } catch {
            return NO_TRANSACTION_VERSIONS;
        }
    }

    function deriveAccountSignerState(account: UiWalletAccount): AccountSignerState {
        return {
            signer: tryCreateSigner(account),
            supportedTransactionVersions: getSupportedTransactionVersions(account),
        };
    }

    // -- Wallet discovery --------------------------------------------------

    // `getWallets()` is a wallet-standard function that returns the `Wallets` API
    // This includes a `get()` function to get the current list of wallets, and
    // an `on()` function to subscribe to wallet registration/unregistration events.
    const registry = getWallets();

    // Every `UiWallet` the store holds or hands out goes through here: the
    // hardened copy drops any account whose `publicKey` doesn't encode its
    // `address`, and snapshots each account's values so the wallet can't
    // change them after they've been verified. See `hardenUiWallet`.
    function getUiWallet(wallet: Wallet): UiWallet {
        return hardenUiWallet(getOrCreateUiWalletForStandardWallet(wallet));
    }

    function filterWallet(uiWallet: UiWallet): boolean {
        const supportsChain = uiWallet.chains.includes(config.chain);
        const supportsConnect = uiWallet.features.includes(StandardConnect);
        if (!supportsChain || !supportsConnect) return false;
        return config.filter ? config.filter(uiWallet) : true;
    }

    function buildWalletList(): readonly UiWallet[] {
        return Object.freeze(registry.get().map(getUiWallet).filter(filterWallet));
    }

    // Rebuilds the filtered wallet list but returns the *existing* `state.wallets`
    // reference when the contents are unchanged. `buildWalletList` always
    // allocates a fresh frozen array, so without this a registry event for a
    // wallet that gets filtered out (or any event that doesn't alter the visible
    // set) would still produce a new snapshot and notify every listener — a
    // spurious re-render. Wallets are compared by reference, in order: the
    // wallet-ui registry hands back a stable UiWallet for a given underlying
    // wallet until its accounts/features/chains change, so reference equality is
    // a sound same-contents check here.
    function reconcileWalletList(): readonly UiWallet[] {
        const next = buildWalletList();
        const prev = state.wallets;
        if (next.length === prev.length && next.every((w, i) => w === prev[i])) {
            return prev;
        }
        return next;
    }

    // Reconcile the per-wallet event subscriptions against the current wallet set:
    // subscribe wallets that just appeared, unsubscribe those that left. Called
    // whenever `state.wallets` changes reference. Subscribing fires nothing, so
    // this never causes re-render churn. `wallets` is the already-filtered visible
    // list, so wallets excluded by chain/feature/`config.filter` are intentionally
    // never subscribed — a `register` / `unregister` event reconciles them in or
    // out of the list (and thus in or out of this map) when their eligibility
    // changes.
    function syncWalletEventSubscriptions(wallets: readonly UiWallet[]): void {
        const current = new Map(wallets.map(w => [getWalletForHandle(w), w]));
        for (const [wallet, cleanup] of walletEventSubscriptions) {
            if (!current.has(wallet)) {
                cleanup();
                walletEventSubscriptions.delete(wallet);
            }
        }
        for (const [wallet, uiWallet] of current) {
            if (!walletEventSubscriptions.has(wallet)) {
                walletEventSubscriptions.set(wallet, subscribeToWalletEvents(uiWallet));
            }
        }
    }

    // True if both handles belong to the same underlying wallet. Wallets are
    // compared by their `Wallet` rather than their name, because names aren't
    // unique (any script on the page can register a wallet with an existing
    // wallet's name), nor by handle reference, because the wallet-ui registry
    // hands back a fresh UiWallet once a wallet's accounts change.
    function isSameWallet(a: UiWallet, b: UiWallet): boolean {
        return getWalletForHandle(a) === getWalletForHandle(b);
    }

    // True if `uiWallet` is currently registered and passes the filter. Used to
    // re-check membership after an awaited connect / sign-in / silent reconnect
    // resolves: the wallet may have unregistered (or dropped a required
    // feature/chain) while its prompt was open, and the unregister handler
    // can't tear down a connection that hasn't been established yet.
    function isWalletStillAvailable(uiWallet: UiWallet): boolean {
        return buildWalletList().some(w => isSameWallet(w, uiWallet));
    }

    // True if more than one registered wallet has this name. Wallet names
    // aren't unique (any script on the page can register a wallet with an
    // existing wallet's name), and the persisted connection only records the
    // name, so silently reconnecting could pick an impostor instead of the
    // wallet the user chose. All registered wallets are counted, filtered or
    // not, since either of them could be the impostor.
    function isWalletNameAmbiguous(walletName: string): boolean {
        return registry.get().filter(w => w.name === walletName).length > 1;
    }

    updateState({ wallets: buildWalletList() });

    // Listen for new wallets being registered
    const unsubRegister = registry.on('register', () => {
        updateState({ wallets: reconcileWalletList() });
    });

    // Listen for wallets being unregistered — if the connected wallet is removed, disconnect
    const unsubUnregister = registry.on('unregister', () => {
        const newWallets = reconcileWalletList();
        const updates: Partial<WalletStoreState> = { wallets: newWallets };

        // If the connected wallet was unregistered, disconnect locally.
        if (state.connectedWallet && !newWallets.some(w => isSameWallet(w, state.connectedWallet!))) {
            updates.connectedWallet = null;
            updates.account = null;
            updates.signer = null;
            updates.supportedTransactionVersions = NO_TRANSACTION_VERSIONS;
            updates.status = 'disconnected';
            clearPersistedAccount();
        }

        updateState(updates);
    });

    // -- Wallet-initiated events -------------------------------------------

    function cancelReconnect(): void {
        reconnectCleanup?.();
        reconnectCleanup = null;
    }

    function setConnected(account: UiWalletAccount, wallet: UiWallet, options?: { persist?: boolean }): void {
        // The store may have been disposed while a connect / sign-in / silent
        // reconnect awaited. The `connectGeneration` guard at each call site
        // doesn't cover the auto-connect IIFE resuming from its storage read —
        // it captures a fresh generation in `attemptSilentReconnect` after
        // disposal. Bail here so a disposed store never re-subscribes to wallet
        // events (a listener the already-run disposer can't clean up) or reports
        // itself connected.
        if (disposed) return;
        const signerState = deriveAccountSignerState(account);
        disconnectingWallet = null;
        // Reconcile `wallets` alongside the connection: `connect`/`signIn`/silent
        // reconnect authorize accounts on the underlying wallet, which regenerates
        // its registry handle. Without rebuilding the list here, `getState().wallets`
        // would keep the pre-connect handle (empty `.accounts`) until an unrelated
        // `standard:events change` happened to fire — so consumers reading the
        // just-connected wallet from `wallets` (e.g. rendering its authorized
        // accounts) would see it as unconnected. `reconcileWalletList` returns the
        // existing reference when the visible set is unchanged, keeping the snapshot
        // churn-free when connect didn't actually add accounts.
        updateState({
            account,
            connectedWallet: wallet,
            status: 'connected',
            wallets: reconcileWalletList(),
            ...signerState,
        });
        if (options?.persist !== false) {
            persistAccount(account, wallet);
        }
    }

    function refreshUiWallet(staleUiWallet: UiWallet): UiWallet {
        return getUiWallet(getWalletForHandle(staleUiWallet));
    }

    function subscribeToWalletEvents(uiWallet: UiWallet): () => void {
        if (!uiWallet.features.includes(StandardEvents)) {
            return () => {};
        }
        const eventsFeature = getWalletFeature(
            uiWallet,
            StandardEvents,
        ) as StandardEventsFeature[typeof StandardEvents];
        const wallet = getWalletForHandle(uiWallet);

        // The handler intentionally ignores the changed-property flags
        // (`accounts`, `chains`, `features`) the wallet passes and instead
        // reconciles against the refreshed wallet. The signer is derived
        // entirely from the active account's features and chains, and the
        // wallet-ui registry regenerates the account reference precisely when
        // one of those changes — so the account reference, not the flags, is
        // the single source of truth for whether the signer is affected. Branch
        // on the reconciled state below, never on `properties`.
        return eventsFeature.on('change', () => {
            // Refresh the discovered list so this wallet's (and any others') accounts
            // are current; `updateState` re-syncs subscriptions for added/removed wallets.
            const newWallets = reconcileWalletList();

            // Non-active wallet: reflect its new account/feature state in the list only.
            if (!state.connectedWallet || getWalletForHandle(state.connectedWallet) !== wallet) {
                updateState({ wallets: newWallets });
                return;
            }

            // Active wallet: the original reconcile logic, unchanged.
            const refreshed = refreshUiWallet(state.connectedWallet);
            if (!filterWallet(refreshed)) {
                disconnectLocally();
                return;
            }
            const result = reconcileActiveAccount(refreshed);
            if (result === null) {
                disconnectLocally();
                return;
            }
            updateState({ connectedWallet: refreshed, wallets: newWallets, ...result });
            if (result.account) {
                persistAccount(result.account, refreshed);
            }
        });
    }

    function reconcileActiveAccount(wallet: UiWallet): Partial<WalletStoreState> | null {
        const newAccounts = wallet.accounts;

        // No accounts left — the caller disconnects.
        if (newAccounts.length === 0) return null;

        const currentAddress = state.account?.address;
        const stillPresent = currentAddress ? newAccounts.find(a => a.address === currentAddress) : null;
        const activeAccount = stillPresent ?? newAccounts[0];

        // Same reference — nothing the signer depends on changed, so leave the
        // signer untouched to preserve referential stability.
        if (activeAccount === state.account) return {};

        // The active account changed (switched, removed, or regenerated because
        // its features/chains changed) — recreate the signer for it.
        return { account: activeAccount, ...deriveAccountSignerState(activeAccount) };
    }

    // -- Connection lifecycle ----------------------------------------------

    async function connect(uiWallet: UiWallet, options?: WalletActionOptions): Promise<readonly UiWalletAccount[]> {
        options?.abortSignal?.throwIfAborted();

        // Resolve the feature before mutating any state. getWalletFeature throws
        // WalletStandardError synchronously when the wallet doesn't support
        // standard:connect — doing this first means an unsupported wallet is a
        // no-op that never tears down an existing connection or cancels a
        // pending reconnect.
        const connectFeature = getWalletFeature(
            uiWallet,
            StandardConnect,
        ) as StandardConnectFeature[typeof StandardConnect];

        userHasSelected = true;
        cancelReconnect();
        const generation = ++connectGeneration;
        updateState({ status: 'connecting' });

        try {
            // Snapshot existing accounts before connect.
            const existingAccounts = [...uiWallet.accounts];

            await connectFeature.connect();

            // A newer connect/signIn was started while we were awaiting. Reject
            // with an `AbortError` so this superseded call settles in the
            // standard, ignorable way (matching the abort-signal contract) while
            // the newer request owns the connection. The `catch` below leaves
            // that newer connection untouched, since `generation` no longer
            // matches `connectGeneration`.
            if (generation !== connectGeneration) {
                throw new DOMException('Wallet connect was superseded by a newer connect or sign-in', 'AbortError');
            }

            // The wallet may have unregistered (or dropped a required
            // feature/chain) while its connect prompt was open. The unregister
            // handler only disconnects an already-connected wallet, so without
            // this re-check the store would be left connected to a wallet absent
            // from `wallets`. Throw so the connection failure surfaces as a
            // rejection; the `catch` below reverts to any prior connection.
            if (!isWalletStillAvailable(uiWallet)) {
                throw new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'connect' });
            }

            // Refresh UiWallet to get updated accounts after connect.
            const refreshedWallet = refreshUiWallet(uiWallet);
            const allAccounts = refreshedWallet.accounts;

            // No authorized accounts means there's nothing to connect to. Throw
            // rather than resolving so a caller can't mistake an empty result for
            // a successful connection; the `catch` reverts to any prior wallet.
            if (allAccounts.length === 0) {
                throw new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'connect' });
            }

            // Prefer the first newly authorized account.
            const newAccount = allAccounts.find(a => !existingAccounts.some(e => e.address === a.address));
            const activeAccount = newAccount ?? allAccounts[0];

            setConnected(activeAccount, refreshedWallet);
            return allAccounts;
        } catch (error) {
            // Only act if we're still the active connection attempt; a
            // superseded attempt must leave the newer connection untouched.
            if (generation === connectGeneration) {
                revertToPreviousConnectionOrDisconnect();
            }
            throw error;
        }
    }

    async function disconnect(wallet?: UiWallet, options?: WalletActionOptions): Promise<void> {
        options?.abortSignal?.throwIfAborted();

        const target = wallet ?? state.connectedWallet;

        // Nothing to disconnect (no arg, nothing active): cancel any pending reconnect, and
        // supersede in-flight attempts.
        if (!target) {
            userHasSelected = true;
            cancelReconnect();
            connectGeneration++;
            updateState({ status: 'disconnected' });
            clearPersistedAccount();
            return;
        }

        const isActive = state.connectedWallet != null && isSameWallet(state.connectedWallet, target);

        if (isActive) {
            const currentWallet = state.connectedWallet!;
            // Bump generation so this disconnect supersedes any in-flight connect/signIn.
            const generation = ++connectGeneration;
            disconnectingWallet = getWalletForHandle(currentWallet);
            updateState({ status: 'disconnecting' });
            try {
                if (currentWallet.features.includes(StandardDisconnect)) {
                    const disconnectFeature = getWalletFeature(
                        currentWallet,
                        StandardDisconnect,
                    ) as StandardDisconnectFeature[typeof StandardDisconnect];
                    await disconnectFeature.disconnect();
                }
            } finally {
                if (generation === connectGeneration) {
                    disconnectLocally();
                }
            }
            return;
        }

        // targeted disconnect but wallet gone: leave the active connection, status,
        // and persisted key untouched.
        if (!isWalletStillAvailable(target)) {
            return; // already gone / not authorized — forgiving no-op
        }
        const refreshedTarget = refreshUiWallet(target);
        if (!refreshedTarget.features.includes(StandardDisconnect)) {
            return; // can't deauthorize without standard:disconnect — no-op
        }
        // Guard against a concurrent select/connect into this wallet for the await;
        // restore the prior marker afterward (it may belong to an active disconnect).
        const prevDisconnecting = disconnectingWallet;
        const targetWallet = getWalletForHandle(refreshedTarget);
        disconnectingWallet = targetWallet;
        try {
            const disconnectFeature = getWalletFeature(
                refreshedTarget,
                StandardDisconnect,
            ) as StandardDisconnectFeature[typeof StandardDisconnect];
            await disconnectFeature.disconnect();
        } finally {
            if (disconnectingWallet === targetWallet) {
                disconnectingWallet = prevDisconnecting;
            }
            // Reflect the now-empty accounts immediately — but only if the store
            // is still live. If it was disposed while `standard:disconnect`
            // awaited, the disposer has already torn down every wallet-event
            // subscription and cleared the map; deauthorizing the target
            // regenerated its handle, so `reconcileWalletList` returns a fresh
            // array, and letting `updateState` run here would re-invoke
            // `syncWalletEventSubscriptions` and re-subscribe every wallet into
            // the cleared map — listeners the disposer can no longer clean up.
            if (!disposed) {
                updateState({ wallets: reconcileWalletList() });
            }
        }
    }

    function disconnectLocally(): void {
        disconnectingWallet = null;

        updateState({
            account: null,
            connectedWallet: null,
            signer: null,
            status: 'disconnected',
            supportedTransactionVersions: NO_TRANSACTION_VERSIONS,
            // Reconcile the list too: when this runs from the change handler
            // because the connected wallet dropped the configured chain or
            // failed the filter, that wallet must leave `wallets` immediately
            // rather than linger until an unrelated register/unregister event.
            // `reconcileWalletList` returns the existing reference when the
            // visible set is unchanged (the common case for a plain disconnect),
            // so this stays churn-free.
            wallets: reconcileWalletList(),
        });

        clearPersistedAccount();
    }

    // A `connect`/`signIn` attempt failed to establish a new connection. While
    // such an attempt is in flight only `status` is moved to 'connecting' — the
    // existing connection's account, signer, event subscription, and persisted
    // key are untouched until `setConnected` runs on success. So if a prior
    // connection is still intact, revert to it (declining the new wallet must not
    // log the user out of the one they had). Otherwise there's nothing to keep,
    // so disconnect cleanly. The active-attempt (`generation`) guard at each call
    // site ensures a superseded attempt never reverts the connection a newer one
    // owns.
    function revertToPreviousConnectionOrDisconnect(): void {
        // Don't revive a wallet with disconnect in progress
        if (
            state.connectedWallet &&
            state.account &&
            getWalletForHandle(state.connectedWallet) !== disconnectingWallet
        ) {
            updateState({ status: 'connected' });
        } else {
            disconnectLocally();
        }
    }

    function selectAccount(account: UiWalletAccount): void {
        // Derive the owning wallet from the account handle. `getWalletForHandle`
        // keys a WeakMap on handle identity, so this is unambiguous even when the
        // same address is authorized in two wallets. A stale/unregistered handle
        // throws — surface it as ACCOUNT_NOT_AVAILABLE. The owning wallet is
        // exactly what couldn't be resolved, so its name is unknown.
        let owner: UiWallet;
        try {
            owner = getUiWallet(getWalletForHandle(account));
        } catch {
            throw new SolanaError(SOLANA_ERROR__WALLET__ACCOUNT_NOT_AVAILABLE, {
                address: account.address,
                walletName: 'unknown',
            });
        }

        // The owner must be currently authorized (discovered + passes the filter).
        if (!isWalletStillAvailable(owner)) {
            throw new SolanaError(SOLANA_ERROR__WALLET__ACCOUNT_NOT_AVAILABLE, {
                address: account.address,
                walletName: owner.name,
            });
        }

        // Reject selecting into a wallet that is mid-disconnect.
        if (getWalletForHandle(owner) === disconnectingWallet) {
            throw new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'selectAccount' });
        }

        const refreshed = refreshUiWallet(owner);
        const selectedAccount = refreshed.accounts.find(a => a.address === account.address);
        if (!selectedAccount) {
            throw new SolanaError(SOLANA_ERROR__WALLET__ACCOUNT_NOT_AVAILABLE, {
                address: account.address,
                walletName: refreshed.name,
            });
        }

        userHasSelected = true;
        // Supersede any in-flight connect/signIn.
        ++connectGeneration;

        // No-op fast path: the same account is already active.
        if (selectedAccount === state.account && refreshed === state.connectedWallet) {
            updateState({ status: 'connected' });
            return;
        }

        // Switch the active connection (owner may differ from the current one). The
        // previously-active wallet is left authorized — we never disconnect it. Its
        // event subscription persists, so switching back stays live.
        updateState({
            account: selectedAccount,
            connectedWallet: refreshed,
            status: 'connected',
            ...deriveAccountSignerState(selectedAccount),
        });
        persistAccount(selectedAccount, refreshed);
    }

    // -- Message signing ---------------------------------------------------

    async function signMessage(message: ReadonlyUint8Array, options?: WalletActionOptions): Promise<SignatureBytes> {
        options?.abortSignal?.throwIfAborted();
        const { connectedWallet, account } = state;
        if (!connectedWallet || !account) {
            throw new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'signMessage' });
        }
        // Use the wallet feature directly rather than going through the cached
        // signer. This decouples message signing from transaction signing —
        // a wallet that supports solana:signMessage but not transaction signing
        // still works. solana:signMessage is an account-scoped feature, so this
        // resolves it against the active account: getWalletAccountFeature throws
        // a WalletStandardError when either the wallet or the account does not
        // support it.
        const signMessageFeature = getWalletAccountFeature(
            account,
            SolanaSignMessage,
        ) as SolanaSignMessageFeature[typeof SolanaSignMessage];
        // Dematerialize the UiWalletAccount handle into the wallet's own
        // WalletAccount object: the handle is a copy made by the wallet-ui
        // registry, and wallets may compare the input account by reference
        // against their own account.
        const walletAccount = getWalletAccountForUiWalletAccount(account);
        // The wallet-standard `SolanaSignMessageInput.message` is a mutable `Uint8Array`; signing
        // only reads the bytes, so coerce the read-only input at this single boundary.
        const [output] = await signMessageFeature.signMessage({
            account: walletAccount,
            message: message as Uint8Array,
        });
        return output.signature as SignatureBytes;
    }

    async function signOffchainMessage(
        input: WalletSignOffchainMessageInput,
        options?: WalletActionOptions,
    ): Promise<OffchainMessageEnvelope> {
        options?.abortSignal?.throwIfAborted();
        const { message, version } = input;
        const { account, connectedWallet } = state;
        if (!connectedWallet || !account) {
            throw new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'signOffchainMessage' });
        }
        // getWalletAccountFeature throws a WalletStandardError when either the wallet or the account does not
        // support it, before any state is touched.
        const signOffchainMessageFeature = getWalletAccountFeature(
            account,
            SolanaSignOffchainMessage,
        ) as SolanaSignOffchainMessageFeature[typeof SolanaSignOffchainMessage];

        const signerAddress = account.address as Address;
        const requiredSigners = input.requiredSigners ?? [signerAddress];
        if (!requiredSigners.includes(signerAddress)) {
            // The feature requires the signing account's key to appear in
            // `requiredSigners`
            throw new SolanaError(SOLANA_ERROR__OFFCHAIN_MESSAGE__ADDRESSES_CANNOT_SIGN_OFFCHAIN_MESSAGE, {
                expectedAddresses: requiredSigners,
                unexpectedAddresses: [signerAddress],
            });
        }

        // Dematerialize the UiWalletAccount handle into the wallet's own
        // WalletAccount object: the handle is a copy made by the wallet-ui
        // registry, and wallets may compare the input account by reference
        // against their own account.
        const walletAccount = getWalletAccountForUiWalletAccount(account);

        // Compile the message we expect the wallet to sign before calling it.
        // This rejects invalid input (e.g. an empty message or duplicate
        // signers) before the user is prompted.
        const expectedMessage = {
            content: message,
            requiredSignatories: requiredSigners.map(address => ({ address })),
            version,
        };
        const expectedEnvelope = compileOffchainMessageV1Envelope(expectedMessage);

        const addressEncoder = getAddressEncoder();
        const outputs = await signOffchainMessageFeature.signOffchainMessage({
            account: walletAccount,
            message,
            messageVersion: version,
            requiredSigners: requiredSigners.map(signer => addressEncoder.encode(signer)),
        });
        if (outputs.length !== 1) {
            throw new SolanaError(SOLANA_ERROR__WALLET__INVALID_NUMBER_OF_OUTPUTS, {
                actual: outputs.length,
                expected: 1,
                featureName: SolanaSignOffchainMessage,
                walletName: connectedWallet.name,
            });
        }

        // We verify the message content and signature before returning the
        // result to the app. Read each output value exactly once and copy it.
        const { signature: walletSignature, signedOffchainMessage } = outputs[0];
        const signedBytes = copyBytes(signedOffchainMessage);
        const signature = copyBytes(walletSignature);

        // Require the exact bytes we compiled.
        if (!signedBytes || !bytesEqual(signedBytes, expectedEnvelope.content)) {
            // Decode the wallet's bytes to throw the most specific error we can.
            // This is best-effort: bytes that aren't a well-formed offchain
            // message fall through to the generic mismatch error.
            let receivedMessage: OffchainMessage | undefined;
            if (signedBytes) {
                try {
                    receivedMessage = getOffchainMessageDecoder().decode(signedBytes);
                } catch {
                    // Not a decodable offchain message.
                }
            }
            if (receivedMessage) {
                if (receivedMessage.version !== version) {
                    throw new SolanaError(SOLANA_ERROR__OFFCHAIN_MESSAGE__UNEXPECTED_VERSION, {
                        actualVersion: receivedMessage.version,
                        expectedVersion: version,
                    });
                }
                assertOffchainMessageV1Equal(receivedMessage, expectedMessage);
            }
            throw new SolanaError(SOLANA_ERROR__OFFCHAIN_MESSAGE__CONTENT_DOES_NOT_MATCH_EXPECTED, {
                actualBytes: signedBytes?.length ?? 0,
                expectedBytes: expectedEnvelope.content.length,
            });
        }

        // Verify the signature returned by the wallet
        const signerPublicKey = await getPublicKeyFromAddress(signerAddress);
        if (
            !signature ||
            !isSignatureBytes(signature) ||
            !(await verifySignature(signerPublicKey, signature, expectedEnvelope.content))
        ) {
            throw new SolanaError(SOLANA_ERROR__OFFCHAIN_MESSAGE__SIGNATURE_VERIFICATION_FAILURE, {
                signatoriesWithInvalidSignatures: [signerAddress],
                signatoriesWithMissingSignatures: [],
            });
        }

        // Return our own compiled envelope with the signer's signature added;
        // any other required signer's signature stays `null`
        return Object.freeze({
            content: expectedEnvelope.content,
            signatures: Object.freeze({ ...expectedEnvelope.signatures, [signerAddress]: signature }),
        });
    }

    // -- Sign In With Solana (SIWS-as-connect) ------------------------------

    async function signIn(
        uiWallet: UiWallet,
        input: SolanaSignInInput,
        options?: WalletActionOptions,
    ): Promise<SolanaSignInOutput> {
        options?.abortSignal?.throwIfAborted();

        // Resolve the feature before mutating any state. getWalletFeature throws
        // WalletStandardError synchronously when the wallet doesn't support
        // solana:signIn — doing this first means an unsupported wallet is a
        // no-op that never tears down an existing connection.
        const signInFeature = getWalletFeature(uiWallet, SolanaSignIn) as SolanaSignInFeature[typeof SolanaSignIn];

        // Reject `useOffchainMessage` before prompting the user if it can't
        // succeed: only version 1 offchain messages are supported, and a wallet
        // that predates version 1.1.0 of the feature would ignore the option
        // and sign the plain text.
        const offchainMessageConfig = input.useOffchainMessage;
        const useOffchainMessage = !!offchainMessageConfig;
        if (offchainMessageConfig) {
            const { messageVersion } = offchainMessageConfig;
            if (messageVersion !== 1) {
                throw new SolanaError(SOLANA_ERROR__OFFCHAIN_MESSAGE__VERSION_NUMBER_NOT_SUPPORTED, {
                    unsupportedVersion: Number(messageVersion),
                });
            }
            // Read the version once, so the value checked is the value reported.
            const { version } = signInFeature;
            if (!isOffchainSignInVersion(version)) {
                throw new SolanaError(SOLANA_ERROR__WALLET__FEATURE_VERSION_UNSUPPORTED, {
                    actualVersion: String(version),
                    featureName: SolanaSignIn,
                    requiredVersion: OFFCHAIN_SIGN_IN_VERSION,
                    walletName: uiWallet.name,
                });
            }
        }

        userHasSelected = true;
        cancelReconnect();
        const generation = ++connectGeneration;
        updateState({ status: 'connecting' });

        try {
            const [result] = await signInFeature.signIn(input);

            // A newer connect/signIn was started while we were awaiting. Reject
            // with an `AbortError` (matching the abort-signal contract) so the
            // superseded call settles in the standard, ignorable way while the
            // newer request owns the connection.
            const throwIfSuperseded = () => {
                if (generation !== connectGeneration) {
                    throw new DOMException('Wallet sign-in was superseded by a newer connect or sign-in', 'AbortError');
                }
            };
            // Check before reading the output, so a superseded call rejects
            // with an `AbortError` whatever the wallet returned.
            throwIfSuperseded();

            // Read the wallet's account once, so the values checked are the
            // values used.
            const { address: signedInAddress, publicKey: signedInPublicKey } = result.account;

            // Checks that this sign-in can still connect, and resolves the
            // account it signed in with. Run again after any further await.
            const resolveSignedInConnection = () => {
                throwIfSuperseded();

                // The wallet may have unregistered (or dropped a required
                // feature/chain) while its sign-in prompt was open. Throw rather
                // than resolving while the store is left connected to no wallet
                // (or a different one); the `catch` below reverts to any prior
                // connection.
                if (!isWalletStillAvailable(uiWallet)) {
                    throw new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'signIn' });
                }

                const refreshedWallet = refreshUiWallet(uiWallet);
                const activeAccount = refreshedWallet.accounts.find(a => a.address === signedInAddress);

                // The wallet signed in with an account it doesn't expose (or
                // whose public key doesn't encode its address, so was dropped),
                // or with a different public key than the account it exposes for
                // that address. Apps verify the sign-in signature against the
                // output's `publicKey`, so a mismatch would let a signature by
                // one key pass as proof of another account. Throw so the failure
                // surfaces as a rejection; the `catch` reverts to any prior
                // connection.
                if (!activeAccount || !publicKeyMatches(signedInPublicKey, activeAccount.publicKey)) {
                    throw new SolanaError(SOLANA_ERROR__WALLET__NOT_CONNECTED, { operation: 'signIn' });
                }
                return { activeAccount, refreshedWallet };
            };

            const { activeAccount: signedInAccount } = resolveSignedInConnection();

            // Verify an offchain message output (requested, or reported by the
            // wallet), keeping copies of the verified bytes.
            const verifiedFormat = await verifySignInOutputFormat(
                result,
                useOffchainMessage,
                signedInAccount.address,
                uiWallet.name,
            );

            // Verification awaited, so check again before connecting.
            const { activeAccount, refreshedWallet } = resolveSignedInConnection();
            setConnected(activeAccount, refreshedWallet);
            // Return our own copies of the account and the message format,
            // which we have checked, rather than the wallet's. Leave out the
            // message format if the wallet didn't give one.
            const output = { ...result, ...verifiedFormat, account: activeAccount };
            if (!verifiedFormat.signedMessageFormat) Reflect.deleteProperty(output, 'signedMessageFormat');
            return output;
        } catch (error) {
            if (generation === connectGeneration) {
                revertToPreviousConnectionOrDisconnect();
            }
            throw error;
        }
    }

    // -- Persistence -------------------------------------------------------

    function ignoreStorageFailure(operation: () => Promise<void> | void): void {
        void (async () => {
            try {
                await operation();
            } catch {
                // Persistence is best-effort; wallet state is the source of truth.
            }
        })();
    }

    function persistAccount(account: UiWalletAccount, wallet: UiWallet): void {
        if (!storage) return;
        ignoreStorageFailure(() => storage.setItem(storageKey, `${wallet.name}:${account.address}`));
    }

    function clearPersistedAccount(): void {
        if (!storage) return;
        ignoreStorageFailure(() => storage.removeItem(storageKey));
    }

    // -- Auto-connect ------------------------------------------------------

    if (config.autoConnect !== false && storage) {
        const generation = connectGeneration;
        (async () => {
            const savedKey = await storage.getItem(storageKey);
            // Don't auto-connect if the user has selected a wallet, or if the
            // store was disposed while the storage read was in flight — the
            // disposer has already torn down its listeners and bumped the
            // generation, but this IIFE hasn't captured one yet, so without this
            // check it would resume and silently reconnect into a disposed store.
            if (userHasSelected || disposed) return;

            if (!savedKey) {
                updateState({ status: 'disconnected' });
                return;
            }

            const separatorIndex = savedKey.lastIndexOf(':');
            if (separatorIndex === -1) {
                // Malformed saved key.
                updateState({ status: 'disconnected' });
                clearPersistedAccount();
                return;
            }

            const walletName = savedKey.slice(0, separatorIndex);
            const savedAddress = savedKey.slice(separatorIndex + 1);
            const existing = state.wallets.find(w => w.name === walletName);

            if (isWalletNameAmbiguous(walletName)) {
                // Don't guess which of the wallets the user connected to. The
                // saved connection is kept, since the duplicate may not be
                // there on the next load.
                updateState({ status: 'disconnected' });
            } else if (existing) {
                await attemptSilentReconnect(savedAddress, existing);
            } else if (registry.get().some(w => w.name === walletName)) {
                // Wallet registered but doesn't pass the filter.
                updateState({ status: 'disconnected' });
                clearPersistedAccount();
            } else {
                // Wallet not registered yet — wait for it to appear.
                updateState({ reconnectingTo: null, status: 'reconnecting' });

                // Change state to disconnected after 3s
                // Note that the listener stays alive until reconnect is cancelled, so this is
                // just affecting how long the UI shows reconnecting
                const statusTimeout = setTimeout(() => {
                    if (!userHasSelected && state.status === 'reconnecting') {
                        updateState({ status: 'disconnected' });
                    }
                }, 3000);

                // Stop waiting for the saved wallet.
                const settle = () => {
                    clearTimeout(statusTimeout);
                    unsubRegisterForReconnect();
                    reconnectCleanup = null;
                };

                const unsubRegisterForReconnect = registry.on('register', () => {
                    const generation = connectGeneration;
                    void (async () => {
                        if (userHasSelected) {
                            settle();
                            return;
                        }
                        if (isWalletNameAmbiguous(walletName)) {
                            // Another wallet registered with the same name. As
                            // above, the saved connection is kept.
                            settle();
                            updateState({ status: 'disconnected' });
                            return;
                        }
                        const found = buildWalletList().find(w => w.name === walletName);
                        if (found) {
                            settle();
                            await attemptSilentReconnect(savedAddress, found);
                        } else if (registry.get().some(w => w.name === walletName)) {
                            // Wallet registered but filtered out.
                            settle();
                            updateState({ status: 'disconnected' });
                            clearPersistedAccount();
                        }
                    })().catch(() => {
                        // Reconnect failed — fall back to disconnected.
                        if (generation === connectGeneration && !userHasSelected) {
                            updateState({ status: 'disconnected' });
                        }
                    });
                });

                reconnectCleanup = () => {
                    clearTimeout(statusTimeout);
                    unsubRegisterForReconnect();
                };
            }
        })().catch(() => {
            // Storage read failed — fall back to disconnected.
            if (generation === connectGeneration && !userHasSelected) {
                updateState({ status: 'disconnected' });
            }
        });
    } else {
        // No auto-connect: immediately transition from 'pending' to 'disconnected'.
        updateState({ status: 'disconnected' });
    }

    async function attemptSilentReconnect(savedAddress: string, uiWallet: UiWallet): Promise<void> {
        const generation = ++connectGeneration;
        const reconnectingTo = uiWallet.accounts.find(account => account.address === savedAddress) ?? null;
        updateState({ reconnectingTo, status: 'reconnecting' });

        try {
            const connectFeature = getWalletFeature(
                uiWallet,
                StandardConnect,
            ) as StandardConnectFeature[typeof StandardConnect];
            await connectFeature.connect({ silent: true });

            // A newer connect/signIn was started while we were awaiting — bail.
            if (generation !== connectGeneration) return;

            // The wallet may have unregistered (or dropped a required
            // feature/chain) while the silent reconnect was in flight.
            if (!isWalletStillAvailable(uiWallet)) {
                updateState({ status: 'disconnected' });
                clearPersistedAccount();
                return;
            }

            // Another wallet may have registered with the same name, so we
            // can no longer be sure this is the wallet the user connected to.
            // The saved connection is kept, since the duplicate may not be
            // there on the next load.
            if (isWalletNameAmbiguous(uiWallet.name)) {
                updateState({ status: 'disconnected' });
                return;
            }

            const refreshedWallet = refreshUiWallet(uiWallet);
            const allAccounts = refreshedWallet.accounts;

            if (allAccounts.length === 0) {
                updateState({ status: 'disconnected' });
                clearPersistedAccount();
                return;
            }

            // Restore the specific saved account, fall back to first from same wallet.
            const activeAccount = allAccounts.find(a => a.address === savedAddress) ?? allAccounts[0];

            // Persist only when we fell back to a different account
            setConnected(activeAccount, refreshedWallet, {
                persist: activeAccount.address !== savedAddress,
            });
        } catch {
            if (generation === connectGeneration) {
                updateState({ status: 'disconnected' });
                clearPersistedAccount();
            }
        }
    }

    // -- Public API --------------------------------------------------------

    return {
        connect,
        disconnect,
        getState: () => snapshot,
        selectAccount,
        signIn,
        signMessage,
        signOffchainMessage,
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        subscribeSigner: (listener: () => void) => {
            signerListeners.add(listener);
            return () => {
                signerListeners.delete(listener);
            };
        },
        whenReady,
        [Symbol.dispose]: () => {
            // Invalidate any in-flight connect/signIn/silent-reconnect so they
            // bail instead of resuming after disposal (which would re-subscribe
            // to wallet events and re-arm cleanup that this disposer already
            // ran). The generation bump covers attempts that already captured a
            // generation; `disposed` covers the auto-connect IIFE, which resumes
            // from its storage read and captures a fresh generation afterward.
            disposed = true;
            connectGeneration++;
            unsubRegister();
            unsubUnregister();
            for (const cleanup of walletEventSubscriptions.values()) {
                cleanup();
            }
            walletEventSubscriptions.clear();
            cancelReconnect();
            listeners.clear();
            signerListeners.clear();
            // A store disposed mid-warm-up will never finish warming up, so
            // settle the status to 'disconnected'.
            // Runs after the listener sets are cleared, so no one is notified of
            // the final transition.
            if (isWalletWarmingUp(state.status)) {
                updateState({ status: 'disconnected' });
            }
        },
    };
}
