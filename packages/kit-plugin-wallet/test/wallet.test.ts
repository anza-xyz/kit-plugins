import { createClient, extendClient, SOLANA_ERROR__WALLET__NO_SIGNER_CONNECTED, SolanaError } from '@solana/kit';
import { describe, expect, it, vi } from 'vitest';

import { walletIdentity, walletPayer, walletSigner, walletWithoutSigner } from '../src';
import { createMockAccount, createMockUiWallet, createSignerMock, registerWallet } from './_setup';

describe.skipIf(!__BROWSER__)('walletWithoutSigner plugin (browser)', () => {
    it('installs neither subscribeToPayer nor subscribeToIdentity', () => {
        const client = createClient().use(walletWithoutSigner({ chain: 'solana:mainnet', storage: null }));
        expect('subscribeToPayer' in client).toBe(false);
        expect('subscribeToIdentity' in client).toBe(false);
    });

    it('adds wallet namespace to client', () => {
        const client = createClient().use(walletWithoutSigner({ chain: 'solana:mainnet', storage: null }));
        expect(client.wallet).toBeDefined();
        expect(client.wallet.getState().status).toBe('disconnected');
    });

    it('preserves existing client properties', () => {
        const client = createClient()
            .use(client => extendClient(client, { myField: 'hello' }))
            .use(walletWithoutSigner({ chain: 'solana:mainnet', storage: null }));
        expect(client.myField).toBe('hello');
    });

    it('cleanup via Symbol.dispose cleans up store', async () => {
        const account = createMockAccount();
        const mockWallet = createMockUiWallet({ accounts: [account], name: 'TestWallet' });
        registerWallet(mockWallet);

        const client = createClient().use(walletWithoutSigner({ chain: 'solana:mainnet', storage: null }));
        await client.wallet.connect(mockWallet);
        expect(client.wallet.getState().status).toBe('connected');

        client[Symbol.dispose]();

        // Listener should fire without errors after dispose (no-op).
        const listener = vi.fn();
        client.wallet.subscribe(listener);
        expect(listener).not.toHaveBeenCalled();
    });
});

describe.skipIf(!__BROWSER__)('walletPayer plugin (browser)', () => {
    it('installs subscribeToPayer but not subscribeToIdentity', () => {
        const client = createClient().use(walletPayer({ chain: 'solana:mainnet', storage: null }));
        expect('subscribeToPayer' in client).toBe(true);
        expect('subscribeToIdentity' in client).toBe(false);
    });

    it('payer throws when not connected', () => {
        const client = createClient().use(walletPayer({ chain: 'solana:mainnet', storage: null }));
        expect(() => client.payer).toThrow('No signing wallet connected');
    });

    it('payer returns the signer when connected', async () => {
        const account = createMockAccount();
        const mockWallet = createMockUiWallet({
            accounts: [account],
            name: 'TestWallet',
        });
        registerWallet(mockWallet);

        const client = createClient().use(walletPayer({ chain: 'solana:mainnet', storage: null }));
        await client.wallet.connect(mockWallet);

        expect(client.payer).toBe(client.wallet.getState().connected!.signer);
    });

    it('payer throws after disconnect', async () => {
        const account = createMockAccount();
        const mockWallet = createMockUiWallet({
            accounts: [account],
            features: ['standard:connect', 'standard:disconnect', 'standard:events'],
            name: 'TestWallet',
        });
        registerWallet(mockWallet);

        const client = createClient().use(walletPayer({ chain: 'solana:mainnet', storage: null }));
        await client.wallet.connect(mockWallet);
        expect(client.payer).toBe(client.wallet.getState().connected!.signer);

        await client.wallet.disconnect();
        expect(() => client.payer).toThrow('No signing wallet connected');
    });

    it('preserves existing client properties', () => {
        const client = createClient()
            .use(client => extendClient(client, { myField: 'hello' }))
            .use(walletPayer({ chain: 'solana:mainnet', storage: null }));
        expect(client.myField).toBe('hello');
    });

    it('cleanup via Symbol.dispose does not throw', async () => {
        const account = createMockAccount();
        const mockWallet = createMockUiWallet({ accounts: [account], name: 'TestWallet' });
        registerWallet(mockWallet);

        const client = createClient().use(walletPayer({ chain: 'solana:mainnet', storage: null }));
        await client.wallet.connect(mockWallet);

        expect(() => client[Symbol.dispose]()).not.toThrow();
    });
});

describe.skipIf(!__BROWSER__)('walletSigner plugin (browser)', () => {
    it('subscribeToPayer and subscribeToIdentity fire when the signer changes', async () => {
        const account = createMockAccount();
        const mockWallet = createMockUiWallet({ accounts: [account], name: 'TestWallet' });
        registerWallet(mockWallet);

        const client = createClient().use(walletSigner({ chain: 'solana:mainnet', storage: null }));
        const payerListener = vi.fn();
        const identityListener = vi.fn();
        client.subscribeToPayer(payerListener);
        client.subscribeToIdentity(identityListener);

        await client.wallet.connect(mockWallet);

        expect(payerListener).toHaveBeenCalled();
        expect(identityListener).toHaveBeenCalled();
    });

    it('sets both payer and identity', async () => {
        const account = createMockAccount();
        const mockWallet = createMockUiWallet({
            accounts: [account],
            name: 'TestWallet',
        });
        registerWallet(mockWallet);

        const client = createClient().use(walletSigner({ chain: 'solana:mainnet', storage: null }));
        await client.wallet.connect(mockWallet);

        expect(client.payer).toBe(client.wallet.getState().connected!.signer);
        expect(client.identity).toBe(client.wallet.getState().connected!.signer);
    });

    it('both payer and identity throw when not connected', () => {
        const client = createClient().use(walletSigner({ chain: 'solana:mainnet', storage: null }));
        expect(() => client.payer).toThrow('No signing wallet connected');
        expect(() => client.identity).toThrow('No signing wallet connected');
    });

    it('does not throw when the disconnected client is enumerated (payer/identity are non-enumerable)', () => {
        const client = createClient().use(walletSigner({ chain: 'solana:mainnet', storage: null }));
        // The signer getters throw when disconnected, so they must be non-enumerable — otherwise
        // any enumeration that reads values (an object spread, `Object.entries`, `structuredClone`,
        // or React's dev-mode component-render prop diffing) would invoke them and throw while the
        // client is merely disconnected/pending.
        expect(() => ({ ...client })).not.toThrow();
        expect(() => Object.entries(client)).not.toThrow();
        expect(Object.keys(client)).not.toContain('payer');
        expect(Object.keys(client)).not.toContain('identity');
        // They remain detectable as capabilities and still throw on explicit access.
        expect('payer' in client).toBe(true);
        expect('identity' in client).toBe(true);
        expect(() => client.payer).toThrow('No signing wallet connected');
    });
});

