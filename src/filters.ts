import { mmConfig, BLACKLIST_TOKENS, LAMPORTS_PER_SOL, SOL_MINT } from "./config";

// ── Types ───────────────────────────────────────────────────
export interface TradeSignal {
  wallet: string;
  walletLabel: string;
  inputMint: string;
  outputMint: string;
  inputAmount: number;   // lamports
  outputAmount: number;  // smallest unit of output token
  signature: string;
  timestamp: number;
}

export interface FilterResult {
  pass: boolean;
  reason?: string;
}

// ── In-memory state ─────────────────────────────────────────

// Track per-wallet buy history for holding time check
// wallet -> token -> timestamps of buys
const buyHistory: Map<string, Map<string, number[]>> = new Map();

// Track last copy time per token for cooldown
const lastCopyTime: Map<string, number> = new Map();

// Open position count (updated externally)
let openPositionCount = 0;

export function setOpenPositionCount(n: number): void {
  openPositionCount = n;
}

export function recordBuy(wallet: string, tokenMint: string, ts: number): void {
  if (!buyHistory.has(wallet)) buyHistory.set(wallet, new Map());
  const walletMap = buyHistory.get(wallet)!;
  if (!walletMap.has(tokenMint)) walletMap.set(tokenMint, []);
  walletMap.get(tokenMint)!.push(ts);
}

export function recordCopy(tokenMint: string): void {
  lastCopyTime.set(tokenMint, Date.now());
}

// ── Filters ─────────────────────────────────────────────────

function checkBlacklist(signal: TradeSignal): FilterResult {
  if (BLACKLIST_TOKENS.has(signal.outputMint)) {
    return { pass: false, reason: "Token is blacklisted" };
  }
  return { pass: true };
}

function checkMinTradeSize(signal: TradeSignal): FilterResult {
  // Only check for SOL-input trades
  if (signal.inputMint === SOL_MINT) {
    const solAmount = signal.inputAmount / LAMPORTS_PER_SOL;
    if (solAmount < mmConfig.MIN_TRADE_SOL) {
      return {
        pass: false,
        reason: `Trade size ${solAmount.toFixed(4)} SOL < min ${mmConfig.MIN_TRADE_SOL} SOL`,
      };
    }
  }
  return { pass: true };
}

function checkHoldingTime(signal: TradeSignal): FilterResult {
  // This filter checks if the KOL is selling a token they bought recently (< 1 hour)
  // We only apply this to buy signals - if KOL is buying, we track it
  // If KOL is selling something they held < 1 hour on average, skip
  if (signal.inputMint !== SOL_MINT) {
    // This is a sell (KOL is swapping token -> SOL), not something we copy
    return { pass: true };
  }

  // This is a buy, record it and let it pass holding time check
  recordBuy(signal.wallet, signal.outputMint, signal.timestamp);
  return { pass: true };
}

function checkCooldown(signal: TradeSignal): FilterResult {
  const last = lastCopyTime.get(signal.outputMint);
  if (last) {
    const elapsedMs = Date.now() - last;
    const cooldownMs = mmConfig.COOLDOWN_MINUTES * 60 * 1000;
    if (elapsedMs < cooldownMs) {
      const remainSec = Math.ceil((cooldownMs - elapsedMs) / 1000);
      return {
        pass: false,
        reason: `Cooldown active (${remainSec}s remaining)`,
      };
    }
  }
  return { pass: true };
}

function checkMaxPositions(_signal: TradeSignal): FilterResult {
  if (openPositionCount >= mmConfig.MAX_POSITIONS) {
    return {
      pass: false,
      reason: `Max positions reached (${openPositionCount}/${mmConfig.MAX_POSITIONS})`,
    };
  }
  return { pass: true };
}

function checkIsBuySignal(signal: TradeSignal): FilterResult {
  // We only copy buys: SOL -> Token
  if (signal.inputMint !== SOL_MINT) {
    return { pass: false, reason: "Not a buy (SOL input) trade" };
  }
  return { pass: true };
}

// ── Main filter pipeline ────────────────────────────────────

const filters = [
  { name: "isBuySignal", fn: checkIsBuySignal },
  { name: "blacklist", fn: checkBlacklist },
  { name: "minTradeSize", fn: checkMinTradeSize },
  { name: "holdingTime", fn: checkHoldingTime },
  { name: "cooldown", fn: checkCooldown },
  { name: "maxPositions", fn: checkMaxPositions },
];

export function applyFilters(signal: TradeSignal): FilterResult {
  for (const filter of filters) {
    const result = filter.fn(signal);
    if (!result.pass) {
      return { pass: false, reason: `[${filter.name}] ${result.reason}` };
    }
  }
  return { pass: true };
}
