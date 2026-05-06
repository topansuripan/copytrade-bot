# Solana KOL Copy-Trade Bot

A Telegram-controlled bot that monitors Key Opinion Leader (KOL) wallets on Solana in real-time and automatically copies their buy trades via Jupiter DEX.

## Features

- **Real-time monitoring** -- Helius WebSocket subscriptions for instant swap detection
- **Automatic trade execution** -- Jupiter v6 API for optimal swap routing
- **Multi-stage filter pipeline** -- buy-only, blacklist, min size, cooldown, max positions
- **Auto exit management** -- configurable stop-loss and take-profit
- **Full Telegram control** -- manage wallets, settings, positions, and history from your phone
- **Position tracking** -- entry price, token amount, age, and P&L calculation

## How It Works

The bot follows a detect-filter-execute pipeline:

```
┌──────────────────────────────────────────────────────┐
│  1. MONITOR                                          │
│  Helius WebSocket subscribes to KOL wallet accounts  │
│  On account change → fetch latest transaction        │
│  Parse pre/post balances to detect swap direction     │
└─────────────────────┬────────────────────────────────┘
                      │ TradeSignal event
                      v
┌──────────────────────────────────────────────────────┐
│  2. FILTER                                           │
│  Is it a buy (SOL → Token)?                          │
│  Is the token blacklisted?                           │
│  Is the KOL trade ≥ MIN_TRADE_SOL?                   │
│  Has cooldown expired for this token?                │
│  Are we under MAX_POSITIONS?                         │
└─────────────────────┬────────────────────────────────┘
                      │ All filters pass
                      v
┌──────────────────────────────────────────────────────┐
│  3. EXECUTE                                          │
│  Get Jupiter quote (SOL → Token)                     │
│  Request swap transaction                            │
│  Sign with wallet keypair                            │
│  Send to Helius RPC and confirm                      │
│  Record position (entry price, token amount)         │
└─────────────────────┬────────────────────────────────┘
                      │
                      v
┌──────────────────────────────────────────────────────┐
│  4. MANAGE (runs every 30 seconds)                   │
│  For each open position:                             │
│    Get Jupiter quote to estimate current value       │
│    If P&L ≤ -STOP_LOSS_PCT% → sell                   │
│    If P&L ≥ +TAKE_PROFIT_PCT% → sell                 │
│  Notify Telegram on every action                     │
└──────────────────────────────────────────────────────┘
```

**Key design decision:** The bot copies the *direction and token choice* of KOL trades, but always uses a fixed `COPY_AMOUNT_SOL` per trade regardless of the KOL's trade size. This decouples your position sizing from the KOL's capital.

### Supported DEX Programs

The monitor detects swaps from:

| Program | Address |
|---|---|
| Jupiter v6 | `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4` |
| Jupiter v4 | `JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB` |
| Raydium AMM | `675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8` |
| Raydium CLMM | `CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK` |

All trades are executed through Jupiter v6 for optimal routing.

## Prerequisites

