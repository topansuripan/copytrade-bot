import { Telegraf } from "telegraf";
import { CHAT_ID } from "./config";

let bot: Telegraf | null = null;

export function initNotify(telegrafBot: Telegraf): void {
  bot = telegrafBot;
}

async function send(html: string): Promise<void> {
  if (!bot) return;
  try {
    await bot.telegram.sendMessage(CHAT_ID, html, { parse_mode: "HTML" });
  } catch (err) {
    console.error(`[notify] Failed to send message: ${err}`);
  }
}

export async function notifyTradeDetected(
  walletLabel: string,
  inputMint: string,
  outputMint: string,
  amountSol: number,
  signature: string
): Promise<void> {
  await send(
    `\u{1F50D} <b>Trade Detected</b>\n` +
      `Wallet: <b>${walletLabel}</b>\n` +
      `${shorten(inputMint)} \u2192 ${shorten(outputMint)}\n` +
      `Amount: ${amountSol.toFixed(4)} SOL\n` +
      `<a href="https://solscan.io/tx/${signature}">View Tx</a>`
  );
}

export async function notifyTradeExecuted(
  outputMint: string,
  amountInSol: number,
  amountOut: number,
  signature: string
): Promise<void> {
  await send(
    `\u2705 <b>Trade Executed</b>\n` +
      `Token: ${shorten(outputMint)}\n` +
      `In: ${amountInSol.toFixed(4)} SOL\n` +
      `Out: ${amountOut.toFixed(4)}\n` +
      `<a href="https://solscan.io/tx/${signature}">View Tx</a>`
  );
}

export async function notifyTradeSkipped(
  walletLabel: string,
  outputMint: string,
  reason: string
): Promise<void> {
  await send(
    `\u23ED <b>Trade Skipped</b>\n` +
      `Wallet: ${walletLabel}\n` +
      `Token: ${shorten(outputMint)}\n` +
      `Reason: ${reason}`
  );
}

export async function notifyPositionClosed(
  outputMint: string,
  pnlSol: number,
  pnlPct: number,
  reason: string
): Promise<void> {
  const emoji = pnlSol >= 0 ? "\u{1F4B0}" : "\u{1F534}";
  await send(
    `${emoji} <b>Position Closed</b>\n` +
      `Token: ${shorten(outputMint)}\n` +
      `PnL: ${pnlSol >= 0 ? "+" : ""}${pnlSol.toFixed(4)} SOL (${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%)\n` +
      `Reason: ${reason}`
  );
}

export async function notifyError(context: string, error: string): Promise<void> {
  await send(
    `\u274C <b>Error</b>\n` +
      `Context: ${context}\n` +
      `${error}`
  );
}

export async function notifyInfo(message: string): Promise<void> {
  await send(message);
}

function shorten(mint: string): string {
  if (mint.length <= 12) return mint;
  return `${mint.slice(0, 4)}...${mint.slice(-4)}`;
}
