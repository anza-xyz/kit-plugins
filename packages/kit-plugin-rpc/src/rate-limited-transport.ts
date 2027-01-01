import { RpcTransport } from '@solana/kit';

/** The length of the period to which the limit applies, in milliseconds. */
const WINDOW_MS = 1_000;

/**
 * A place in the queue for a single HTTP request, shared by every identical
 * request that will be coalesced into it.
 */
type Slot = {
    isReleased: boolean;
    readonly sendCallbacks: Set<() => void>;
};

/**
 * Wraps an {@link RpcTransport} so that it sends at most `maxRequestsPerSecond`
 * requests in any one second period.
 *
 * Requests are sent immediately while under the limit. Requests over the limit
 * are queued and sent in order, as soon as the limit allows it. Requests that
 * are aborted while queued reject with the abort reason and leave the queue
 * without counting towards the limit.
 *
 * The default transport from Kit coalesces identical requests made in the same
 * runloop into a single HTTP request. Since that happens inside the wrapped
 * transport, identical requests made in the same runloop share a place in the
 * queue and are forwarded together. This way they are still coalesced, and only
 * count once towards the limit.
 *
 * @param transport - The transport to limit. It is expected to coalesce
 * identical requests, like the ones from {@link createDefaultRpcTransport}.
 * @param maxRequestsPerSecond - The maximum number of requests per second.
 * @returns A transport that enforces the limit.
 * @throws If `maxRequestsPerSecond` is not a positive integer.
 *
 * @example
 * ```ts
 * const transport = createDefaultRpcTransport({ url: 'https://api.mainnet-beta.solana.com' });
 * const rpc = createSolanaRpcFromTransport(getRateLimitedTransport(transport, 10));
 * ```
 */
export function getRateLimitedTransport<TTransport extends RpcTransport>(
    transport: TTransport,
    maxRequestsPerSecond: number,
): TTransport {
    if (!Number.isInteger(maxRequestsPerSecond) || maxRequestsPerSecond <= 0) {
        throw new Error(`\`maxRequestsPerSecond\` must be a positive integer, got ${maxRequestsPerSecond}.`);
    }

    // When the most recent requests were sent, oldest first. Never holds more
    // than `maxRequestsPerSecond` items.
    const sentAt: number[] = [];
    const queue: Slot[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let currentRunloopSlots: Map<string, Slot> | undefined;

    function processQueue() {
        // A running timer means the limit is reached and requests are waiting.
        if (timer !== undefined) return;

        while (queue.length > 0) {
            const now = performance.now();
            if (sentAt.length === maxRequestsPerSecond) {
                const delay = sentAt[0] + WINDOW_MS - now;
                if (delay > 0) {
                    timer = setTimeout(() => {
                        timer = undefined;
                        processQueue();
                    }, Math.ceil(delay));
                    return;
                }
                sentAt.shift();
            }
            sentAt.push(now);
            const slot = queue.shift()!;
            slot.isReleased = true;
            slot.sendCallbacks.forEach(send => send());
        }
    }

    function getSlot(payload: unknown): Slot {
        if (!currentRunloopSlots) {
            currentRunloopSlots = new Map();
            queueMicrotask(() => (currentRunloopSlots = undefined));
        }
        const key = getCoalescingKey(payload);
        let slot = currentRunloopSlots.get(key);
        // A slot without callbacks was removed from the queue because all of its
        // requests were aborted.
        if (!slot || (!slot.isReleased && slot.sendCallbacks.size === 0)) {
            slot = { isReleased: false, sendCallbacks: new Set() };
            currentRunloopSlots.set(key, slot);
        }
        return slot;
    }

    return function rateLimitedTransport<TResponse>(request: Parameters<RpcTransport>[0]) {
        const { payload, signal } = request;
        return new Promise<TResponse>((resolve, reject) => {
            if (signal?.aborted) {
                // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Aborts reject with the caller's reason as-is.
                reject(signal.reason);
                return;
            }

            const slot = getSlot(payload);
            const send = () => {
                signal?.removeEventListener('abort', handleAbort);
                transport<TResponse>(request).then(resolve, reject);
            };
            const handleAbort = () => {
                slot.sendCallbacks.delete(send);
                if (slot.sendCallbacks.size === 0) {
                    queue.splice(queue.indexOf(slot), 1);
                }
                if (queue.length === 0) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Aborts reject with the caller's reason as-is.
                reject(signal!.reason);
            };

            if (slot.isReleased) {
                send();
                return;
            }

            signal?.addEventListener('abort', handleAbort, { once: true });
            slot.sendCallbacks.add(send);
            if (slot.sendCallbacks.size === 1) {
                queue.push(slot);
                processQueue();
            }
        });
    } as TTransport;
}

/**
 * Returns a key that is the same for requests that the default transport
 * coalesces, i.e. requests for the same method with the same params.
 */
function getCoalescingKey(payload: unknown): string {
    const { method, params } = payload as { method?: unknown; params?: unknown };
    return JSON.stringify([method, params], (_, value: unknown) =>
        typeof value === 'bigint' ? { bigint: value.toString() } : value,
    );
}
