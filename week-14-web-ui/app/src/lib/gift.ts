// Подарок по ссылке: доля vault (shares) лежит на временном кошельке-«конверте»,
// а ключ от него записан в ссылке после `#` — эту часть адреса браузер не отправляет на сервер.
// Контракт не участвует: shares — обычные SPL-токены.
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getMinimumBalanceForRentExemptAccount,
} from "@solana/spl-token";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  type Connection,
} from "@solana/web3.js";
import { tokenBalance } from "./balance";

export const SHARE_DECIMALS = 6;
/** SOL в конверте: получателю хватит на аккаунт для shares, карточку и вывод токенов. */
export const GIFT_LAMPORTS = 10_000_000;
/** Сколько SOL нужно дарителю: SOL в конверте + рента токен-аккаунта конверта + комиссия. */
export const MIN_GIFT_SOL = 0.013;
const TX_FEE = 5_000; // одна подпись, без приоритетной комиссии

// ─── Ссылка ──────────────────────────────────────────────────────────────────

export const giftSecret = (gift: Keypair): string => Buffer.from(gift.secretKey.slice(0, 32)).toString("hex");
export const giftFromSecret = (secret: string): Keypair => Keypair.fromSeed(Uint8Array.from(Buffer.from(secret, "hex")));
export const giftLink = (pageUrl: string, secret: string): string => `${pageUrl.split("#")[0]}#gift=${secret}`;

/** null — в адресе нет подарка или ссылка испорчена. */
export const secretFromHash = (hash: string): string | null => hash.match(/^#gift=([0-9a-f]{64})$/)?.[1] ?? null;

// ─── Транзакции ──────────────────────────────────────────────────────────────

/** Положить shares и немного SOL в конверт. Подписывает даритель. */
export function buildSendTx(sender: PublicKey, gift: PublicKey, shareMint: PublicKey, amount: bigint): Transaction {
  const giftAta = getAssociatedTokenAddressSync(shareMint, gift);
  return new Transaction().add(
    SystemProgram.transfer({ fromPubkey: sender, toPubkey: gift, lamports: GIFT_LAMPORTS }),
    createAssociatedTokenAccountIdempotentInstruction(sender, giftAta, gift, shareMint),
    createTransferCheckedInstruction(
      getAssociatedTokenAddressSync(shareMint, sender),
      shareMint,
      giftAta,
      sender,
      amount,
      SHARE_DECIMALS
    )
  );
}

/**
 * Забрать всё из конверта. Комиссию платит и подписывает сам конверт, поэтому SOL получателю не нужен.
 * `lamports` — весь остаток SOL конверта после комиссии и ренты: на нём должен остаться ровно 0.
 */
export function buildClaimTx(
  gift: PublicKey,
  recipient: PublicKey,
  shareMint: PublicKey,
  amount: bigint,
  lamports: number
): Transaction {
  const giftAta = getAssociatedTokenAddressSync(shareMint, gift);
  const recipientAta = getAssociatedTokenAddressSync(shareMint, recipient);
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(gift, recipientAta, recipient, shareMint),
    createTransferCheckedInstruction(giftAta, shareMint, recipientAta, gift, amount, SHARE_DECIMALS),
    createCloseAccountInstruction(giftAta, recipient, gift), // рента конверта тоже достаётся получателю
    SystemProgram.transfer({ fromPubkey: gift, toPubkey: recipient, lamports })
  );
  tx.feePayer = gift;
  return tx;
}

/** Остаток SOL конверта для получателя. */
export function claimLamports(balance: number, accountRent: number, recipientHasAccount: boolean): number {
  const rest = balance - TX_FEE - (recipientHasAccount ? 0 : accountRent);
  if (rest < 0) throw new Error("В подарке не хватает SOL на комиссию.");
  return rest;
}

export const giftShares = (conn: Connection, secret: string, shareMint: PublicKey): Promise<bigint> =>
  tokenBalance(conn, giftFromSecret(secret).publicKey, shareMint);

/** Получить подарок или вернуть его себе: это одно и то же действие, разные только адреса. */
export async function claimGift(
  conn: Connection,
  secret: string,
  recipient: PublicKey,
  shareMint: PublicKey
): Promise<string> {
  const gift = giftFromSecret(secret);
  const [amount, balance, rent, account] = await Promise.all([
    tokenBalance(conn, gift.publicKey, shareMint),
    conn.getBalance(gift.publicKey),
    getMinimumBalanceForRentExemptAccount(conn),
    conn.getAccountInfo(getAssociatedTokenAddressSync(shareMint, recipient)),
  ]);
  if (amount === 0n) throw new Error("Подарок уже получен или возвращён.");
  const tx = buildClaimTx(gift.publicKey, recipient, shareMint, amount, claimLamports(balance, rent, account !== null));
  return sendAndConfirmTransaction(conn, tx, [gift], { commitment: "confirmed" });
}

// ─── Отправленные подарки (в браузере дарителя) ──────────────────────────────

export interface SentGift {
  secret: string;
  sender: string;
  shareMint: string;
  amount: string; // bigint строкой: JSON не умеет bigint
  createdAt: number;
}

type Store = Pick<Storage, "getItem" | "setItem">;
const STORE_KEY = "simple-vault:gifts";

const readAll = (store: Store): SentGift[] => JSON.parse(store.getItem(STORE_KEY) ?? "[]");

export const sentGifts = (store: Store, sender: PublicKey, shareMint: PublicKey): SentGift[] =>
  readAll(store).filter((g) => g.sender === sender.toBase58() && g.shareMint === shareMint.toBase58());

export const saveGift = (store: Store, gift: SentGift): void =>
  store.setItem(STORE_KEY, JSON.stringify([gift, ...readAll(store)]));

export const forgetGift = (store: Store, secret: string): void =>
  store.setItem(STORE_KEY, JSON.stringify(readAll(store).filter((g) => g.secret !== secret)));