- Node.js 20+
- A [Helius](https://helius.dev) API key (free tier works)
- A Telegram bot token (from [@BotFather](https://t.me/BotFather))
- A funded Solana wallet (base58-encoded private key)

## Setup

1. Clone and install:

```bash
git clone https://github.com/yofrfrfr/copytrade-bot.git
cd copytrade-bot
npm install
```

2. Create `.env` from the example:

```bash
cp .env.example .env
```

3. Fill in your `.env`:

| Variable | Description |
|---|---|
| `TELEGRAM_BOT_TOKEN` | From @BotFather |
| `HELIUS_API_KEY` | From Helius dashboard |
| `WALLET_PRIVATE_KEY` | Base58-encoded Solana private key |
| `CHAT_ID` | Your Telegram chat ID (use [@userinfobot](https://t.me/userinfobot)) |
| `KOL_WALLETS` | Comma-separated `address:label` pairs (e.g. `addr1:RC,addr2:Jijo`) |
| `BLACKLIST_TOKENS` | Comma-separated token mints to ignore |

4. Build and run:

```bash
npm run build
npm start
```

Or run directly in development mode:

```bash
npm run dev
```

## Telegram Commands

| Command | Description |
|---|---|
| `/start` | Show bot status, wallet balance, open positions |
| `/wallets` | List tracked KOL wallets |
| `/addwallet <addr> <label>` | Add a wallet to the watchlist |
| `/removewallet <addr>` | Remove a wallet |
| `/positions` | Show open positions with entry price and age |
| `/settings` | Show current money management config |
| `/set <key> <value>` | Update a config value at runtime |
| `/pause` | Pause copy trading (monitoring continues) |
| `/resume` | Resume copy trading |
| `/history` | Show last 10 trades with P&L outcomes |

All commands are restricted to the configured `CHAT_ID` for security.

## Configuration

All settings can be changed at runtime via `/set <key> <value>`:

| Key | Default | Description |
|---|---|---|
| `COPY_AMOUNT_SOL` | 0.5 | Fixed SOL amount per copy trade |
| `MAX_SLIPPAGE_BPS` | 100 | Max slippage in basis points (100 = 1%) |
| `STOP_LOSS_PCT` | 20 | Auto-sell if position drops by this % |
| `TAKE_PROFIT_PCT` | 50 | Auto-sell if position gains this % |
| `MAX_POSITIONS` | 5 | Maximum concurrent open positions |
| `COOLDOWN_MINUTES` | 5 | Minimum minutes between copies of the same token |
| `MIN_TRADE_SOL` | 1 | Ignore KOL trades smaller than this (in SOL) |

## Project Structure

```
src/
├── index.ts      Entry point, Telegram bot commands, main loop
├── config.ts     Environment variables, wallet management, runtime settings
├── monitor.ts    Helius WebSocket monitoring, swap detection
├── filters.ts    Trade signal validation pipeline
├── trader.ts     Jupiter swap execution, position tracking, auto-exit
└── notify.ts     Telegram notification formatting and delivery
```

### Module Responsibilities

**`monitor.ts`** -- Connects to Helius via WebSocket and subscribes to KOL wallet account changes. When a notification arrives, fetches the latest transaction and parses pre/post balances to detect Jupiter or Raydium swaps. Emits a `trade` event with the signal details. Includes auto-reconnect with 5-second retry and exponential backoff on RPC calls.

**`filters.ts`** -- Sequential filter pipeline that validates each trade signal before execution. Filters run in order: buy-only check, blacklist check, minimum trade size, holding time tracking, cooldown enforcement, and max positions limit. Each filter returns pass/fail with a reason.

**`trader.ts`** -- Handles all swap execution through Jupiter v6 (quote + swap + sign + send + confirm). Maintains an in-memory map of open positions with entry price and token amount. Runs an auto-exit loop every 30 seconds that estimates position values via Jupiter quotes and triggers stop-loss or take-profit sells.

**`notify.ts`** -- Formats and sends HTML Telegram messages for all bot events: trade detected, trade executed, trade skipped, position closed, errors, and info messages.

**`config.ts`** -- Loads environment variables, parses KOL wallet list, manages the blacklist set, and exposes mutable money management config that can be updated via Telegram `/set` commands.

## Tech Stack

| Component | Technology |
|---|---|
| Language | TypeScript |
| Runtime | Node.js 20+ |
| Blockchain | Solana (mainnet) |
| RPC Provider | Helius (WebSocket + RPC) |
| DEX | Jupiter v6 API |
| Bot Framework | Telegraf |
| WebSocket | ws |
| Key Encoding | bs58 |

## Disclaimer

This bot trades real funds on Solana mainnet. Use at your own risk. Always start with small amounts to verify behavior. The authors are not responsible for any financial losses.
