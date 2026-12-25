import {
  Address,
  Keypair,
  authorizeEntry,
  authorizeInvocation,
  inspectAuthEntry,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import type { SigningCallback } from "@stellar/stellar-sdk";

import { intentToScVal } from "./intent.js";
import type { StellarAddress, TraderIntent } from "./types.js";

/** Max value of a Soroban ledger sequence (`u32`). */
const MAX_LEDGER_SEQ = 0xffff_ffff;

/** A trader keypair or an arbitrary signing callback. */
export type TraderSigner = Keypair | SigningCallback;

/** Parameters for {@link buildTraderAuthEntry}. */
export interface BuildTraderAuthEntryParams {
  /** Deployed router contract id (`C...`). */
  routerContractId: StellarAddress;
  /** Solver address passed to `execute_intent`. */
  solver: StellarAddress;
  /** Intent being authorized. Must match the trader's own address. */
  intent: TraderIntent;
  /** Gross `buyToken` amount the solver will deliver. */
  actualBuyAmount: bigint;
  /** Trader keypair, or a callback that signs the Soroban preimage hash. */
  signer: TraderSigner;
  /** Exclusive ledger sequence until which the entry is valid. */
  validUntilLedgerSeq: number;
  /** Passphrase of the network the entry will be submitted to. */
  networkPassphrase: string;
  /** Required when `signer` is a callback; defaults to the keypair address. */
  traderPublicKey?: StellarAddress;
  /** Emit CAP-71 address-bound credentials. Defaults to the SDK default. */
  authV2?: boolean;
}

/** Parameters for {@link signTraderAuthEntry}. */
export interface SignTraderAuthEntryParams {
  /** Unsigned or placeholder entry produced by transaction simulation. */
  entry: xdr.SorobanAuthorizationEntry;
  /** Trader keypair, or a callback that signs the Soroban preimage hash. */
  signer: TraderSigner;
  /** Exclusive ledger sequence until which the entry is valid. */
  validUntilLedgerSeq: number;
  /** Passphrase of the network the entry will be submitted to. */
  networkPassphrase: string;
  /** Overrides the address the entry is signed for (custom accounts). */
  traderPublicKey?: StellarAddress;
}

function assertLedgerSequence(value: number): void {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_LEDGER_SEQ) {
    throw new Error("validUntilLedgerSeq must be a positive u32 ledger sequence");
  }
}

function signerPublicKey(signer: TraderSigner): string | undefined {
  if (typeof signer === "function") {
    return undefined;
  }
  return typeof signer.publicKey === "function" ? signer.publicKey() : undefined;
}

function assertAddress(value: string, field: string): Address {
  try {
    return new Address(value);
  } catch {
    throw new Error(`${field} is not a valid Stellar address: ${value}`);
  }
}

/**
 * Builds the authorized invocation tree for a fill:
 *
 * `router.execute_intent(solver, intent, actualBuyAmount)`
 *   - `sellToken.transfer(trader, solver, sellAmount)`
 *
 * The token transfer is a sub-invocation because the router calls
 * `sellToken.transfer` and the token contract calls `trader.require_auth()`.
 */
function buildExecuteIntentInvocation(
  routerContractId: StellarAddress,
  solver: StellarAddress,
  intent: TraderIntent,
  actualBuyAmount: bigint,
): xdr.SorobanAuthorizedInvocation {
  const router = assertAddress(routerContractId, "routerContractId");
  const sellToken = assertAddress(intent.sellToken, "intent.sellToken");
  const trader = assertAddress(intent.trader, "intent.trader");
  const solverAddress = assertAddress(solver, "solver");

  const transferArgs = [
    trader.toScVal(),
    solverAddress.toScVal(),
    nativeToScVal(intent.sellAmount, { type: "i128" }),
  ];

  const transferInvocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: sellToken.toScAddress(),
        functionName: "transfer",
        args: transferArgs,
      }),
    ),
    subInvocations: [],
  });

  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: router.toScAddress(),
        functionName: "execute_intent",
        args: [
          solverAddress.toScVal(),
          intentToScVal(intent),
          nativeToScVal(actualBuyAmount, { type: "i128" }),
        ],
      }),
    ),
    subInvocations: [transferInvocation],
  });
}

