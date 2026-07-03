#!/usr/bin/env node
/**
 * DeadDrop MCP server (stdio). Gives any MCP-capable agent two tools:
 *   - deaddrop_create_secret: encrypt locally -> pay $0.01 in USDC via x402 ->
 *     get a self-destructing one-time link.
 *   - deaddrop_reveal_secret: consume a one-time link -> decrypt locally.
 *
 * Zero-knowledge stays intact: the AES key is generated here, travels only in
 * the link fragment, and the DeadDrop server never sees it. The payer wallet
 * key (DEADDROP_PAYER_KEY) also lives only here, client-side.
 *
 * Env:
 *   DEADDROP_BASE_URL   default https://deaddrop.jerrywrongalot.workers.dev
 *   DEADDROP_PAYER_KEY  0x-prefixed EVM private key holding USDC on Base.
 *                       Use a DEDICATED key with a small balance - it signs
 *                       real payments. Only needed for create; reveal is free.
 *   DEADDROP_NETWORK    "base" (default, mainnet) or "base-sepolia" (testnet).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createWalletClient, http } from "viem";
import { base, baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { wrapFetchWithPayment } from "x402-fetch";

const BASE = (process.env.DEADDROP_BASE_URL ?? "https://deaddrop.jerrywrongalot.workers.dev").replace(/\/$/, "");
const CHAINS = { base, "base-sepolia": baseSepolia };

// ---- client-side crypto (identical design to the DeadDrop web viewer) ----
const toB64url = (bytes) =>
  Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => new Uint8Array(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));

async function encryptSecret(plaintext) {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  const packed = new Uint8Array(12 + ct.byteLength);
  packed.set(iv, 0);
  packed.set(new Uint8Array(ct), 12);
  const rawKey = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  return { ciphertext: toB64url(packed), keyB64: toB64url(rawKey) };
}

async function decryptSecret(ciphertextB64, keyB64) {
  const key = await crypto.subtle.importKey("raw", fromB64url(keyB64), { name: "AES-GCM" }, false, ["decrypt"]);
  const packed = fromB64url(ciphertextB64);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: packed.subarray(0, 12) }, key, packed.subarray(12));
  return new TextDecoder().decode(pt);
}

function payerFetch() {
  const key = process.env.DEADDROP_PAYER_KEY;
  if (!key) {
    throw new Error(
      "DEADDROP_PAYER_KEY is not set. Creating a secret costs $0.01 in USDC via x402 - " +
        "set the env var to a dedicated wallet key holding a little USDC on Base.",
    );
  }
  const network = process.env.DEADDROP_NETWORK ?? "base";
  const chain = CHAINS[network];
  if (!chain) throw new Error(`DEADDROP_NETWORK must be one of: ${Object.keys(CHAINS).join(", ")}`);
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain, transport: http() });
  // x402-fetch refuses challenges above its max-payment cap (default 0.10
  // USDC), so a rogue/mistyped server URL cannot drain the key.
  return wrapFetchWithPayment(fetch, wallet);
}

const server = new McpServer({ name: "deaddrop", version: "0.1.0" });

server.tool(
  "deaddrop_create_secret",
  "Store a secret as a self-destructing one-time link. The secret is AES-256-GCM encrypted " +
    "locally before upload (the DeadDrop server only ever sees ciphertext; the key rides in " +
    "the link fragment). Costs $0.01 in USDC, paid automatically via x402 from " +
    "DEADDROP_PAYER_KEY. Returns the share link - it works EXACTLY ONCE.",
  { secret: z.string().min(1).describe("The secret text to protect"),
    ttlSeconds: z.number().int().positive().optional().describe("Expiry if unread (default 86400 = 1 day, max 7 days)") },
  async ({ secret, ttlSeconds }) => {
    const { ciphertext, keyB64 } = await encryptSecret(secret);
    const res = await payerFetch()(`${BASE}/secret`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ttlSeconds ? { ciphertext, ttlSeconds } : { ciphertext }),
    });
    if (res.status !== 201) {
      const body = await res.text();
      throw new Error(`create failed: HTTP ${res.status} - ${body.slice(0, 300)}`);
    }
    const { id, expiresAt } = await res.json();
    const receiptHeader = res.headers.get("x-payment-response");
    const tx = receiptHeader ? JSON.parse(Buffer.from(receiptHeader, "base64").toString("utf8")).transaction : null;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              link: `${BASE}/s/${id}#${keyB64}`,
              expiresAt: new Date(expiresAt).toISOString(),
              note: "One-time link: the first read destroys it. The part after # never reaches the server.",
              paymentTx: tx,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.tool(
  "deaddrop_reveal_secret",
  "Consume a DeadDrop one-time link and return the secret. WARNING: this DESTROYS the " +
    "secret on the server - it can only ever be done once. Free (no payment needed).",
  { link: z.string().url().describe("The full share link, including the #key fragment") },
  async ({ link }) => {
    const url = new URL(link);
    const keyB64 = url.hash.slice(1);
    const m = /^\/s\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (!m || !keyB64) throw new Error("not a DeadDrop link (expected .../s/<id>#<key>)");
    const res = await fetch(`${url.origin}/s/${m[1]}/reveal`, { method: "POST" });
    if (res.status === 404) throw new Error("gone: this secret was already read or expired");
    if (!res.ok) throw new Error(`reveal failed: HTTP ${res.status}`);
    const { ciphertext } = await res.json();
    const secret = await decryptSecret(ciphertext, keyB64);
    return { content: [{ type: "text", text: secret }] };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
