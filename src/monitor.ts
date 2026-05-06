import WebSocket from "ws";
import { Connection, PublicKey } from "@solana/web3.js";
import EventEmitter from "eventemitter3";
import { HELIUS_WS_URL, HELIUS_RPC_URL, kolWallets, SOL_MINT, LAMPORTS_PER_SOL } from "./config";
import { TradeSignal } from "./filters";

// ── Events ──────────────────────────────────────────────────
export interface MonitorEvents {
  trade: (signal: TradeSignal) => void;
  error: (err: Error) => void;
  connected: () => void;
  disconnected: () => void;
}

export class WalletMonitor extends EventEmitter<MonitorEvents> {
  private ws: WebSocket | null = null;
  private connection: Connection;
  private subscriptionIds: Map<string, number> = new Map();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private shouldRun = false;
  private rpcId = 1;
  private pendingRequests: Map<number, { method: string; wallet: string }> = new Map();

  constructor() {
    super();
    this.connection = new Connection(HELIUS_RPC_URL, "confirmed");
  }

  start(): void {
    this.shouldRun = true;
    this.connect();
  }

  stop(): void {
    this.shouldRun = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.subscriptionIds.clear();
    this.pendingRequests.clear();
  }

  private connect(): void {
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
    }

    console.log(`[monitor] Connecting to Helius WebSocket...`);
    this.ws = new WebSocket(HELIUS_WS_URL);

    this.ws.on("open", () => {
      console.log(`[monitor] WebSocket connected`);
      this.emit("connected");
      this.subscribeAll();
    });

    this.ws.on("message", (data: WebSocket.Data) => {
      this.handleMessage(data.toString());
    });

    this.ws.on("close", () => {
      console.log(`[monitor] WebSocket disconnected`);
      this.emit("disconnected");
      this.subscriptionIds.clear();
      this.pendingRequests.clear();
      this.scheduleReconnect();
    });

