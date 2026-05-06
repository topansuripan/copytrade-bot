import {
  Connection,
  VersionedTransaction,
  TransactionConfirmationStrategy,
} from "@solana/web3.js";
import fetch from "node-fetch";
import {
  HELIUS_RPC_URL,
  WALLET_KEYPAIR,
  WALLET_PUBKEY,
  mmConfig,
  SOL_MINT,
  LAMPORTS_PER_SOL,
} from "./config";
import { notifyTradeExecuted, notifyPositionClosed, notifyError } from "./notify";
import { recordCopy } from "./filters";

// ── Types ───────────────────────────────────────────────────
export interface Position {
  tokenMint: string;
  entryPriceSol: number;   // SOL spent
  tokenAmount: number;      // tokens received (raw)
  timestamp: number;
}

interface JupiterQuoteResponse {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  routePlan: unknown[];
  [key: string]: unknown;
}

// ── State ───────────────────────────────────────────────────
const openPositions: Map<string, Position> = new Map();
const tradeHistory: Array<{
  tokenMint: string;
  side: "buy" | "sell";
  amountSol: number;
  pnlSol?: number;
  pnlPct?: number;
  timestamp: number;
  signature: string;
}> = [];

const connection = new Connection(HELIUS_RPC_URL, "confirmed");

const JUPITER_QUOTE_URL = "https://quote-api.jup.ag/v6/quote";
const JUPITER_SWAP_URL = "https://quote-api.jup.ag/v6/swap";

// ── Public API ──────────────────────────────────────────────

export function getOpenPositions(): Map<string, Position> {
  return openPositions;
}

export function getTradeHistory() {
  return tradeHistory.slice(-10);
}

export async function executeBuy(outputMint: string): Promise<string | null> {
  const amountLamports = Math.floor(mmConfig.COPY_AMOUNT_SOL * LAMPORTS_PER_SOL);

  console.log(
    `[trader] Executing buy: ${mmConfig.COPY_AMOUNT_SOL} SOL -> ${outputMint.slice(0, 8)}`
  );

  try {
    // 1. Get quote
    const quoteParams = new URLSearchParams({
      inputMint: SOL_MINT,
      outputMint,
      amount: amountLamports.toString(),
      slippageBps: mmConfig.MAX_SLIPPAGE_BPS.toString(),
    });
    const quoteRes = await fetch(`${JUPITER_QUOTE_URL}?${quoteParams}`);
    if (!quoteRes.ok) {
      const errText = await quoteRes.text();
      throw new Error(`Jupiter quote failed: ${quoteRes.status} ${errText}`);
    }
    const quoteData = (await quoteRes.json()) as JupiterQuoteResponse;

    // 2. Get swap transaction
    const swapRes = await fetch(JUPITER_SWAP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse: quoteData,
        userPublicKey: WALLET_PUBKEY.toString(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: "auto",
      }),
    });
    if (!swapRes.ok) {
      const errText = await swapRes.text();
      throw new Error(`Jupiter swap failed: ${swapRes.status} ${errText}`);
    }
    const swapData = (await swapRes.json()) as { swapTransaction: string };

    // 3. Deserialize and sign
    const txBuf = Buffer.from(swapData.swapTransaction, "base64");
    const tx = VersionedTransaction.deserialize(txBuf);
    tx.sign([WALLET_KEYPAIR]);

    // 4. Send
    const rawTx = tx.serialize();
    const signature = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      maxRetries: 2,
    });
    console.log(`[trader] Transaction sent: ${signature}`);

    // 5. Confirm
    const latestBlockhash = await connection.getLatestBlockhash("confirmed");
    const strategy: TransactionConfirmationStrategy = {
      signature,
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
    };
    await connection.confirmTransaction(strategy, "confirmed");
    console.log(`[trader] Transaction confirmed: ${signature}`);

    // 6. Track position
    const outAmount = parseFloat(quoteData.outAmount);
    openPositions.set(outputMint, {
      tokenMint: outputMint,
      entryPriceSol: mmConfig.COPY_AMOUNT_SOL,
      tokenAmount: outAmount,
      timestamp: Date.now(),
    });

    recordCopy(outputMint);

    tradeHistory.push({
      tokenMint: outputMint,
      side: "buy",
      amountSol: mmConfig.COPY_AMOUNT_SOL,
      timestamp: Date.now(),
      signature,
    });

    await notifyTradeExecuted(outputMint, mmConfig.COPY_AMOUNT_SOL, outAmount, signature);
    return signature;
  } catch (err: any) {
    console.error(`[trader] Buy failed: ${err.message}`);
    await notifyError("Buy swap", err.message);
    return null;
  }
}

