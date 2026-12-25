import {
  Address,
  Keypair,
  Networks,
  checkAuthEntryReadiness,
  inspectAuthEntry,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import {
  buildTraderAuthEntry,
  decodeAuthEntry,
  encodeAuthEntry,
  mergeAuthEntries,
  signTraderAuthEntry,
} from "../auth.js";
import { intentToScVal } from "../intent.js";
import type { TraderIntent } from "../types.js";

const TRADER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const SOLVER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));

const ROUTER = "CBNWLNZKYA2FASRFVURBBX4JGHXJAZGJAKCKANB4MQGIKI7NXBFB5HON";
const SELL_TOKEN = "CBW2W4NQ4IY23DH4NCB2YZBNKLWNQPDR53HDBYHM256BLXQZ5ZLR5MFM";
const BUY_TOKEN = "CB37MCA7VBKY3WFBK2SXLJROT2HTSL4HK4HSX62PT6A5SWVDFYJ2K7PB";

const NOW = 1_800_000_000;
const VALID_UNTIL = 5_000;
const ACTUAL_BUY = 9_500_000n;

function sampleIntent(): TraderIntent {
  return {
    trader: TRADER.publicKey(),
    sellToken: SELL_TOKEN,
    buyToken: BUY_TOKEN,
    sellAmount: 10_000_000n,
    minBuyAmount: 9_500_000n,
    maxSlippageBps: 50,
    deadline: NOW + 600,
    nonce: 1n,
    solverFeeBps: 0,
  };
}

async function signedEntry() {
  return buildTraderAuthEntry({
    routerContractId: ROUTER,
    solver: SOLVER.publicKey(),
    intent: sampleIntent(),
    actualBuyAmount: ACTUAL_BUY,
    signer: TRADER,
    validUntilLedgerSeq: VALID_UNTIL,
    networkPassphrase: Networks.TESTNET,
  });
}

function unsignedTraderEntry(invocation: xdr.SorobanAuthorizedInvocation) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(TRADER.publicKey()).toScAddress(),
        nonce: 7n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });
}

describe("buildTraderAuthEntry", () => {
  it("signs an executable trader authorization entry", async () => {
    const entry = await signedEntry();
    const info = inspectAuthEntry(entry);

    expect(info.credentialType).toBe("addressV2");
    expect(info.address).toBe(TRADER.publicKey());
    expect(info.signed).toBe(true);
    expect(info.signatureExpirationLedger).toBe(VALID_UNTIL);

    const readiness = checkAuthEntryReadiness(entry, VALID_UNTIL - 1);
    expect(readiness.ready).toBe(true);
    expect(readiness.expired).toBe(false);
    expect(checkAuthEntryReadiness(entry, VALID_UNTIL).expired).toBe(true);
  });

  it("authorizes execute_intent and the sell token transfer beneath it", async () => {
    const intent = sampleIntent();
    const entry = await signedEntry();
    const info = inspectAuthEntry(entry);

    const root = info.invocation.function;
    expect(root.type).toBe("sorobanAuthorizedFunctionTypeContractFn");
    if (root.type !== "sorobanAuthorizedFunctionTypeContractFn") {
      throw new Error("expected a contract invocation");
    }
    expect(Address.fromScAddress(root.contractFn.contractAddress).toString()).toBe(ROUTER);
    expect(root.contractFn.functionName.toString()).toBe("execute_intent");
    expect(root.contractFn.args).toHaveLength(3);
    expect(root.contractFn.args[0]?.toXdr("base64")).toBe(
      new Address(SOLVER.publicKey()).toScVal().toXdr("base64"),
    );
    expect(root.contractFn.args[1]?.toXdr("base64")).toBe(intentToScVal(intent).toXdr("base64"));
    expect(root.contractFn.args[2]?.toXdr("base64")).toBe(
      nativeToScVal(ACTUAL_BUY, { type: "i128" }).toXdr("base64"),
    );

    expect(info.invocation.subInvocations).toHaveLength(1);
    const sub = info.invocation.subInvocations[0]?.function;
    expect(sub?.type).toBe("sorobanAuthorizedFunctionTypeContractFn");
    if (sub?.type !== "sorobanAuthorizedFunctionTypeContractFn") {
      throw new Error("expected a token transfer invocation");
    }
    expect(Address.fromScAddress(sub.contractFn.contractAddress).toString()).toBe(SELL_TOKEN);
    expect(sub.contractFn.functionName.toString()).toBe("transfer");
    expect(sub.contractFn.args).toHaveLength(3);
    expect(sub.contractFn.args[0]?.toXdr("base64")).toBe(
      new Address(TRADER.publicKey()).toScVal().toXdr("base64"),
    );
    expect(sub.contractFn.args[1]?.toXdr("base64")).toBe(
      new Address(SOLVER.publicKey()).toScVal().toXdr("base64"),
    );
    expect(sub.contractFn.args[2]?.toXdr("base64")).toBe(
      nativeToScVal(intent.sellAmount, { type: "i128" }).toXdr("base64"),
    );
  });

  it("rejects a signer that is not the intent trader", async () => {
    await expect(
      buildTraderAuthEntry({
        routerContractId: ROUTER,
        solver: SOLVER.publicKey(),
        intent: sampleIntent(),
        actualBuyAmount: ACTUAL_BUY,
        signer: SOLVER,
        validUntilLedgerSeq: VALID_UNTIL,
        networkPassphrase: Networks.TESTNET,
      }),
    ).rejects.toThrow(/does not match/);
  });

  it("rejects a callback signer without an explicit trader address", async () => {
    await expect(
      buildTraderAuthEntry({
        routerContractId: ROUTER,
        solver: SOLVER.publicKey(),
        intent: sampleIntent(),
        actualBuyAmount: ACTUAL_BUY,
        signer: async () => new Uint8Array(64),
        validUntilLedgerSeq: VALID_UNTIL,
        networkPassphrase: Networks.TESTNET,
      }),
    ).rejects.toThrow(/traderPublicKey is required/);
  });

  it("validates the ledger sequence and fill amount", async () => {
    const base = {
      routerContractId: ROUTER,
      solver: SOLVER.publicKey(),
      intent: sampleIntent(),
      actualBuyAmount: ACTUAL_BUY,
      signer: TRADER,
      networkPassphrase: Networks.TESTNET,
    };

    await expect(buildTraderAuthEntry({ ...base, validUntilLedgerSeq: 0 })).rejects.toThrow(
      /validUntilLedgerSeq/,
    );
    await expect(buildTraderAuthEntry({ ...base, validUntilLedgerSeq: 1.5 })).rejects.toThrow(
      /validUntilLedgerSeq/,
    );
    await expect(
      buildTraderAuthEntry({ ...base, validUntilLedgerSeq: VALID_UNTIL, actualBuyAmount: 0n }),
    ).rejects.toThrow(/actualBuyAmount/);
  });
});