    this.ws.on("error", (err: Error) => {
      console.error(`[monitor] WebSocket error: ${err.message}`);
      this.emit("error", err);
    });
  }

  private scheduleReconnect(): void {
    if (!this.shouldRun) return;
    if (this.reconnectTimer) return;
    console.log(`[monitor] Reconnecting in 5s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  private subscribeAll(): void {
    for (const kol of kolWallets) {
      this.subscribeWallet(kol.address);
    }
  }

  subscribeWallet(address: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.subscriptionIds.has(address)) return;

    const id = this.rpcId++;
    this.pendingRequests.set(id, { method: "accountSubscribe", wallet: address });

    const request = {
      jsonrpc: "2.0",
      id,
      method: "accountSubscribe",
      params: [
        address,
        { encoding: "jsonParsed", commitment: "confirmed" },
      ],
    };

    this.ws.send(JSON.stringify(request));
    console.log(`[monitor] Subscribing to wallet: ${address}`);
  }

  unsubscribeWallet(address: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const subId = this.subscriptionIds.get(address);
    if (subId === undefined) return;

    const id = this.rpcId++;
    const request = {
      jsonrpc: "2.0",
      id,
      method: "accountUnsubscribe",
      params: [subId],
    };

    this.ws.send(JSON.stringify(request));
    this.subscriptionIds.delete(address);
    console.log(`[monitor] Unsubscribed from wallet: ${address}`);
  }

  private handleMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Handle subscription confirmation
    if (msg.id && this.pendingRequests.has(msg.id)) {
      const req = this.pendingRequests.get(msg.id)!;
      this.pendingRequests.delete(msg.id);
      if (msg.result !== undefined && req.method === "accountSubscribe") {
        this.subscriptionIds.set(req.wallet, msg.result);
        console.log(`[monitor] Subscribed to ${req.wallet} (sub=${msg.result})`);
      }
      return;
    }

    // Handle notification
    if (msg.method === "accountNotification" && msg.params) {
      this.handleAccountNotification(msg.params);
    }
  }

  private async handleAccountNotification(params: any): Promise<void> {
    const subId = params.subscription as number;

    // Find wallet by subscription id
    let walletAddress: string | null = null;
    for (const [addr, sid] of this.subscriptionIds) {
      if (sid === subId) {
        walletAddress = addr;
        break;
      }
    }
    if (!walletAddress) return;

    // Fetch recent transactions for this wallet to find swaps
    try {
      const signatures = await this.fetchRecentSignatures(walletAddress);
      if (signatures.length === 0) return;

      // Process the most recent signature
      const sig = signatures[0];
      await this.processTransaction(sig, walletAddress);
    } catch (err: any) {
      console.error(`[monitor] Error processing notification for ${walletAddress}: ${err.message}`);
      this.emit("error", err);
    }
  }

  private async fetchRecentSignatures(wallet: string): Promise<string[]> {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const sigs = await this.connection.getSignaturesForAddress(
          new PublicKey(wallet),
          { limit: 1 },
          "confirmed"
        );
        return sigs.map((s) => s.signature);
      } catch (err: any) {
        lastErr = err;
        const delay = Math.pow(2, attempt) * 1000;
        console.warn(`[monitor] Retry ${attempt + 1}/3 fetching signatures: ${err.message}`);
        await sleep(delay);
      }
    }
    throw lastErr!;
  }

  private async processTransaction(signature: string, walletAddress: string): Promise<void> {
    let tx: any = null;
    let lastErr: Error | null = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        tx = await this.connection.getParsedTransaction(signature, {
          maxSupportedTransactionVersion: 0,
          commitment: "confirmed",
        });
        break;
      } catch (err: any) {
        lastErr = err;
        const delay = Math.pow(2, attempt) * 1000;
        console.warn(`[monitor] Retry ${attempt + 1}/3 fetching tx: ${err.message}`);
        await sleep(delay);
      }
    }

    if (!tx) {
      if (lastErr) console.error(`[monitor] Failed to fetch tx ${signature}: ${lastErr.message}`);
      return;
    }

    const signal = this.parseSwapFromTransaction(tx, walletAddress, signature);
    if (signal) {
      console.log(
        `[monitor] Swap detected from ${signal.walletLabel}: ` +
          `${signal.inputMint.slice(0, 8)} -> ${signal.outputMint.slice(0, 8)}, ` +
          `amount=${signal.inputAmount / LAMPORTS_PER_SOL} SOL`
      );
      this.emit("trade", signal);
    }
  }

  private parseSwapFromTransaction(
    tx: any,
    walletAddress: string,
    signature: string
  ): TradeSignal | null {
    if (!tx.meta || tx.meta.err) return null;

    const preBalances = tx.meta.preTokenBalances ?? [];
    const postBalances = tx.meta.postTokenBalances ?? [];

    // Also check native SOL balance changes
    const accountKeys = tx.transaction.message.accountKeys.map((k: any) =>
      typeof k === "string" ? k : k.pubkey?.toString() ?? k.toString()
    );
    const walletIndex = accountKeys.indexOf(walletAddress);
    if (walletIndex === -1) return null;

    // Check if this involves known DEX programs (Jupiter, Raydium)
    const programIds = accountKeys.map((k: string) => k);
    const jupiterPrograms = [
      "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",  // Jupiter v6
      "JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB",  // Jupiter v4
    ];
    const raydiumPrograms = [
      "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM
      "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", // Raydium CLMM
    ];
    const isDexTx = [...jupiterPrograms, ...raydiumPrograms].some((p) =>
      programIds.includes(p)
    );
    if (!isDexTx) return null;

    // Compute native SOL change for the wallet
    const preSol = tx.meta.preBalances[walletIndex] ?? 0;
    const postSol = tx.meta.postBalances[walletIndex] ?? 0;
    const solChange = postSol - preSol;

    // Compute token balance changes for the wallet
    interface TokenChange {
      mint: string;
      change: number;
    }
    const tokenChanges: TokenChange[] = [];

    const preMap = new Map<string, number>();
    for (const b of preBalances) {
      if (b.owner === walletAddress) {
        preMap.set(b.mint, parseFloat(b.uiTokenAmount?.amount ?? "0"));
      }
    }
    const postMap = new Map<string, number>();
    for (const b of postBalances) {
      if (b.owner === walletAddress) {
        postMap.set(b.mint, parseFloat(b.uiTokenAmount?.amount ?? "0"));
      }
    }

    const allMints = new Set([...preMap.keys(), ...postMap.keys()]);
    for (const mint of allMints) {
      const pre = preMap.get(mint) ?? 0;
      const post = postMap.get(mint) ?? 0;
      const change = post - pre;
      if (change !== 0) {
        tokenChanges.push({ mint, change });
      }
    }

    // Determine input and output
    let inputMint: string | null = null;
    let outputMint: string | null = null;
    let inputAmount = 0;
    let outputAmount = 0;

    if (solChange < 0) {
      // SOL decreased => SOL is input (buy trade)
      inputMint = SOL_MINT;
      inputAmount = Math.abs(solChange);
      // Find the token that increased
      const gained = tokenChanges.find((t) => t.change > 0);
      if (gained) {
        outputMint = gained.mint;
        outputAmount = gained.change;
      }
    } else if (solChange > 0) {
      // SOL increased => SOL is output (sell trade)
      outputMint = SOL_MINT;
      outputAmount = Math.abs(solChange);
      // Find the token that decreased
      const lost = tokenChanges.find((t) => t.change < 0);
      if (lost) {
        inputMint = lost.mint;
        inputAmount = Math.abs(lost.change);
      }
    } else {
      // Token-to-token swap
      const decreased = tokenChanges.find((t) => t.change < 0);
      const increased = tokenChanges.find((t) => t.change > 0);
      if (decreased && increased) {
        inputMint = decreased.mint;
        inputAmount = Math.abs(decreased.change);
        outputMint = increased.mint;
        outputAmount = increased.change;
      }
    }

    if (!inputMint || !outputMint) return null;

    const kol = kolWallets.find((w) => w.address === walletAddress);
    return {
      wallet: walletAddress,
      walletLabel: kol?.label ?? walletAddress.slice(0, 6),
      inputMint,
      outputMint,
      inputAmount,
      outputAmount,
      signature,
      timestamp: tx.blockTime ? tx.blockTime * 1000 : Date.now(),
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
