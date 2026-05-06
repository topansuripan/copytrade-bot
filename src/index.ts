import { Telegraf, Context } from "telegraf";
import {
  TELEGRAM_BOT_TOKEN,
  CHAT_ID,
  kolWallets,
  addKolWallet,
  removeKolWallet,
  mmConfig,
  updateMmConfig,
  paused,
  setPaused,
  WALLET_PUBKEY,
  LAMPORTS_PER_SOL,
} from "./config";
import { initNotify, notifyTradeDetected, notifyTradeSkipped, notifyInfo } from "./notify";
import { WalletMonitor } from "./monitor";
import { applyFilters, setOpenPositionCount, TradeSignal } from "./filters";
import {
  executeBuy,
  getOpenPositions,
  getTradeHistory,
  checkAutoExits,
  getSolBalance,
} from "./trader";

// ── Boot ────────────────────────────────────────────────────
const bot = new Telegraf(TELEGRAM_BOT_TOKEN);
initNotify(bot);

const monitor = new WalletMonitor();

// ── Trade signal handler ────────────────────────────────────
monitor.on("trade", async (signal: TradeSignal) => {
  console.log(
    `[main] Trade signal: ${signal.walletLabel} ${signal.inputMint.slice(0, 8)} -> ${signal.outputMint.slice(0, 8)}`
  );

  await notifyTradeDetected(
    signal.walletLabel,
    signal.inputMint,
    signal.outputMint,
    signal.inputAmount / LAMPORTS_PER_SOL,
    signal.signature
  );

  if (paused) {
    await notifyTradeSkipped(signal.walletLabel, signal.outputMint, "Bot is paused");
    return;
  }

  // Update open position count for filters
  setOpenPositionCount(getOpenPositions().size);

  const filterResult = applyFilters(signal);
  if (!filterResult.pass) {
    console.log(`[main] Trade filtered: ${filterResult.reason}`);
    await notifyTradeSkipped(
      signal.walletLabel,
      signal.outputMint,
      filterResult.reason!
    );
    return;
  }

  // Execute copy trade
  await executeBuy(signal.outputMint);
});

monitor.on("error", (err) => {
  console.error(`[main] Monitor error: ${err.message}`);
});

monitor.on("connected", () => {
  console.log(`[main] Monitor connected, watching ${kolWallets.length} wallets`);
});

// ── Auto-exit interval ──────────────────────────────────────
let autoExitInterval: ReturnType<typeof setInterval> | null = null;

function startAutoExitLoop(): void {
  if (autoExitInterval) return;
  autoExitInterval = setInterval(async () => {
    try {
      setOpenPositionCount(getOpenPositions().size);
      await checkAutoExits();
    } catch (err: any) {
      console.error(`[main] Auto-exit error: ${err.message}`);
    }
  }, 30_000);
  console.log(`[main] Auto-exit loop started (30s interval)`);
}

// ── Helper: restrict to CHAT_ID ─────────────────────────────
function isAuthorized(ctx: Context): boolean {
  return ctx.chat?.id.toString() === CHAT_ID;
}

// ── Telegram commands ───────────────────────────────────────

bot.command("start", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const balance = await getSolBalance();
  const positions = getOpenPositions();
  await ctx.replyWithHTML(
    `\u{1F916} <b>Copytrade Bot</b>\n\n` +
      `Status: ${paused ? "\u23F8 Paused" : "\u25B6 Running"}\n` +
      `Monitoring: <b>${kolWallets.length}</b> wallets\n` +
      `Open positions: <b>${positions.size}</b>\n` +
      `SOL balance: <b>${balance.toFixed(4)}</b> SOL\n` +
      `Wallet: <code>${WALLET_PUBKEY.toString()}</code>`
  );
});

bot.command("wallets", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  if (kolWallets.length === 0) {
    await ctx.reply("No wallets being tracked. Use /addwallet <address> <label>");
    return;
  }
  const lines = kolWallets.map(
    (w, i) => `${i + 1}. <b>${w.label}</b>\n   <code>${w.address}</code>`
  );
  await ctx.replyWithHTML(`\u{1F4CB} <b>Tracked Wallets</b>\n\n${lines.join("\n\n")}`);
});

bot.command("addwallet", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const args = ctx.message.text.split(" ").slice(1);
  if (args.length < 2) {
    await ctx.reply("Usage: /addwallet <address> <label>");
    return;
  }
  const [address, ...labelParts] = args;
  const label = labelParts.join(" ");

  addKolWallet(address, label);
  monitor.subscribeWallet(address);

  await ctx.replyWithHTML(
    `\u2705 Added wallet <b>${label}</b>\n<code>${address}</code>`
  );
});

bot.command("removewallet", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const args = ctx.message.text.split(" ").slice(1);
  if (args.length < 1) {
    await ctx.reply("Usage: /removewallet <address>");
    return;
  }
  const address = args[0];
  const removed = removeKolWallet(address);

  if (removed) {
    monitor.unsubscribeWallet(address);
    await ctx.replyWithHTML(`\u2705 Removed wallet <code>${address}</code>`);
  } else {
    await ctx.reply("Wallet not found in watchlist.");
  }
});

