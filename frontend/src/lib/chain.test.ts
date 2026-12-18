import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const contract = "0x5178A4Ed5A008feE6153c85815445C1d7d76c4d7";
const topic0 = "0xf7c154a9aaa42edfde55542ee1732563a130bad00c142426902340112fb139ef";
const ethTopic = "0x0b43555ace6b39aae1b894097d0a9fc17f504c62fea598fa206cc6f5088e6e45";
const btcTopic = "0xee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489";
const submitterTopic = "0x0000000000000000000000006561961228a15988d946d9017510e813377ce473";

function hex(value: number, width: number): string {
  return value.toString(16).padStart(width, "0");
}

// Shaped like a real Blockscout getLogs entry, including the null-padded topic slot.
function log({ pair = ethTopic, price = 300000000000, timestamp = 1792499868, block = 11955342, index = 107, tx = 1 }: {
  pair?: string | null; price?: number; timestamp?: number; block?: number; index?: number; tx?: number;
} = {}) {
  return {
    address: contract.toLowerCase(),
    blockNumber: `0x${block.toString(16)}`,
    data: `0x${hex(price, 64)}${hex(timestamp, 64)}`,
    gasPrice: "0x15",
    gasUsed: "0xc21f2",
    logIndex: `0x${index.toString(16)}`,
    timeStamp: `0x${timestamp.toString(16)}`,
    topics: [topic0, pair, submitterTopic, null],
    transactionHash: `0x${hex(tx, 64)}`,
    transactionIndex: "0x4c",
  };
}

function respond(body: unknown, status = 200) {
  const fetchMock = vi.fn(async (_url: URL, _init?: RequestInit) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

// chain.ts caches at module level; load a fresh copy per test.
async function load() {
  vi.resetModules();
  return import("./chain");
}

beforeEach(() => {
  vi.stubEnv("ORACLE_CONTRACT_ADDRESS", contract);
  vi.stubEnv("ORACLE_DEPLOY_BLOCK", "11955305");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("chainHistory", () => {
  it("returns receipts from a valid response, newest first", async () => {
    // Blockscout lists logs oldest first.
    const fetchMock = respond({ status: "1", message: "OK", result: [
      log({ pair: ethTopic, price: 300000000000, block: 11955342, index: 107, tx: 1 }),
      log({ pair: btcTopic, price: 6000000000000, block: 11955425, index: 3, tx: 2 }),
      log({ pair: btcTopic, price: 6100000000000, block: 11955549, index: 0, tx: 3 }),
      log({ pair: ethTopic, price: 310000000000, block: 11955549, index: 9, tx: 4 }),
    ] });
    const { chainHistory } = await load();

    const history = await chainHistory();

    expect(history.chainId).toBe(11155111);
    expect(history.contractAddress).toBe(contract);
    expect(history.receipts.map((receipt) => [receipt.blockNumber, receipt.pair, receipt.price])).toEqual([
      [11955549, "ETH/USD", "310000000000"],
      [11955549, "BTC/USD", "6100000000000"],
      [11955425, "BTC/USD", "6000000000000"],
      [11955342, "ETH/USD", "300000000000"],
    ]);
    expect(history.receipts[3]).toMatchObject({ timestamp: 1792499868, txHash: `0x${hex(1, 64)}` });
    const url = fetchMock.mock.calls[0][0];
    expect(url.origin + url.pathname).toBe("https://eth-sepolia.blockscout.com/api");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      module: "logs", action: "getLogs", fromBlock: "11955305", toBlock: "latest", address: contract, topic0,
    });
  });

  it("keeps only the 30 newest receipts", async () => {
    respond({ status: "1", message: "OK", result: Array.from({ length: 35 }, (_, i) => log({ block: 11955400 + i, tx: i + 1 })) });
    const { chainHistory } = await load();

    const { receipts } = await chainHistory();

    expect(receipts).toHaveLength(30);
    expect(receipts[0].blockNumber).toBe(11955434);
    expect(receipts[29].blockNumber).toBe(11955405);
  });

  it("accepts null topics and skips logs without a known pair", async () => {
    respond({ status: "1", message: "OK", result: [
      log({ pair: null, block: 11955500, tx: 1 }),
      log({ pair: ethTopic, block: 11955501, tx: 2 }),
    ] });
    const { chainHistory } = await load();

    const { receipts } = await chainHistory();

    expect(receipts.map((receipt) => receipt.txHash)).toEqual([`0x${hex(2, 64)}`]);
  });

  it("treats Blockscout's 'No logs found' as an empty history", async () => {
    respond({ message: "No logs found", result: [], status: "0" });
    const { chainHistory } = await load();

    await expect(chainHistory()).resolves.toMatchObject({ receipts: [] });
  });

  it("reports an error response without forwarding its message", async () => {
    respond({ message: "Invalid address format", result: null, status: "0" });
    const { chainHistory } = await load();

    const error = await chainHistory().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ status: 502, message: "Blockscout rejected the history query." });
    expect((error as Error).message).not.toContain("Invalid address");
  });

  it("rejects a response that fails validation", async () => {
    respond({ status: "1", message: "OK", result: [{ ...log(), blockNumber: 11955342 }] });
    const { chainHistory } = await load();

    await expect(chainHistory()).rejects.toMatchObject({ status: 502, message: "Blockscout returned an unexpected response." });
  });

  it("times out after 10 seconds", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    // Like fetch: never settle on its own, reject with the signal's reason on abort. The timer then fires.
    vi.stubGlobal("fetch", vi.fn((_url: URL, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
      return promise;
    }));
    const { chainHistory } = await load();

    await expect(chainHistory()).rejects.toMatchObject({ status: 504, message: "Blockscout timed out. On-chain history is unavailable." });
    expect(timeout).toHaveBeenCalledWith(10_000);
  });

  it("caches for 30 seconds and serves the last good result when a refresh fails", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetchMock = respond({ status: "1", message: "OK", result: [log()] });
    const { chainHistory } = await load();
    const first = await chainHistory();

    now += 29_000;
    await chainHistory();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 2_000;
    fetchMock.mockImplementation(async () => { throw new TypeError("fetch failed"); });
    await expect(chainHistory()).resolves.toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // A failed refresh waits a full cache period before retrying.
    now += 29_000;
    await expect(chainHistory()).resolves.toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
