import "server-only";
import type { ChainHistory, Pair, Receipt } from "@/lib/contracts";

const sepoliaChainId = 11155111;
// keccak256("PriceSubmitted(string,int256,uint256,address)")
const priceSubmittedTopic = "0xf7c154a9aaa42edfde55542ee1732563a130bad00c142426902340112fb139ef";
// The pair is an indexed string, so logs carry keccak256(pair) instead of the text.
const pairTopics: Record<string, Pair> = {
  "0x0b43555ace6b39aae1b894097d0a9fc17f504c62fea598fa206cc6f5088e6e45": "ETH/USD",
  "0xee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489": "BTC/USD",
};
const maxReceipts = 30;
const cacheMs = 30_000;

type Log = { topics: string[]; data: string; blockNumber: string; logIndex: string; transactionHash: string; removed?: boolean };
type Config = { rpc: URL; contract: string; fromBlock: number };

export class ChainError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

let cached: { expiresAt: number; history: ChainHistory } | null = null;

function config(): Config {
  const rpc = process.env.SEPOLIA_RPC_URL;
  const contract = process.env.ORACLE_CONTRACT_ADDRESS;
  const fromBlock = Number(process.env.ORACLE_DEPLOY_BLOCK);
  if (!rpc || !contract || !process.env.ORACLE_DEPLOY_BLOCK) throw new ChainError("On-chain history is not configured.", 503);
  let url: URL;
  try {
    url = new URL(rpc);
  } catch {
    throw new ChainError("On-chain history is not configured correctly.", 503);
  }
  if (!["http:", "https:"].includes(url.protocol) || !/^0x[a-fA-F0-9]{40}$/.test(contract) || !Number.isSafeInteger(fromBlock) || fromBlock < 0) {
    throw new ChainError("On-chain history is not configured correctly.", 503);
  }
  return { rpc: url, contract, fromBlock };
}

async function call<T>(rpc: URL, method: string, params: unknown[]): Promise<T> {
  let body: { result?: T; error?: unknown };
  try {
    const response = await fetch(rpc, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (!response.ok) throw new Error();
    body = await response.json();
  } catch {
    throw new ChainError("Cannot reach the Sepolia RPC. On-chain history is unavailable.", 502);
  }
  // Provider errors can echo the RPC URL (and its API key); never forward them.
  if (body.error !== undefined || body.result === undefined) throw new ChainError("The Sepolia RPC rejected the history query.", 502);
  return body.result;
}

function receipt(log: Log): Receipt | null {
  const pair = pairTopics[log.topics[1]?.toLowerCase()];
  const words = /^0x([0-9a-fA-F]{64})([0-9a-fA-F]{64})$/.exec(log.data);
  if (log.removed || !pair || !words || !/^0x[a-fA-F0-9]{64}$/.test(log.transactionHash)) return null;
  // int256 price: the contract rejects non-positive values, so a set sign bit or zero means a corrupt log.
  if (/^[89a-fA-F]/.test(words[1]) || !/[1-9a-fA-F]/.test(words[1])) return null;
  const timestamp = Number(BigInt(`0x${words[2]}`));
  if (!Number.isSafeInteger(timestamp)) return null;
  return { pair, price: BigInt(`0x${words[1]}`).toString(), timestamp, txHash: log.transactionHash, blockNumber: parseInt(log.blockNumber, 16) };
}

export async function chainHistory(): Promise<ChainHistory> {
  if (cached && cached.expiresAt > Date.now()) return cached.history;
  const { rpc, contract, fromBlock } = config();
  const chainId = await call<string>(rpc, "eth_chainId", []);
  if (parseInt(chainId, 16) !== sepoliaChainId) throw new ChainError("The configured RPC is not connected to Sepolia.", 502);
  const logs = await call<Log[]>(rpc, "eth_getLogs", [{ address: contract, topics: [priceSubmittedTopic], fromBlock: `0x${fromBlock.toString(16)}`, toBlock: "latest" }]);
  if (!Array.isArray(logs)) throw new ChainError("The Sepolia RPC returned an unexpected response.", 502);
  const receipts = logs
    .sort((a, b) => parseInt(b.blockNumber, 16) - parseInt(a.blockNumber, 16) || parseInt(b.logIndex, 16) - parseInt(a.logIndex, 16))
    .map(receipt)
    .filter((value): value is Receipt => value !== null)
    .slice(0, maxReceipts);
  const history: ChainHistory = { chainId: sepoliaChainId, contractAddress: contract, explorerBaseUrl: "https://sepolia.etherscan.io", receipts };
  cached = { expiresAt: Date.now() + cacheMs, history };
  return history;
}