bot.command("positions", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const positions = getOpenPositions();
  if (positions.size === 0) {
    await ctx.reply("No open positions.");
    return;
  }

  const lines: string[] = [];
  for (const [mint, pos] of positions) {
    const ageMin = Math.floor((Date.now() - pos.timestamp) / 60_000);
    lines.push(
      `\u{1F4B1} <code>${mint.slice(0, 8)}...${mint.slice(-4)}</code>\n` +
        `   Entry: ${pos.entryPriceSol.toFixed(4)} SOL\n` +
        `   Tokens: ${pos.tokenAmount.toFixed(2)}\n` +
        `   Age: ${ageMin}m`
    );
  }
  await ctx.replyWithHTML(
    `\u{1F4CA} <b>Open Positions (${positions.size})</b>\n\n${lines.join("\n\n")}`
  );
});

bot.command("settings", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const lines = Object.entries(mmConfig).map(
    ([k, v]) => `<code>${k}</code> = <b>${v}</b>`
  );
  await ctx.replyWithHTML(
    `\u2699\uFE0F <b>Settings</b>\n\n${lines.join("\n")}\n\nUse /set <key> <value> to update`
  );
});

bot.command("set", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const args = ctx.message.text.split(" ").slice(1);
  if (args.length < 2) {
    await ctx.reply("Usage: /set <key> <value>\nExample: /set COPY_AMOUNT_SOL 0.3");
    return;
  }
  const [key, value] = args;
  const updated = updateMmConfig(key, value);
  if (updated) {
    await ctx.replyWithHTML(
      `\u2705 Updated <code>${key}</code> = <b>${value}</b>`
    );
  } else {
    await ctx.reply(`Unknown setting: ${key}\nUse /settings to see available keys.`);
  }
});

bot.command("pause", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  setPaused(true);
  await ctx.replyWithHTML(
    "\u23F8 <b>Copy trading paused.</b>\nMonitoring continues. Use /resume to restart."
  );
});

bot.command("resume", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  setPaused(false);
  await ctx.replyWithHTML("\u25B6 <b>Copy trading resumed.</b>");
});

bot.command("history", async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const history = getTradeHistory();
  if (history.length === 0) {
    await ctx.reply("No trade history yet.");
    return;
  }

  const lines = history.map((t) => {
    const date = new Date(t.timestamp).toISOString().slice(0, 16).replace("T", " ");
    const pnl =
      t.pnlSol !== undefined
        ? ` | PnL: ${t.pnlSol >= 0 ? "+" : ""}${t.pnlSol.toFixed(4)} SOL (${t.pnlPct!.toFixed(1)}%)`
        : "";
    return (
      `${t.side === "buy" ? "\u{1F7E2}" : "\u{1F534}"} <b>${t.side.toUpperCase()}</b> ` +
      `<code>${t.tokenMint.slice(0, 8)}</code> | ${t.amountSol.toFixed(4)} SOL${pnl}\n` +
      `   ${date} | <a href="https://solscan.io/tx/${t.signature}">Tx</a>`
    );
  });

  await ctx.replyWithHTML(
    `\u{1F4DC} <b>Trade History (last ${history.length})</b>\n\n${lines.join("\n\n")}`
  );
});

// ── Launch ──────────────────────────────────────────────────
async function main(): Promise<void> {
  console.log(`[main] Starting copytrade bot...`);
  console.log(`[main] Wallet: ${WALLET_PUBKEY.toString()}`);
  console.log(`[main] Watching ${kolWallets.length} KOL wallets`);
  console.log(`[main] Copy amount: ${mmConfig.COPY_AMOUNT_SOL} SOL`);
  console.log(`[main] Max slippage: ${mmConfig.MAX_SLIPPAGE_BPS} bps`);
  console.log(`[main] Stop loss: ${mmConfig.STOP_LOSS_PCT}%`);
  console.log(`[main] Take profit: ${mmConfig.TAKE_PROFIT_PCT}%`);

  // Start Telegram bot
  bot.launch();
  console.log(`[main] Telegram bot started`);

  // Start wallet monitor
  monitor.start();

  // Start auto-exit loop
  startAutoExitLoop();

  // Notify
  const balance = await getSolBalance();
  await notifyInfo(
    `\u{1F916} <b>Bot Started</b>\n` +
      `Wallet: <code>${WALLET_PUBKEY.toString()}</code>\n` +
      `Balance: ${balance.toFixed(4)} SOL\n` +
      `Watching: ${kolWallets.length} wallets`
  );

  // Graceful shutdown
  const shutdown = (signal: string) => {
    console.log(`\n[main] Received ${signal}, shutting down...`);
    monitor.stop();
    if (autoExitInterval) clearInterval(autoExitInterval);
    bot.stop(signal);
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(`[main] Fatal error: ${err}`);
  process.exit(1);
});
