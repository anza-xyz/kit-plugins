import { address, getAddressEncoder } from '@solana/kit';
import type { SolanaTransactionVersion } from '@solana/wallet-standard-features';
import {
    WALLET_STANDARD_ERROR__FEATURES__WALLET_ACCOUNT_FEATURE_UNIMPLEMENTED,
    WalletStandardError,
} from '@wallet-standard/errors';
import type { UiWallet, UiWalletAccount } from '@wallet-standard/ui';
import { afterEach, beforeEach, vi } from 'vitest';

import type { WalletStorage } from '../src/types';

// -- Mock helpers -----------------------------------------------------------

export function createMockAccount(
    addr = '11111111111111111111111111111111',
    features: readonly string[] = ['solana:signTransaction'],
): UiWalletAccount {
    return {
        address: address(addr),
        chains: ['solana:mainnet'] as const,
        features,
        icon: 'data:image/png;base64,',
        label: 'Account 1',
        // The store drops accounts whose public key doesn't encode their address.
        publicKey: new Uint8Array(getAddressEncoder().encode(address(addr))),
    } as unknown as UiWalletAccount;
}

type MockWalletOptions = {
    accounts?: UiWalletAccount[];
    chains?: string[];
    features?: string[];
    name?: string;
};

export function createMockUiWallet(opts: MockWalletOptions = {}): UiWallet {
    return {
        accounts: opts.accounts ?? [],
        chains: opts.chains ?? ['solana:mainnet'],
        features: opts.features ?? ['standard:connect', 'standard:events'],
        icon: 'data:image/png;base64,',
        name: opts.name ?? 'MockWallet',
        version: '1.0.0',
    } as unknown as UiWallet;
}

export function createMockStorage(initial?: Record<string, string>): WalletStorage {
    const data = new Map<string, string>(initial ? Object.entries(initial) : []);
    return {
        getItem: (key: string) => data.get(key) ?? null,
        removeItem: (key: string) => {
            data.delete(key);
        },
        setItem: (key: string, value: string) => {
            data.set(key, value);
        },
    };
}

// -- Mocks ------------------------------------------------------------------

// Registry mock: tracks registered wallets and event handlers.
export const registeredWallets: ReturnType<typeof createMockRawWallet>[] = [];
export const registryListeners: Record<string, Array<(...args: unknown[]) => void>> = {
    register: [],
    unregister: [],
};

function createMockRawWallet(uiWallet: UiWallet) {
    return {
        // Copy each account into a distinct object. In the real registry a
        // UiWalletAccount handle is never the same object as the wallet's own
        // WalletAccount, so identity between the two must not hold in tests.
        accounts: uiWallet.accounts.map((account): UiWalletAccount => ({ ...account })),
        chains: [...uiWallet.chains],
        features: Object.fromEntries(uiWallet.features.map(f => [f, { version: '1.0.0' }])),
        icon: uiWallet.icon,
        name: uiWallet.name,
        version: uiWallet.version,
    };
}

vi.mock('@wallet-standard/app', () => ({
    getWallets: () => ({
        get: () => registeredWallets,
        on: (event: string, listener: (...args: unknown[]) => void) => {
            registryListeners[event]?.push(listener);
            // Return an unsubscribe function that removes this listener.
            return () => {
                const list = registryListeners[event];
                if (list) {
                    const idx = list.indexOf(listener);
                    if (idx >= 0) list.splice(idx, 1);
                }
            };
        },
    }),
}));

// Map raw wallets to UiWallets. refreshUiWallet round-trips through this:
// getWalletForHandle returns the raw wallet, getOrCreateUiWallet maps it
// back to the latest UiWallet. Calling updateRegisteredWallet with the same
// name updates the mapping, so refreshUiWallet returns the updated wallet.
const rawToUi = new Map<object, UiWallet>();
// The most recently registered raw wallet for each name. Only the name-based
// test helpers use it: wallet names aren't unique, so the store must not.
const nameToRaw = new Map<string, object>();
// Maps each wallet and account handle (by object identity) to its owning raw
// wallet, so the `getWalletForHandle` mock resolves handles the way the real
// registry's WeakMap does. Populated by registerWallet / updateRegisteredWallet
// and by the store's `registerWalletHandle` calls.
const handleToRaw = new WeakMap<object, object>();

function recordHandles(uiWallet: UiWallet, raw: object): void {
    handleToRaw.set(uiWallet, raw);
    for (const account of uiWallet.accounts) {
        handleToRaw.set(account as unknown as object, raw);
    }
}