describe.skipIf(!__BROWSER__)('walletIdentity plugin (browser)', () => {
    it('installs subscribeToIdentity but not subscribeToPayer', () => {
        const client = createClient().use(walletIdentity({ chain: 'solana:mainnet', storage: null }));
        expect('subscribeToIdentity' in client).toBe(true);
        expect('subscribeToPayer' in client).toBe(false);
    });

    it('sets identity but not payer', async () => {
        const account = createMockAccount();
        const mockWallet = createMockUiWallet({
            accounts: [account],
            name: 'TestWallet',
        });
        registerWallet(mockWallet);

        const client = createClient().use(walletIdentity({ chain: 'solana:mainnet', storage: null }));
        await client.wallet.connect(mockWallet);

        expect(client.identity).toBe(client.wallet.getState().connected!.signer);
        // walletIdentity must not define a payer getter.
        expect('payer' in client).toBe(false);
    });

    it('identity throws when not connected', () => {
        const client = createClient().use(walletIdentity({ chain: 'solana:mainnet', storage: null }));
        expect(() => client.identity).toThrow('No signing wallet connected');
    });
});

describe.skipIf(!__BROWSER__)('wallet plugin read-only wallet (browser)', () => {
    it('connects with a null signer and payer throws SIGNER_NOT_AVAILABLE', async () => {
        const account = createMockAccount();
        const mockWallet = createMockUiWallet({ accounts: [account], name: 'ReadOnlyWallet' });
        registerWallet(mockWallet);

        // The bridge function throws — the wallet supports no signing features.
        createSignerMock.mockImplementation(() => {
            throw new Error('No signing features');
        });

        const client = createClient().use(walletPayer({ chain: 'solana:mainnet', storage: null }));
        await client.wallet.connect(mockWallet);

        // Connection succeeds, but with no signer.
        const { connected } = client.wallet.getState();
        expect(connected).not.toBeNull();
        expect(connected!.signer).toBeNull();

        // The dynamic payer getter surfaces the read-only state.
        expect(() => client.payer).toThrow('Connected wallet does not support signing');
    });
});

describe.skipIf(!__BROWSER__)('wallet plugin duplicate guard', () => {
    it('throws when using two wallet plugins on the same client', () => {
        expect(() =>
            createClient()
                .use(walletWithoutSigner({ chain: 'solana:mainnet', storage: null }))
                // @ts-expect-error — intentionally testing runtime guard for duplicate wallet plugins
                .use(walletPayer({ chain: 'solana:mainnet', storage: null })),
        ).toThrow('Only one wallet plugin can be used per client');
    });
});

describe.skipIf(__BROWSER__)('wallet plugins (SSR / non-browser)', () => {
    // On the server the store is an inert stub that reports 'pending' rather than
    // 'disconnected', so the signer getters surface NO_SIGNER_CONNECTED with that
    // status. This is the path a shared client chain hits during SSR.
    const NO_SIGNER_ON_SERVER = new SolanaError(SOLANA_ERROR__WALLET__NO_SIGNER_CONNECTED, { status: 'pending' });

    it('adds the wallet namespace in pending status', () => {
        const client = createClient().use(walletWithoutSigner({ chain: 'solana:mainnet', storage: null }));
        expect(client.wallet).toBeDefined();
        expect(client.wallet.getState().status).toBe('pending');
    });

    it('walletPayer payer throws NO_SIGNER_CONNECTED', () => {
        const client = createClient().use(walletPayer({ chain: 'solana:mainnet', storage: null }));
        expect(() => client.payer).toThrow(NO_SIGNER_ON_SERVER);
    });

    it('walletIdentity identity throws NO_SIGNER_CONNECTED', () => {
        const client = createClient().use(walletIdentity({ chain: 'solana:mainnet', storage: null }));
        expect(() => client.identity).toThrow(NO_SIGNER_ON_SERVER);
    });

    it('walletSigner payer and identity both throw NO_SIGNER_CONNECTED', () => {
        const client = createClient().use(walletSigner({ chain: 'solana:mainnet', storage: null }));
        expect(() => client.payer).toThrow(NO_SIGNER_ON_SERVER);
        expect(() => client.identity).toThrow(NO_SIGNER_ON_SERVER);
    });

    it('cleanup via Symbol.dispose does not throw', () => {
        const client = createClient().use(walletSigner({ chain: 'solana:mainnet', storage: null }));
        expect(() => client[Symbol.dispose]()).not.toThrow();
    });
});
