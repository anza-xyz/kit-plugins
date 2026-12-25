// @vitest-environment node
// These tests send requests through the default transport from Kit. In the React
// Native project, it resolves to a build that relies on Node's `AbortSignal` and
// therefore doesn't work with the one from `happy-dom`.
import { address, createClient, TransactionSigner } from '@solana/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    solanaDevnetRpc,
    solanaLocalRpc,
    solanaMainnetRpc,
    solanaRpc,
    solanaRpcConnection,
    SolanaRpcConnectionConfig,
    solanaTestnetRpc,
} from '../src';

const RPC_URL = 'https://my-rpc.com';

type SentRequest = { headers: Record<string, string>; method: string; params: unknown[]; sentAt: number };

// We mock `fetch` rather than the transport so that the tests observe the HTTP
// requests that would actually reach the RPC provider.
let sentRequests: SentRequest[];
const mockFetch = vi.fn();

function getRpc(config: Omit<SolanaRpcConnectionConfig<string>, 'rpcUrl'>) {
    return createClient().use(solanaRpcConnection<string>({ rpcUrl: RPC_URL, ...config })).rpc;
}

/** Returns how many milliseconds after the start of the test each request was sent. */
function getSendTimes() {
    return sentRequests.map(({ sentAt }) => sentAt);
}

