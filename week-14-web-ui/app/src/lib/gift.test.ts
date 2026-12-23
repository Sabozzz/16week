import { describe, expect, it } from "vitest";
import { Keypair, SystemInstruction } from "@solana/web3.js";
import {
  GIFT_LAMPORTS,
  buildClaimTx,
  buildSendTx,
  claimLamports,
  forgetGift,
  giftFromSecret,
  giftLink,
  giftSecret,
  saveGift,
  secretFromHash,
  sentGifts,
} from "./gift";

const key = () => Keypair.generate().publicKey;
const RENT = 2_039_280;

describe("ссылка на подарок", () => {
  it("ключ из ссылки открывает тот же конверт", () => {
    const gift = Keypair.generate();
    const link = giftLink("http://localhost:5173/?a=1#old", giftSecret(gift));
    expect(link.startsWith("http://localhost:5173/?a=1#gift=")).toBe(true);
    const secret = secretFromHash(new URL(link).hash)!;
    expect(giftFromSecret(secret).publicKey.equals(gift.publicKey)).toBe(true);
  });

  it("испорченная ссылка не принимается", () => {
    for (const hash of ["", "#gift=", "#gift=abc", `#gift=${"z".repeat(64)}`, `#gift=${"a".repeat(65)}`]) {
      expect(secretFromHash(hash)).toBeNull();
    }
  });
});

describe("транзакции подарка", () => {
  it("даритель подписывает отправку, конверт — получение", () => {
    const [sender, gift, recipient, mint] = [key(), key(), key(), key()];
    const signers = (keys: { pubkey: any; isSigner: boolean }[]) => [
      ...new Set(keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())),
    ];
    const send = buildSendTx(sender, gift, mint, 5n);
    expect(signers(send.instructions.flatMap((i) => i.keys))).toEqual([sender.toBase58()]);
    expect(SystemInstruction.decodeTransfer(send.instructions[0]).lamports).toBe(BigInt(GIFT_LAMPORTS));

    const claim = buildClaimTx(gift, recipient, mint, 5n, 1);
    expect(claim.feePayer?.equals(gift)).toBe(true);
    expect(signers(claim.instructions.flatMap((i) => i.keys))).toEqual([gift.toBase58()]);
  });

  it("на конверте остаётся ровно 0 SOL", () => {
    expect(claimLamports(GIFT_LAMPORTS, RENT, false) + RENT + 5_000).toBe(GIFT_LAMPORTS);
    expect(claimLamports(GIFT_LAMPORTS, RENT, true) + 5_000).toBe(GIFT_LAMPORTS);
    expect(() => claimLamports(RENT, RENT, false)).toThrow("не хватает SOL");
  });
});

it("список отправленных: у каждого кошелька свой, запись можно убрать", () => {
  const data = new Map<string, string>();
  const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  const [a, b, mint] = [key(), key(), key()];
  const gift = { secret: "1", sender: a.toBase58(), shareMint: mint.toBase58(), amount: "5", createdAt: 1 };
  saveGift(store, gift);
  expect(sentGifts(store, a, mint)).toEqual([gift]);
  expect(sentGifts(store, b, mint)).toEqual([]);
  forgetGift(store, "1");
  expect(sentGifts(store, a, mint)).toEqual([]);
});