export async function executeSell(
  tokenMint: string,
  reason: string
): Promise<string | null> {
  const position = openPositions.get(tokenMint);
  if (!position) {
    console.warn(`[trader] No open position for ${tokenMint}`);
    return null;
  }

  console.log(
    `[trader] Executing sell: ${tokenMint.slice(0, 8)} -> SOL (${reason})`
  );

  try {
    // 1. Get quote (token -> SOL)
    const quoteParams = new URLSearchParams({
      inputMint: tokenMint,
      outputMint: SOL_MINT,
      amount: Math.floor(position.tokenAmount).toString(),
      slippageBps: mmConfig.MAX_SLIPPAGE_BPS.toString(),
    });
    const quoteRes = await fetch(`${JUPITER_QUOTE_URL}?${quoteParams}`);
    if (!quoteRes.ok) {
      const errText = await quoteRes.text();
      throw new Error(`Jupiter quote failed: ${quoteRes.status} ${errText}`);
    }
    const quoteData = (await quoteRes.json()) as JupiterQuoteResponse;

    // 2. Get swap transaction
    const swapRes = await fetch(JUPITER_SWAP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse: quoteData,
        userPublicKey: WALLET_PUBKEY.toString(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: "auto",
      }),
    });
    if (!swapRes.ok) {
      const errText = await swapRes.text();
      throw new Error(`Jupiter swap failed: ${swapRes.status} ${errText}`);
    }
    const swapData = (await swapRes.json()) as { swapTransaction: string };

    // 3. Deserialize and sign
    const txBuf = Buffer.from(swapData.swapTransaction, "base64");
    const tx = VersionedTransaction.deserialize(txBuf);
    tx.sign([WALLET_KEYPAIR]);

    // 4. Send
    const rawTx = tx.serialize();
    const signature = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      maxRetries: 2,
    });
    console.log(`[trader] Sell transaction sent: ${signature}`);

    // 5. Confirm
    const latestBlockhash = await connection.getLatestBlockhash("confirmed");
    const strategy: TransactionConfirmationStrategy = {
      signature,
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
    };
    await connection.confirmTransaction(strategy, "confirmed");
    console.log(`[trader] Sell confirmed: ${signature}`);

    // 6. Calculate PnL
    const solReceived = parseFloat(quoteData.outAmount) / LAMPORTS_PER_SOL;
    const pnlSol = solReceived - position.entryPriceSol;
    const pnlPct = (pnlSol / position.entryPriceSol) * 100;

    // 7. Remove position
    openPositions.delete(tokenMint);

    tradeHistory.push({
      tokenMint,
      side: "sell",
      amountSol: solReceived,
      pnlSol,
      pnlPct,
      timestamp: Date.now(),
      signature,
    });

    await notifyPositionClosed(tokenMint, pnlSol, pnlPct, reason);
    return signature;
  } catch (err: any) {
    console.error(`[trader] Sell failed: ${err.message}`);
    await notifyError("Sell swap", err.message);
    return null;
  }
}

// ── Auto-exit checker ───────────────────────────────────────

export async function checkAutoExits(): Promise<void> {
  if (openPositions.size === 0) return;

  for (const [tokenMint, position] of openPositions) {
    try {
      const currentValueSol = await estimatePositionValue(tokenMint, position);
      if (currentValueSol === null) continue;

      const pnlPct =
        ((currentValueSol - position.entryPriceSol) / position.entryPriceSol) * 100;

      // Stop loss
      if (pnlPct <= -mmConfig.STOP_LOSS_PCT) {
        console.log(
          `[trader] Stop loss triggered for ${tokenMint.slice(0, 8)}: ${pnlPct.toFixed(1)}%`
        );
        await executeSell(tokenMint, `Stop loss (${pnlPct.toFixed(1)}%)`);
        continue;
      }

      // Take profit
      if (pnlPct >= mmConfig.TAKE_PROFIT_PCT) {
        console.log(
          `[trader] Take profit triggered for ${tokenMint.slice(0, 8)}: ${pnlPct.toFixed(1)}%`
        );
        await executeSell(tokenMint, `Take profit (${pnlPct.toFixed(1)}%)`);
        continue;
      }
    } catch (err: any) {
      console.error(`[trader] Auto-exit check error for ${tokenMint.slice(0, 8)}: ${err.message}`);
    }
  }
}

async function estimatePositionValue(
  tokenMint: string,
  position: Position
): Promise<number | null> {
  try {
    // Get a quote for selling all tokens back to SOL
    const quoteParams = new URLSearchParams({
      inputMint: tokenMint,
      outputMint: SOL_MINT,
      amount: Math.floor(position.tokenAmount).toString(),
      slippageBps: "50",
    });
    const res = await fetch(`${JUPITER_QUOTE_URL}?${quoteParams}`);
    if (!res.ok) return null;
    const data = (await res.json()) as JupiterQuoteResponse;
    return parseFloat(data.outAmount) / LAMPORTS_PER_SOL;
  } catch {
    return null;
  }
}

// ── SOL balance ─────────────────────────────────────────────

export async function getSolBalance(): Promise<number> {
  try {
    const balance = await connection.getBalance(WALLET_PUBKEY);
    return balance / LAMPORTS_PER_SOL;
  } catch {
    return 0;
  }
}