beforeEach(() => {
    vi.useFakeTimers();
    sentRequests = [];
    const start = performance.now();
    mockFetch.mockReset();
    mockFetch.mockImplementation((_url: string, init: { body: string; headers: Record<string, string> }) => {
        const { id, method, params } = JSON.parse(init.body) as { id: string; method: string; params: unknown[] };
        sentRequests.push({ headers: init.headers, method, params, sentAt: performance.now() - start });
        return Promise.resolve(new Response(JSON.stringify({ id, jsonrpc: '2.0', result: params?.[0] ?? 42 })));
    });
    vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('maxRequestsPerSecond', () => {
    it('sends requests immediately while under the limit', async () => {
        const rpc = getRpc({ maxRequestsPerSecond: 3 });
        await Promise.all([rpc.getBlockTime(1n).send(), rpc.getBlockTime(2n).send(), rpc.getBlockTime(3n).send()]);
        expect(getSendTimes()).toStrictEqual([0, 0, 0]);
    });

    it('queues requests over the limit and sends them in order', async () => {
        const rpc = getRpc({ maxRequestsPerSecond: 2 });
        const responses = Promise.all([1n, 2n, 3n, 4n, 5n].map(slot => rpc.getBlockTime(slot).send()));

        await vi.advanceTimersByTimeAsync(999);
        expect(getSendTimes()).toStrictEqual([0, 0]);

        await vi.advanceTimersByTimeAsync(1001);
        expect(getSendTimes()).toStrictEqual([0, 0, 1000, 1000, 2000]);
        expect(sentRequests.map(({ params }) => params[0])).toStrictEqual([1, 2, 3, 4, 5]);
        expect((await responses).map(Number)).toStrictEqual([1, 2, 3, 4, 5]);
    });

    it('applies the limit to any one second period', async () => {
        const rpc = getRpc({ maxRequestsPerSecond: 2 });
        await rpc.getBlockTime(1n).send();
        await vi.advanceTimersByTimeAsync(900);
        const responses = Promise.all([2n, 3n, 4n].map(slot => rpc.getBlockTime(slot).send()));
        await vi.advanceTimersByTimeAsync(2000);
        await responses;

        // The third request waits for the first one to be a second old, and the
        // fourth one waits for the second one to be a second old.
        expect(getSendTimes()).toStrictEqual([0, 900, 1000, 1900]);
    });

    it('does not let new requests overtake queued ones', async () => {
        const rpc = getRpc({ maxRequestsPerSecond: 1 });
        const first = rpc.getBlockTime(1n).send();
        const second = rpc.getBlockTime(2n).send();
        await vi.advanceTimersByTimeAsync(500);
        const third = rpc.getBlockTime(3n).send();
        await vi.advanceTimersByTimeAsync(1500);
        await Promise.all([first, second, third]);
        expect(sentRequests.map(({ params }) => params[0])).toStrictEqual([1, 2, 3]);
        expect(getSendTimes()).toStrictEqual([0, 1000, 2000]);
    });

    it('shares the limit between all RPC methods', async () => {
        const rpc = getRpc({ maxRequestsPerSecond: 1 });
        const responses = Promise.all([
            rpc.getSlot().send(),
            rpc.getBalance(address('11111111111111111111111111111111')).send(),
        ]);
        await vi.advanceTimersByTimeAsync(1000);
        await responses;
        expect(sentRequests.map(({ method }) => method)).toStrictEqual(['getSlot', 'getBalance']);
        expect(getSendTimes()).toStrictEqual([0, 1000]);
    });

    it('keeps processing the queue when a request fails', async () => {
        const rpc = getRpc({ maxRequestsPerSecond: 1 });
        mockFetch.mockRejectedValueOnce(new Error('Network error'));
        const first = rpc.getBlockTime(1n).send();
        const second = rpc.getBlockTime(2n).send();
        await expect(first).rejects.toThrow('Network error');
        await vi.advanceTimersByTimeAsync(1000);
        await second;
        expect(getSendTimes()).toStrictEqual([1000]);
    });

    it('does not limit requests when omitted', async () => {
        const rpc = getRpc({});
        await Promise.all(Array.from({ length: 50 }, (_, i) => rpc.getBlockTime(BigInt(i)).send()));
        expect(getSendTimes()).toStrictEqual(Array(50).fill(0));
    });

    it('keeps forwarding the `rpcConfig` options', async () => {
        const rpc = getRpc({ maxRequestsPerSecond: 1, rpcConfig: { headers: { 'x-api-key': 'my-key' } } });
        await rpc.getSlot().send();
        expect(sentRequests[0].headers).toMatchObject({ 'x-api-key': 'my-key' });
        expect(sentRequests[0].headers).toHaveProperty('solana-client');
    });

    it('limits requests from every Solana RPC plugin', async () => {
        const payer = {} as TransactionSigner;
        const config = { maxRequestsPerSecond: 1, rpcUrl: RPC_URL };
        const client = createClient().use(() => ({ payer }));
        const clients = [
            client.use(solanaRpc(config)),
            client.use(solanaMainnetRpc(config)),
            client.use(solanaDevnetRpc(config)),
            client.use(solanaTestnetRpc(config)),
            client.use(solanaLocalRpc(config)),
        ];
        for (const { rpc } of clients) {
            sentRequests = [];
            const responses = Promise.all([rpc.getBlockTime(1n).send(), rpc.getBlockTime(2n).send()]);
            await vi.advanceTimersByTimeAsync(999);
            expect(sentRequests).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(sentRequests).toHaveLength(2);
            await responses;
        }
    });

    it.each([0, -1, NaN, Infinity, 1.5])('throws when set to %d', maxRequestsPerSecond => {
        expect(() => solanaRpcConnection({ maxRequestsPerSecond, rpcUrl: RPC_URL })).toThrow(
            `\`maxRequestsPerSecond\` must be a positive integer, got ${maxRequestsPerSecond}.`,
        );
    });

    describe('with identical requests', () => {
        it('counts requests coalesced into a single HTTP request once', async () => {
            const rpc = getRpc({ maxRequestsPerSecond: 2 });
            await Promise.all([
                rpc.getBlockTime(1n).send(),
                rpc.getBlockTime(1n).send(),
                rpc.getBlockTime(1n).send(),
                rpc.getBlockTime(2n).send(),
            ]);
            expect(getSendTimes()).toStrictEqual([0, 0]);
        });

        it('coalesces them when they are queued', async () => {
            const rpc = getRpc({ maxRequestsPerSecond: 1 });
            const responses = Promise.all([
                rpc.getBlockTime(1n).send(),
                rpc.getBlockTime(2n).send(),
                rpc.getBlockTime(2n).send(),
                rpc.getBlockTime(3n).send(),
            ]);
            await vi.advanceTimersByTimeAsync(2000);
            expect((await responses).map(Number)).toStrictEqual([1, 2, 2, 3]);
            expect(getSendTimes()).toStrictEqual([0, 1000, 2000]);
        });

        it('counts them separately when they are not sent at the same time', async () => {
            const rpc = getRpc({ maxRequestsPerSecond: 1 });
            await rpc.getBlockTime(1n).send();
            const second = rpc.getBlockTime(1n).send();
            await vi.advanceTimersByTimeAsync(1000);
            await second;
            expect(getSendTimes()).toStrictEqual([0, 1000]);
        });

        it('still sends the request when only some of them are aborted', async () => {
            const rpc = getRpc({ maxRequestsPerSecond: 1 });
            const abortController = new AbortController();
            const first = rpc.getBlockTime(1n).send();
            const aborted = rpc.getBlockTime(2n).send({ abortSignal: abortController.signal });
            const kept = rpc.getBlockTime(2n).send();
            abortController.abort(new Error('No longer needed'));
            await expect(aborted).rejects.toThrow('No longer needed');
            await vi.advanceTimersByTimeAsync(1000);
            await Promise.all([first, kept]);
            expect(getSendTimes()).toStrictEqual([0, 1000]);
        });
    });

    describe('with abort signals', () => {
        it('rejects queued requests with the abort reason without using up the limit', async () => {
            const rpc = getRpc({ maxRequestsPerSecond: 1 });
            const abortController = new AbortController();
            const reason = new Error('No longer needed');
            const first = rpc.getBlockTime(1n).send();
            const aborted = rpc.getBlockTime(2n).send({ abortSignal: abortController.signal });
            const third = rpc.getBlockTime(3n).send();
            await vi.advanceTimersByTimeAsync(500);
            abortController.abort(reason);
            await expect(aborted).rejects.toBe(reason);
            await vi.advanceTimersByTimeAsync(500);
            await Promise.all([first, third]);

            // The third request takes the place of the aborted one.
            expect(sentRequests.map(({ params }) => params[0])).toStrictEqual([1, 3]);
            expect(getSendTimes()).toStrictEqual([0, 1000]);
        });

        it('rejects already aborted requests without using up the limit', async () => {
            const rpc = getRpc({ maxRequestsPerSecond: 1 });
            const reason = new Error('No longer needed');
            const aborted = rpc.getBlockTime(1n).send({ abortSignal: AbortSignal.abort(reason) });
            await expect(aborted).rejects.toBe(reason);
            await rpc.getBlockTime(2n).send();
            expect(sentRequests.map(({ params }) => params[0])).toStrictEqual([2]);
            expect(getSendTimes()).toStrictEqual([0]);
        });

        it('does not leave a timer running once every queued request is aborted', async () => {
            const rpc = getRpc({ maxRequestsPerSecond: 1 });
            const abortController = new AbortController();
            await rpc.getBlockTime(1n).send();
            const aborted = rpc.getBlockTime(2n).send({ abortSignal: abortController.signal });
            expect(vi.getTimerCount()).toBe(1);
            abortController.abort();
            await expect(aborted).rejects.toBe(abortController.signal.reason);
            expect(vi.getTimerCount()).toBe(0);
        });

        it('still aborts requests that were already sent', async () => {
            const rpc = getRpc({ maxRequestsPerSecond: 1 });
            const abortController = new AbortController();
            const reason = new Error('No longer needed');
            mockFetch.mockReturnValueOnce(new Promise(() => {}));
            const aborted = rpc.getBlockTime(1n).send({ abortSignal: abortController.signal });
            abortController.abort(reason);
            await expect(aborted).rejects.toBe(reason);
        });
    });
});