describe("signTraderAuthEntry", () => {
  it("signs a placeholder entry produced by simulation", async () => {
    const signed = await signedEntry();
    const invocation = inspectAuthEntry(signed).invocation;
    const unsigned = unsignedTraderEntry(invocation);

    expect(inspectAuthEntry(unsigned).signed).toBe(false);

    const resigned = await signTraderAuthEntry({
      entry: unsigned,
      signer: TRADER,
      validUntilLedgerSeq: 6_000,
      networkPassphrase: Networks.TESTNET,
    });
    const info = inspectAuthEntry(resigned);
    expect(info.signed).toBe(true);
    expect(info.address).toBe(TRADER.publicKey());
    expect(info.signatureExpirationLedger).toBe(6_000);
    expect(checkAuthEntryReadiness(resigned, 5_999).ready).toBe(true);
  });

  it("refuses to sign an entry that belongs to another address", async () => {
    const signed = await signedEntry();
    const unsigned = unsignedTraderEntry(inspectAuthEntry(signed).invocation);

    await expect(
      signTraderAuthEntry({
        entry: unsigned,
        signer: SOLVER,
        validUntilLedgerSeq: 6_000,
        networkPassphrase: Networks.TESTNET,
      }),
    ).rejects.toThrow(/does not match the trader/);
  });
});

describe("base64 encoding", () => {
  it("round-trips an authorization entry", async () => {
    const entry = await signedEntry();
    const encoded = encodeAuthEntry(entry);
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(decodeAuthEntry(encoded).toXdr("base64")).toBe(encoded);
  });

  it("rejects malformed base64", () => {
    expect(() => decodeAuthEntry("not-valid-xdr")).toThrow(/valid base64/);
  });
});

describe("mergeAuthEntries", () => {
  it("keeps the solver source-account entry and replaces the trader entry", async () => {
    const signed = await signedEntry();
    const invocation = inspectAuthEntry(signed).invocation;
    const sourceEntry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: invocation,
    });
    const placeholder = unsignedTraderEntry(invocation);

    const merged = mergeAuthEntries([signed], [sourceEntry, placeholder]);

    expect(merged).toHaveLength(2);
    expect(inspectAuthEntry(merged[0] as xdr.SorobanAuthorizationEntry).address).toBeNull();
    expect(inspectAuthEntry(merged[1] as xdr.SorobanAuthorizationEntry).address).toBe(
      TRADER.publicKey(),
    );
    expect((merged[1] as xdr.SorobanAuthorizationEntry).toXdr("base64")).toBe(
      signed.toXdr("base64"),
    );
  });

  it("appends a supplied entry that simulation did not produce", async () => {
    const signed = await signedEntry();
    const invocation = inspectAuthEntry(signed).invocation;
    const sourceEntry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: invocation,
    });

    const merged = mergeAuthEntries([signed], [sourceEntry]);

    expect(merged).toHaveLength(2);
    expect(merged[1]?.toXdr("base64")).toBe(signed.toXdr("base64"));
  });
});