vi.mock('@wallet-standard/ui-registry', () => {
    function getWalletForHandle(handle: UiWallet | UiWalletAccount) {
        const raw = handleToRaw.get(handle);
        if (!raw) throw new Error('No raw wallet registered for this handle');
        return raw;
    }
    return {
        getOrCreateUiWalletForStandardWallet: (raw: object) => {
            const ui = rawToUi.get(raw);
            if (!ui) throw new Error('No UiWallet registered for this raw wallet');
            return ui;
        },
        // Mirrors the real registry: resolves the owning wallet, then finds the
        // wallet's own account object by address.
        getWalletAccountForUiWalletAccount: (account: UiWalletAccount) => {
            const raw = getWalletForHandle(account) as { accounts: readonly UiWalletAccount[] };
            const walletAccount = raw.accounts.find(({ address }) => address === account.address);
            if (!walletAccount) throw new Error(`No underlying account for address "${account.address}"`);
            return walletAccount;
        },
        getWalletForHandle,
        // Registers the store's hardened copies against their raw wallet.
        registerWalletHandle: (handle: UiWallet | UiWalletAccount, raw: object) => {
            handleToRaw.set(handle, raw);
        },
    };
});

// Track the connect/disconnect/events mocks per wallet.
export let connectMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
export let disconnectMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
export let signInMock: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue([{}]);
export let signMessageMock: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue([{ signature: new Uint8Array(64) }]);
export let signOffchainMessageMock: ReturnType<typeof vi.fn> = vi
    .fn()
    .mockResolvedValue([{ signature: new Uint8Array(64), signedOffchainMessage: new Uint8Array([1]) }]);
export let eventListenerCleanup: ReturnType<typeof vi.fn<() => void>> = vi.fn<() => void>();

// Active `standard:events` change handlers, keyed by raw wallet. The store
// subscribes to *every* discovered wallet, so a single slot can't represent
// them; tests fire a specific wallet's handler via `emitWalletChange` and check
// whether a wallet is subscribed via `hasWalletEventHandler`. Both accept a
// name (resolving the most recently registered wallet with that name) or a
// registered UiWallet, to target one of several wallets sharing a name.
export const walletEventHandlers = new Map<object, (props: Record<string, unknown>) => void>();
function resolveRawWallet(wallet: UiWallet | string): object | undefined {
    return typeof wallet === 'string' ? nameToRaw.get(wallet) : handleToRaw.get(wallet);
}
export function hasWalletEventHandler(wallet: UiWallet | string): boolean {
    const raw = resolveRawWallet(wallet);
    return raw !== undefined && walletEventHandlers.has(raw);
}
export function emitWalletChange(wallet: UiWallet | string, props: Record<string, unknown>): void {
    const raw = resolveRawWallet(wallet);
    if (raw) walletEventHandlers.get(raw)?.(props);
}

type IdentifierString = `${string}:${string}`;

// `supportedTransactionVersions` reported by each transaction-signing feature
// mock. Mutated in place by tests to exercise the precedence between
// `solana:signAndSendTransaction` and `solana:signTransaction`; reset in
// `beforeEach`.
export const supportedTransactionVersions: {
    'solana:signAndSendTransaction': readonly SolanaTransactionVersion[];
    'solana:signTransaction': readonly SolanaTransactionVersion[];
} = {
    'solana:signAndSendTransaction': ['legacy', 0],
    'solana:signTransaction': ['legacy', 0],
};

// Version reported by the `solana:signIn` feature mock. Version `1.1.0` and
// later support `useOffchainMessage`; reset in `beforeEach`.
export const signInFeature: { version: unknown } = { version: '1.0.0' };

// When set, the transaction-signing feature mocks throw this instead of
// resolving. Simulates a malformed wallet whose account advertises a feature
// the wallet itself does not implement, which is what makes the real
// `getWalletAccountFeature` throw past the account-level feature check.
export const transactionFeatureFailure: { error: Error | null } = { error: null };

function resolveFeatureImpl(feature: IdentifierString, rawWallet?: object): unknown {
    if (feature === 'standard:connect') {
        return { connect: connectMock, version: '1.0.0' };
    }
    if (feature === 'standard:disconnect') {
        return { disconnect: disconnectMock, version: '1.0.0' };
    }
    if (feature === 'standard:events') {
        if (!rawWallet) throw new Error('standard:events must be resolved from a wallet handle');
        return {
            on: (_event: string, handler: (properties: Record<string, unknown>) => void) => {
                walletEventHandlers.set(rawWallet, handler);
                return () => {
                    walletEventHandlers.delete(rawWallet);
                    eventListenerCleanup();
                };
            },
            version: '1.0.0',
        };
    }
    if (feature === 'solana:signIn') {
        return { signIn: signInMock, version: signInFeature.version };
    }
    if (feature === 'solana:signMessage') {
        return { signMessage: signMessageMock, version: '1.0.0' };
    }
    if (feature === 'solana:signTransaction' || feature === 'solana:signAndSendTransaction') {
        if (transactionFeatureFailure.error) throw transactionFeatureFailure.error;
        return { supportedTransactionVersions: supportedTransactionVersions[feature], version: '1.0.0' };
    }
    if (feature === 'solana:signOffchainMessage') {
        return {
            signOffchainMessage: signOffchainMessageMock,
            supportedMessageVersions: [1],
            version: '1.0.0',
        };
    }
    throw new Error(`Feature ${feature} not supported`);
}

