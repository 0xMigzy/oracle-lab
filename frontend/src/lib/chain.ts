import "server-only";
import { z } from "zod";
import type { ChainHistory, Pair, Receipt } from "@/lib/contracts";

const sepoliaChainId = 11155111;
// Etherscan-compatible API; needs no key and is not limited to a small block range.
const blockscoutApi = "https://eth-sepolia.blockscout.com/api";
// keccak256("PriceSubmitted(string,int256,uint256,address)")
const priceSubmittedTopic = "0xf7c154a9aaa42edfde55542ee1732563a130bad00c142426902340112fb139ef";
// The pair is an indexed string, so logs carry keccak256(pair) instead of the text.
const pairTopics: Record<string, Pair> = {
  "0x0b43555ace6b39aae1b894097d0a9fc17f504c62fea598fa206cc6f5088e6e45": "ETH/USD",
  "0xee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489": "BTC/USD",
};
const maxReceipts = 30;
const cacheMs = 30_000;
const timeoutMs = 10_000;

const word = /^0x[a-fA-F0-9]{64}$/;
// At most 13 hex digits keeps the value a safe integer. Etherscan-style APIs may write zero as "0x".
const quantity = z.string().regex(/^0x[a-fA-F0-9]{0,13}$/).transform((value) => (value === "0x" ? 0 : parseInt(value, 16)));
const logSchema = z.object({
  // Blockscout pads unused topic slots with null.
  topics: z.array(z.string().regex(word).nullable()),
  data: z.string().regex(/^0x[a-fA-F0-9]*$/),
  blockNumber: quantity,
  logIndex: quantity,
  transactionHash: z.string().regex(word),
});
type Log = z.infer<typeof logSchema>;
const responseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("1"), result: z.array(logSchema) }),
  z.object({ status: z.literal("0"), message: z.string(), result: z.unknown() }),
]);

export class ChainError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

let cached: { expiresAt: number; history: ChainHistory } | null = null;

function config(): { contract: string; fromBlock: number } {
  const contract = process.env.ORACLE_CONTRACT_ADDRESS;
  const fromBlock = Number(process.env.ORACLE_DEPLOY_BLOCK);
  if (!contract || !process.env.ORACLE_DEPLOY_BLOCK) throw new ChainError("On-chain history is not configured.", 503);
  if (!/^0x[a-fA-F0-9]{40}$/.test(contract) || !Number.isSafeInteger(fromBlock) || fromBlock < 0) {
    throw new ChainError("On-chain history is not configured correctly.", 503);
  }
  return { contract, fromBlock };
}

async function fetchLogs(contract: string, fromBlock: number): Promise<Log[]> {
  const url = new URL(blockscoutApi);
  url.search = new URLSearchParams({
    module: "logs",
    action: "getLogs",
    fromBlock: String(fromBlock),
    toBlock: "latest",
    address: contract,
    topic0: priceSubmittedTopic,
  }).toString();
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { headers: { Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    text = await response.text();
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new ChainError("Blockscout timed out. On-chain history is unavailable.", 504);
    }
    throw new ChainError("Cannot reach Blockscout. On-chain history is unavailable.", 502);
  }
  if (!response.ok) throw new ChainError("Cannot reach Blockscout. On-chain history is unavailable.", 502);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) throw new ChainError("Blockscout returned an unexpected response.", 502);
  if (parsed.data.status === "1") return parsed.data.result;
  // An empty result is reported as status "0"; every other "0" is an error. Its message is never forwarded.
  const { message, result } = parsed.data;
  if (message === "No logs found" && Array.isArray(result) && result.length === 0) return [];
  throw new ChainError("Blockscout rejected the history query.", 502);
}

function receipt(log: Log): Receipt | null {
  const pairTopic = log.topics[1];
  const pair = pairTopic ? pairTopics[pairTopic.toLowerCase()] : undefined;
  const words = /^0x([0-9a-fA-F]{64})([0-9a-fA-F]{64})$/.exec(log.data);
  if (log.topics[0]?.toLowerCase() !== priceSubmittedTopic || !pair || !words) return null;
  // int256 price: the contract rejects non-positive values, so a set sign bit or zero means a corrupt log.
  if (/^[89a-fA-F]/.test(words[1]) || !/[1-9a-fA-F]/.test(words[1])) return null;
  const timestamp = Number(BigInt(`0x${words[2]}`));
  if (!Number.isSafeInteger(timestamp)) return null;
  return { pair, price: BigInt(`0x${words[1]}`).toString(), timestamp, txHash: log.transactionHash, blockNumber: log.blockNumber };
}

async function readHistory(): Promise<ChainHistory> {
  const { contract, fromBlock } = config();
  const logs = await fetchLogs(contract, fromBlock);
  const receipts = logs
    .sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex)
    .map(receipt)
    .filter((value): value is Receipt => value !== null)
    .slice(0, maxReceipts);
  return { chainId: sepoliaChainId, contractAddress: contract, explorerBaseUrl: "https://sepolia.etherscan.io", receipts };
}

export async function chainHistory(): Promise<ChainHistory> {
  if (cached && cached.expiresAt > Date.now()) return cached.history;
  try {
    const history = await readHistory();
    cached = { expiresAt: Date.now() + cacheMs, history };
    return history;
  } catch (error) {
    if (!cached) throw error;
    // Serve the last good result and wait a full cache period before trying Blockscout again.
    cached = { expiresAt: Date.now() + cacheMs, history: cached.history };
    return cached.history;
  }
}
