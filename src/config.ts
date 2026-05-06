import dotenv from "dotenv";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

dotenv.config();

function required(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
}

// ── Telegram ────────────────────────────────────────────────
export const TELEGRAM_BOT_TOKEN = required("TELEGRAM_BOT_TOKEN");
export const CHAT_ID = required("CHAT_ID");

// ── Helius ──────────────────────────────────────────────────
export const HELIUS_API_KEY = required("HELIUS_API_KEY");
export const HELIUS_RPC_URL = `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`;
export const HELIUS_WS_URL = `wss://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`;

// ── Wallet ──────────────────────────────────────────────────
const privKeyBytes = bs58.decode(required("WALLET_PRIVATE_KEY"));
export const WALLET_KEYPAIR = Keypair.fromSecretKey(privKeyBytes);
export const WALLET_PUBKEY = WALLET_KEYPAIR.publicKey;

// ── KOL wallets ─────────────────────────────────────────────
export interface KolWallet {
  address: string;
  label: string;
}

function parseKolWallets(raw: string): KolWallet[] {
  if (!raw.trim()) return [];
  return raw.split(",").map((entry) => {
    const [address, label] = entry.trim().split(":");
    return { address, label: label ?? address.slice(0, 6) };
  });
}

export let kolWallets: KolWallet[] = parseKolWallets(
  process.env.KOL_WALLETS ?? ""
);

export function addKolWallet(address: string, label: string): void {
  if (!kolWallets.find((w) => w.address === address)) {
    kolWallets.push({ address, label });
  }
}

export function removeKolWallet(address: string): boolean {
  const before = kolWallets.length;
  kolWallets = kolWallets.filter((w) => w.address !== address);
  return kolWallets.length < before;
}

// ── Blacklist ───────────────────────────────────────────────
export const BLACKLIST_TOKENS: Set<string> = new Set(
  (process.env.BLACKLIST_TOKENS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
);

// ── Money management (mutable via /set) ─────────────────────
export const mmConfig = {
  COPY_AMOUNT_SOL: parseFloat(process.env.COPY_AMOUNT_SOL ?? "0.5"),
  MAX_SLIPPAGE_BPS: parseInt(process.env.MAX_SLIPPAGE_BPS ?? "100", 10),
  STOP_LOSS_PCT: parseFloat(process.env.STOP_LOSS_PCT ?? "20"),
  TAKE_PROFIT_PCT: parseFloat(process.env.TAKE_PROFIT_PCT ?? "50"),
  MAX_POSITIONS: parseInt(process.env.MAX_POSITIONS ?? "5", 10),
  COOLDOWN_MINUTES: parseInt(process.env.COOLDOWN_MINUTES ?? "5", 10),
  MIN_TRADE_SOL: parseFloat(process.env.MIN_TRADE_SOL ?? "1"),
};

export type MmConfigKey = keyof typeof mmConfig;

export function updateMmConfig(key: string, value: string): boolean {
  if (!(key in mmConfig)) return false;
  const k = key as MmConfigKey;
  (mmConfig as Record<string, number>)[k] = parseFloat(value);
  return true;
}

// ── Runtime state ───────────────────────────────────────────
export let paused = false;
export function setPaused(v: boolean): void {
  paused = v;
}

// ── SOL constants ───────────────────────────────────────────
export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const LAMPORTS_PER_SOL = 1_000_000_000;
