import { describe, expect, it } from "vitest";
import { ACCOUNT_SIZE, AccountLayout, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  MEMO_PROGRAM_ID,
  boardFor,
  buildMemoTx,
  decodeMemo,
  encodeMemo,
  loadProposals,
  percent,
} from "./governance";

const key = () => Keypair.generate().publicKey;
const T0 = 1_700_000_000;

/** Мини-сеть: транзакции по адресам и балансы shares. */
function network() {
  const vault = key();
  const shareMint = key();
  const admin = key();
  const id = key();
  const txs = new Map<string, any>();
  const byAddress = new Map<string, any[]>();
  const balances = new Map<string, bigint>();
  let n = 0;

  const send = (author: PublicKey, reference: PublicKey, memo: any, time: number, err: any = null) => {
    const signature = `${id.toBase58()}-${n++}`;
    const text = typeof memo === "string" ? memo : encodeMemo(memo);
    const list = byAddress.get(reference.toBase58()) ?? [];
    list.unshift({ signature, err, memo: `[${text.length}] ${text}` }); // RPC отдаёт от новых к старым
    byAddress.set(reference.toBase58(), list);
    txs.set(signature, {
      blockTime: time,
      meta: { err },
      transaction: {
        message: {
          accountKeys: [{ pubkey: author, signer: true }],
          instructions: [{ programId: MEMO_PROGRAM_ID, parsed: text }],
        },
      },
    });
    return signature;
  };
  const conn: any = {
    getSignaturesForAddress: async (a: PublicKey) => byAddress.get(a.toBase58()) ?? [],
    getParsedTransactions: async (sigs: string[]) => sigs.map((s) => txs.get(s) ?? null),
    getMultipleAccountsInfo: async (atas: PublicKey[]) =>
      atas.map((ata) => {
        const amount = balances.get(ata.toBase58());
        if (amount === undefined) return null;
        const data = Buffer.alloc(ACCOUNT_SIZE);
        AccountLayout.encode(
          {
            mint: shareMint, owner: admin, amount, delegateOption: 0, delegate: PublicKey.default, state: 1,
            isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0,
            closeAuthority: PublicKey.default,
          },
          data
        );
        return { data };
      }),
  };
  return {
    admin, id, txs, send, conn,
    hold: (owner: PublicKey, amount: bigint) =>
      balances.set(getAssociatedTokenAddressSync(shareMint, owner).toBase58(), amount),
    propose: (author = admin, time = T0) =>
      send(author, boardFor(vault), { type: "proposal", id: id.toBase58(), question: "Вывести?", hours: 24 }, time),
    vote: (author: PublicKey, choice: "yes" | "no", time = T0 + 60, err: any = null) =>
      send(author, id, { type: "vote", id: id.toBase58(), choice }, time, err),
    load: () => loadProposals(conn, vault, shareMint, admin),
  };
}

describe("пометка", () => {
  it("кодируется и читается обратно", () => {
    const memo = { type: "vote", id: key().toBase58(), choice: "yes" } as const;
    expect(decodeMemo(encodeMemo(memo))).toEqual(memo);
  });

  it("чужие и испорченные пометки отбрасываются", () => {
    const id = key().toBase58();
    const raw = (m: unknown) => "simple-vault-vote:1:" + JSON.stringify(m);
    expect(decodeMemo("привет")).toBeNull();
    expect(decodeMemo("simple-vault-vote:1:{")).toBeNull();
    expect(decodeMemo(raw(null))).toBeNull();
    expect(decodeMemo(raw({ type: "vote", id, choice: "maybe" }))).toBeNull();
    expect(decodeMemo(raw({ type: "vote", id: "не адрес", choice: "yes" }))).toBeNull();
    expect(decodeMemo(raw({ type: "proposal", id, question: "?", hours: 0 }))).toBeNull();
    expect(decodeMemo(raw({ type: "proposal", id, question: "a".repeat(161), hours: 1 }))).toBeNull();
  });

  it("самый длинный вопрос помещается в транзакцию Solana (1232 байта)", () => {
    const author = Keypair.generate();
    const tx = buildMemoTx(author.publicKey, key(), {
      type: "proposal", id: key().toBase58(), question: "Ж".repeat(160), hours: 168,
    });
    tx.feePayer = author.publicKey;
    tx.recentBlockhash = key().toBase58();
    tx.sign(author);
    expect(tx.serialize().length).toBeLessThanOrEqual(1232);
  });
});

describe("подсчёт голосов", () => {
  it("вес голоса равен числу shares", async () => {
    const net = network();
    const [a, b] = [key(), key()];
    net.hold(a, 60n);
    net.hold(b, 40n);
    net.propose();
    net.vote(a, "yes");
    net.vote(b, "no");
    expect((await net.load())[0]).toMatchObject({ question: "Вывести?", yes: 60n, no: 40n, voters: 2 });
  });

  it("повторный голос заменяет прежний, а не складывается", async () => {
    const net = network();
    const a = key();
    net.hold(a, 60n);
    net.propose();
    net.vote(a, "yes", T0 + 60);
    net.vote(a, "no", T0 + 120);
    expect((await net.load())[0]).toMatchObject({ yes: 0n, no: 60n, voters: 1 });
  });

  it("не считаются: без shares, до начала, после срока и неудачные транзакции", async () => {
    const net = network();
    const [early, late, failed] = [key(), key(), key()];
    for (const v of [early, late, failed]) net.hold(v, 10n);
    net.propose();
    net.vote(key(), "yes");
    net.vote(early, "yes", T0 - 1);
    net.vote(late, "yes", T0 + 24 * 3600);
    net.vote(failed, "yes", T0 + 60, { InstructionError: [0, "x"] });
    expect((await net.load())[0]).toMatchObject({ yes: 0n, no: 0n, voters: 0 });
  });

  it("вопрос не от админа не показывается", async () => {
    const net = network();
    net.propose(key());
    expect(await net.load()).toEqual([]);
  });

  it("если RPC не вернул голос — ошибка, а не неверный итог", async () => {
    const net = network();
    net.propose();
    net.txs.delete(net.vote(key(), "yes"));
    await expect(net.load()).rejects.toThrow("RPC не вернул");
  });

  it("проценты", () => {
    expect(percent(2n, 3n)).toBe(66.6);
    expect(percent(0n, 0n)).toBe(0);
  });
});