/**
 * Builds and signs the trader's Soroban authorization entry for
 * `execute_intent`, without a network call.
 *
 * The resulting entry can be encoded with {@link encodeAuthEntry} and handed
 * to any solver. The solver attaches it to the fill transaction, so the trader
 * does not need to be online when the fill settles.
 */
export async function buildTraderAuthEntry(
  params: BuildTraderAuthEntryParams,
): Promise<xdr.SorobanAuthorizationEntry> {
  assertLedgerSequence(params.validUntilLedgerSeq);

  if (typeof params.actualBuyAmount !== "bigint" || params.actualBuyAmount <= 0n) {
    throw new Error("actualBuyAmount must be a positive bigint");
  }

  const traderPublicKey = params.traderPublicKey ?? signerPublicKey(params.signer);
  if (traderPublicKey === undefined) {
    throw new Error("traderPublicKey is required when signer is a signing callback");
  }
  const keypairKey = signerPublicKey(params.signer);
  if (keypairKey !== undefined && keypairKey !== traderPublicKey) {
    throw new Error("signer keypair does not match traderPublicKey");
  }
  if (traderPublicKey !== params.intent.trader) {
    throw new Error("signer does not match intent.trader");
  }

  const invocation = buildExecuteIntentInvocation(
    params.routerContractId,
    params.solver,
    params.intent,
    params.actualBuyAmount,
  );

  return authorizeInvocation({
    signer: params.signer,
    validUntilLedgerSeq: params.validUntilLedgerSeq,
    invocation,
    networkPassphrase: params.networkPassphrase,
    publicKey: traderPublicKey,
    ...(params.authV2 === undefined ? {} : { authV2: params.authV2 }),
  });
}

/**
 * Signs an existing authorization entry, for example the placeholder trader
 * entry returned by `simulateTransaction` in {@link SlipGuardClient}.
 */
export async function signTraderAuthEntry(
  params: SignTraderAuthEntryParams,
): Promise<xdr.SorobanAuthorizationEntry> {
  assertLedgerSequence(params.validUntilLedgerSeq);

  const traderPublicKey = params.traderPublicKey ?? signerPublicKey(params.signer);
  if (traderPublicKey !== undefined) {
    const info = inspectAuthEntry(params.entry);
    if (info.address !== null && info.address !== traderPublicKey) {
      throw new Error("entry address does not match the trader");
    }
  }

  return authorizeEntry(
    params.entry,
    params.signer,
    params.validUntilLedgerSeq,
    params.networkPassphrase,
    traderPublicKey,
  );
}

/** Serializes an authorization entry to base64 XDR for a feed or transport. */
export function encodeAuthEntry(entry: xdr.SorobanAuthorizationEntry): string {
  return entry.toXdr("base64");
}

/** Decodes a base64 `SorobanAuthorizationEntry`, as carried by the intent feed. */
export function decodeAuthEntry(encoded: string): xdr.SorobanAuthorizationEntry {
  try {
    return xdr.SorobanAuthorizationEntry.fromXdr(encoded, "base64");
  } catch {
    throw new Error("auth entry is not valid base64 SorobanAuthorizationEntry XDR");
  }
}

/**
 * Merges caller-supplied authorization entries into the entries produced by
 * simulation.
 *
 * Source-account entries (the solver's implicit authorization) are kept, and a
 * supplied address entry replaces the simulated entry for the same address.
 */
export function mergeAuthEntries(
  supplied: xdr.SorobanAuthorizationEntry[],
  simulated: xdr.SorobanAuthorizationEntry[],
): xdr.SorobanAuthorizationEntry[] {
  const byAddress = new Map<string, xdr.SorobanAuthorizationEntry>();
  for (const entry of supplied) {
    const address = inspectAuthEntry(entry).address;
    if (address !== null) {
      byAddress.set(address, entry);
    }
  }
  if (byAddress.size === 0) {
    return simulated;
  }

  const seen = new Set<string>();
  const merged = simulated.map((entry) => {
    const address = inspectAuthEntry(entry).address;
    if (address !== null && byAddress.has(address)) {
      seen.add(address);
      return byAddress.get(address) as xdr.SorobanAuthorizationEntry;
    }
    return entry;
  });

  for (const [address, entry] of byAddress) {
    if (!seen.has(address)) {
      merged.push(entry);
    }
  }
  return merged;
}