vi.mock('@wallet-standard/ui-features', () => ({
    // Mirrors the real `getWalletAccountFeature`: it first checks the account's
    // own feature list, throwing a `WalletStandardError` when the account
    // doesn't support the feature, then resolves the wallet-level
    // implementation.
    getWalletAccountFeature: (account: UiWalletAccount, feature: IdentifierString) => {
        if (!account.features.includes(feature)) {
            throw new WalletStandardError(WALLET_STANDARD_ERROR__FEATURES__WALLET_ACCOUNT_FEATURE_UNIMPLEMENTED, {
                address: account.address,
                featureName: feature,
                supportedChains: [...account.chains],
                supportedFeatures: [...account.features],
            });
        }
        return resolveFeatureImpl(feature);
    },
    getWalletFeature: (wallet: UiWallet, feature: IdentifierString) => {
        if (!wallet.features.includes(feature)) {
            throw new Error(`Wallet "${wallet.name}" does not support ${feature}`);
        }
        const raw = handleToRaw.get(wallet);
        if (!raw) throw new Error(`No raw wallet registered for "${wallet.name}"`);
        return resolveFeatureImpl(feature, raw);
    },
}));

// Signer mock.
export const mockSignerAddress = address('11111111111111111111111111111111');
export const mockSigner: { address: typeof mockSignerAddress; modifyAndSignTransactions: ReturnType<typeof vi.fn> } = {
    address: mockSignerAddress,
    modifyAndSignTransactions: vi.fn(),
};

export let createSignerMock = vi.fn<(...args: unknown[]) => unknown>().mockReturnValue(mockSigner);

vi.mock('@solana/wallet-account-signer', () => ({
    createSignerFromWalletAccount: (...args: unknown[]) => createSignerMock(...args),
}));

// -- Helpers ----------------------------------------------------------------

export function registerWallet(uiWallet: UiWallet): void {
    const raw = createMockRawWallet(uiWallet);
    rawToUi.set(raw, uiWallet);
    nameToRaw.set(uiWallet.name, raw);
    recordHandles(uiWallet, raw);
    registeredWallets.push(raw);
}

/**
 * Update an already-registered wallet's UiWallet mapping (for event handler tests).
 * Targets the most recently registered wallet with the same name, unless
 * `registered` names the original handle of one of several same-named wallets.
 */
export function updateRegisteredWallet(uiWallet: UiWallet, registered?: UiWallet): void {
    const raw = registered ? handleToRaw.get(registered) : nameToRaw.get(uiWallet.name);
    if (raw) {
        rawToUi.set(raw, uiWallet);
        recordHandles(uiWallet, raw);
    }
}

/** Simulate a wallet registering after store creation (for late-registration tests). */
export function lateRegisterWallet(uiWallet: UiWallet): void {
    registerWallet(uiWallet);
    registryListeners.register.forEach(l => l());
}

/** Simulate a wallet being unregistered (removed from registry). */
export function unregisterWallet(uiWallet: UiWallet): void {
    const raw = handleToRaw.get(uiWallet) ?? nameToRaw.get(uiWallet.name);
    if (raw) {
        const idx = registeredWallets.indexOf(raw as (typeof registeredWallets)[number]);
        if (idx >= 0) registeredWallets.splice(idx, 1);
        // Intentionally leave `rawToUi`/`nameToRaw` intact. The real
        // `@wallet-standard/ui-registry` resolves handles by object identity,
        // so `getWalletForHandle`/`getOrCreateUiWalletForStandardWallet` keep
        // working for an unregistered wallet — only the registry's `get()`
        // list drops it.
    }
    registryListeners.unregister.forEach(l => l());
}

function clearRegistry(): void {
    registeredWallets.length = 0;
    rawToUi.clear();
    nameToRaw.clear();
    registryListeners.register = [];
    registryListeners.unregister = [];
    walletEventHandlers.clear();
}

// -- Lifecycle --------------------------------------------------------------

beforeEach(() => {
    clearRegistry();
    connectMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    disconnectMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    signInMock = vi.fn().mockResolvedValue([{}]);
    signMessageMock = vi.fn().mockResolvedValue([{ signature: new Uint8Array(64) }]);
    signOffchainMessageMock = vi
        .fn()
        .mockResolvedValue([{ signature: new Uint8Array(64), signedOffchainMessage: new Uint8Array([1]) }]);
    createSignerMock = vi.fn<(...args: unknown[]) => unknown>().mockReturnValue(mockSigner);
    supportedTransactionVersions['solana:signAndSendTransaction'] = ['legacy', 0];
    supportedTransactionVersions['solana:signTransaction'] = ['legacy', 0];
    transactionFeatureFailure.error = null;
    signInFeature.version = '1.0.0';
    eventListenerCleanup = vi.fn<() => void>();
});

afterEach(() => {
    vi.restoreAllMocks();
});
