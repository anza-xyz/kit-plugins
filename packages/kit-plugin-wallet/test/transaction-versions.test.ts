import {
    address,
    blockhash,
    compileTransaction,
    createClient,
    createTransactionMessage,
    isTransactionModifyingSigner,
    isTransactionSendingSigner,
    pipe,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
    type TransactionVersion,
} from '@solana/kit';
import { getWallets } from '@wallet-standard/app';
import type { Wallet } from '@wallet-standard/base';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';

import { walletSigner } from '../src';

vi.unmock('@solana/wallet-account-signer');
vi.unmock('@wallet-standard/app');
vi.unmock('@wallet-standard/ui-features');
vi.unmock('@wallet-standard/ui-registry');

const payer = address('11111111111111111111111111111111');

function transaction(version: TransactionVersion) {
    return compileTransaction(
        pipe(
            createTransactionMessage({ version }),
            message => setTransactionMessageFeePayer(payer, message),
            message =>
                setTransactionMessageLifetimeUsingBlockhash(
                    { blockhash: blockhash(payer), lastValidBlockHeight: 1n },
                    message,
                ),
        ),
    );
}

const unregisterWallets: (() => void)[] = [];

function registerMockWallet(
    name: string,
    signVersions: readonly TransactionVersion[] | undefined,
    sendVersions: readonly TransactionVersion[] = ['legacy', 0],
) {
    const signTransaction = vi.fn((...inputs: { transaction: Uint8Array }[]) =>
        Promise.resolve(inputs.map(({ transaction }) => ({ signedTransaction: transaction }))),
    );
    const signAndSendTransaction = vi.fn((...inputs: unknown[]) =>
        Promise.resolve(inputs.map(() => ({ signature: new Uint8Array(64) }))),
    );
    const accounts = [
        {
            address: payer,
            chains: ['solana:mainnet'],
            features: ['solana:signTransaction', 'solana:signAndSendTransaction'],
            publicKey: new Uint8Array(32),
        },
    ] as const;
    const wallet: Wallet = {
        accounts,
        chains: ['solana:mainnet'],
        features: {
            'solana:signAndSendTransaction': {
                signAndSendTransaction,
                supportedTransactionVersions: sendVersions,
                version: '1.0.0',
            },
            'solana:signTransaction': {
                signTransaction,
                ...(signVersions === undefined ? {} : { supportedTransactionVersions: signVersions }),
                version: '1.0.0',
            },
            'standard:connect': { connect: () => Promise.resolve({ accounts }), version: '1.0.0' },
            'standard:events': { on: () => () => {}, version: '1.0.0' },
        },
        icon: 'data:image/png;base64,',
        name,
        version: '1.0.0',
    };
    unregisterWallets.push(getWallets().register(wallet));
    return { signAndSendTransaction, signTransaction };
}

function setup() {
    return createClient().use(walletSigner({ autoConnect: false, chain: 'solana:mainnet', storage: null }));
}

function activeSigner(client: ReturnType<typeof setup>) {
    const signer = client.wallet.getState().connected?.signer;
    assert(signer && isTransactionModifyingSigner(signer) && isTransactionSendingSigner(signer));
    expect(client.payer).toBe(signer);
    return signer;
}

afterEach(() => {
    for (const unregister of unregisterWallets.splice(0)) unregister();
});

describe.skipIf(!__BROWSER__)('wallet transaction version checks', () => {
    it('rejects v1 before either wallet operation', async () => {
        const wallet = registerMockWallet('MockV0Wallet', ['legacy', 0]);
        using client = setup();
        await client.wallet.connect(client.wallet.getState().wallets[0]);

        await expect(activeSigner(client).modifyAndSignTransactions([transaction(1)])).rejects.toThrow(
            'MockV0Wallet does not support transaction version 1. Supported versions: legacy, 0.',
        );
        await expect(activeSigner(client).signAndSendTransactions([transaction(1)])).rejects.toThrow(
            'MockV0Wallet does not support transaction version 1. Supported versions: legacy, 0.',
        );
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it('uses the capabilities of each wallet method', async () => {
        const wallet = registerMockWallet('DifferentVersions', ['legacy', 0, 1], ['legacy', 0]);
        using client = setup();
        await client.wallet.connect(client.wallet.getState().wallets[0]);
        const signer = activeSigner(client);

        await expect(signer.modifyAndSignTransactions([transaction(1)])).resolves.toHaveLength(1);
        await expect(signer.signAndSendTransactions([transaction(1)])).rejects.toThrow(
            'Supported versions: legacy, 0.',
        );
        expect(wallet.signTransaction).toHaveBeenCalledOnce();
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();

        await expect(signer.signAndSendTransactions([transaction('legacy'), transaction(0)])).resolves.toHaveLength(2);
        expect(wallet.signAndSendTransaction.mock.calls[0]).toHaveLength(2);
    });

    it('rejects the entire batch when a later transaction is unsupported', async () => {
        const wallet = registerMockWallet('MockV0Wallet', ['legacy', 0]);
        using client = setup();
        await client.wallet.connect(client.wallet.getState().wallets[0]);
        const signer = activeSigner(client);
        const mixed = [transaction(0), transaction(1)];

        await expect(signer.modifyAndSignTransactions(mixed)).rejects.toThrow('transaction version 1');
        await expect(signer.signAndSendTransactions(mixed)).rejects.toThrow('transaction version 1');
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it.each([{ versions: undefined }, { versions: [] }] as const)(
        'rejects when the signing feature declares $versions',
        async ({ versions }) => {
            const wallet = registerMockWallet('MissingVersions', versions);
            using client = setup();
            await client.wallet.connect(client.wallet.getState().wallets[0]);

            await expect(activeSigner(client).modifyAndSignTransactions([transaction('legacy')])).rejects.toThrow(
                'The wallet declares no supported versions.',
            );
            expect(wallet.signTransaction).not.toHaveBeenCalled();
        },
    );

    it('uses the active wallet after switching, disconnecting, and reconnecting', async () => {
        const old = registerMockWallet('MockV0Wallet', ['legacy', 0]);
        const next = registerMockWallet('MockV1Wallet', [1], [1]);
        using client = setup();
        const wallets = client.wallet.getState().wallets;
        const v0 = wallets.find(wallet => wallet.name === 'MockV0Wallet')!;
        const v1 = wallets.find(wallet => wallet.name === 'MockV1Wallet')!;

        await client.wallet.connect(v0);
        await expect(activeSigner(client).signAndSendTransactions([transaction(1)])).rejects.toThrow('MockV0Wallet');
        await client.wallet.connect(v1);
        await expect(activeSigner(client).signAndSendTransactions([transaction(1)])).resolves.toHaveLength(1);
        await client.wallet.disconnect();
        expect(() => client.payer).toThrow('No signing wallet connected');
        await client.wallet.connect(v0);
        await expect(activeSigner(client).signAndSendTransactions([transaction(1)])).rejects.toThrow('MockV0Wallet');
        expect(old.signAndSendTransaction).not.toHaveBeenCalled();
        expect(next.signAndSendTransaction).toHaveBeenCalledOnce();
    });
});
