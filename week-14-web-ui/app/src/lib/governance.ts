// Голосование держателей shares. Контракт не меняется: вопросы и голоса — это обычные
// транзакции с пометкой (программа SPL Memo), которые подписал автор.
//
//   вопрос: memo от админа  + ссылка на адрес «доски» vault
//   голос:  memo от участника + ссылка на адрес вопроса
//
// Адрес-ссылка (reference, как в Solana Pay) нужен, чтобы находить транзакции через
// getSignaturesForAddress. Аккаунты по этим адресам не создаются, рента не нужна.
import { ACCOUNT_SIZE, AccountLayout, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type Connection,
  type ConfirmedSignatureInfo,
  type ParsedTransactionWithMeta,
} from "@solana/web3.js";
import { PROGRAM_ID } from "../config";

export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const MAX_QUESTION = 160;
export const MAX_HOURS = 168; // 7 дней
const PREFIX = "simple-vault-vote:1:";

export type Choice = "yes" | "no";
type GovMemo =
  | { type: "proposal"; id: string; question: string; hours: number }
  | { type: "vote"; id: string; choice: Choice };

export interface Proposal {
  id: string;
  question: string;
  signature: string;
  startsAt: number; // время блока, секунды
  endsAt: number;
}

export interface Tally {
  yes: bigint; // в минимальных единицах shares
  no: bigint;
  voters: number;
  choices: Map<string, Choice>; // адрес → последний голос
}

export type ProposalView = Proposal & Tally;

export const boardFor = (vault: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("vote_board"), vault.toBuffer()], PROGRAM_ID)[0];

// ─── Формат пометки ──────────────────────────────────────────────────────────

export const encodeMemo = (memo: GovMemo): string => PREFIX + JSON.stringify(memo);

/** null — чужая или испорченная пометка: писать на адрес доски может кто угодно. */
export function decodeMemo(text: string): GovMemo | null {
  if (!text.startsWith(PREFIX)) return null;
  try {
    const m = JSON.parse(text.slice(PREFIX.length));
    if (typeof m.id !== "string" || new PublicKey(m.id).toBase58() !== m.id) return null;
    if (m.type === "vote" && (m.choice === "yes" || m.choice === "no")) {
      return { type: "vote", id: m.id, choice: m.choice };
    }
    if (
      m.type === "proposal" &&
      typeof m.question === "string" &&
      m.question.trim() &&
      m.question.length <= MAX_QUESTION &&
      Number.isInteger(m.hours) &&
      m.hours >= 1 &&
      m.hours <= MAX_HOURS
    ) {
      return { type: "proposal", id: m.id, question: m.question, hours: m.hours };
    }
  } catch {
    // не JSON или не адрес
  }
  return null;
}

/** Перевод 0 SOL самому себе несёт адрес-ссылку: сама Memo принимает только адреса подписавших. */
export function buildMemoTx(author: PublicKey, reference: PublicKey, memo: GovMemo): Transaction {
  const link = SystemProgram.transfer({ fromPubkey: author, toPubkey: author, lamports: 0 });
  link.keys.push({ pubkey: reference, isSigner: false, isWritable: false });
  return new Transaction().add(
    link,
    new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [{ pubkey: author, isSigner: true, isWritable: false }],
      data: Buffer.from(encodeMemo(memo), "utf8"),
    })
  );
}

// ─── Разбор и подсчёт ────────────────────────────────────────────────────────

export interface GovRecord {
  signature: string;
  author: string;
  time: number;
  memo: GovMemo;
}

export function parseRecord(signature: string, tx: ParsedTransactionWithMeta): GovRecord | null {
  if (tx.meta?.err || !tx.blockTime) return null;
  const payer = tx.transaction.message.accountKeys[0]; // плательщик комиссии всегда подписывает транзакцию
  if (!payer?.signer) return null;
  for (const ix of tx.transaction.message.instructions) {
    if (!ix.programId.equals(MEMO_PROGRAM_ID) || !("parsed" in ix) || typeof ix.parsed !== "string") continue;
    const memo = decodeMemo(ix.parsed);
    if (memo) return { signature, author: payer.pubkey.toBase58(), time: tx.blockTime, memo };
  }
  return null;
}

/** Вопросы учитываются только от админа vault. Записи — от новых к старым. */
export function toProposals(records: GovRecord[], admin: string): Proposal[] {
  const byId = new Map<string, Proposal>();
  for (const { signature, author, time, memo } of records) {
    if (memo.type !== "proposal" || author !== admin) continue;
    byId.set(memo.id, {
      id: memo.id,
      question: memo.question,
      signature,
      startsAt: time,
      endsAt: time + memo.hours * 3600,
    });
  }
  return [...byId.values()];
}

/** Последний голос каждого кошелька, отданный до срока. Записи — от новых к старым. */
export function latestChoices(records: GovRecord[], proposal: Proposal): Map<string, Choice> {
  const choices = new Map<string, Choice>();
  for (const { author, time, memo } of records) {
    if (memo.type !== "vote" || memo.id !== proposal.id) continue;
    if (time < proposal.startsAt || time >= proposal.endsAt || choices.has(author)) continue;
    choices.set(author, memo.choice);
  }
  return choices;
}

export function tally(choices: Map<string, Choice>, shares: Map<string, bigint>): Tally {
  const result: Tally = { yes: 0n, no: 0n, voters: 0, choices };
  for (const [voter, choice] of choices) {
    const weight = shares.get(voter) ?? 0n;
    if (weight === 0n) continue;
    result[choice] += weight;
    result.voters++;
  }
  return result;
}

/** Доля в процентах с одним знаком после запятой. */
export const percent = (part: bigint, total: bigint): number =>
  total === 0n ? 0 : Number((part * 1000n) / total) / 10;

// ─── Чтение из сети ──────────────────────────────────────────────────────────

type Rpc = Pick<Connection, "getSignaturesForAddress" | "getParsedTransactions" | "getMultipleAccountsInfo">;

const PAGE = 1000;
const TX_BATCH = 5; // публичный devnet RPC отвечает «Too many requests» на пачку из 10
const cache = new Map<string, GovRecord | null>(); // подтверждённая транзакция уже не изменится

async function loadRecords(conn: Rpc, address: PublicKey): Promise<GovRecord[]> {
  const sigs: ConfirmedSignatureInfo[] = [];
  for (let before: string | undefined; ; ) {
    const page = await conn.getSignaturesForAddress(address, { limit: PAGE, before }, "confirmed");
    // RPC сразу отдаёт текст пометки: лишние транзакции отсеиваем, не загружая их
    sigs.push(...page.filter((s) => !s.err && s.memo?.includes(PREFIX)));
    if (page.length < PAGE) break;
    before = page[page.length - 1].signature;
  }

  const missing = sigs.map((s) => s.signature).filter((s) => !cache.has(s));
  for (let i = 0; i < missing.length; i += TX_BATCH) {
    const batch = missing.slice(i, i + TX_BATCH);
    const txs = await conn.getParsedTransactions(batch, {
      maxSupportedTransactionVersion: 0,
      commitment: "confirmed",
    });
    batch.forEach((sig, j) => {
      const tx = txs[j];
      // Не пропускаем молча: иначе сайт покажет неверный итог голосования
      if (!tx) throw new Error("RPC не вернул часть голосов. Нажмите «Обновить» чуть позже.");
      cache.set(sig, parseRecord(sig, tx));
    });
  }
  return sigs.map((s) => cache.get(s.signature)).filter((r): r is GovRecord => !!r);
}

/** Текущие shares на основном токен-аккаунте (ATA) каждого проголосовавшего. */
async function loadShares(conn: Rpc, shareMint: PublicKey, voters: string[]): Promise<Map<string, bigint>> {
  const shares = new Map<string, bigint>();
  for (let i = 0; i < voters.length; i += 100) {
    const batch = voters.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(
      batch.map((v) => getAssociatedTokenAddressSync(shareMint, new PublicKey(v), true)),
      "confirmed"
    );
    batch.forEach((voter, j) => {
      const data = infos[j]?.data;
      shares.set(voter, data && data.length >= ACCOUNT_SIZE ? AccountLayout.decode(data).amount : 0n);
    });
  }
  return shares;
}

export async function loadProposals(
  conn: Rpc,
  vault: PublicKey,
  shareMint: PublicKey,
  admin: PublicKey
): Promise<ProposalView[]> {
  const proposals = toProposals(await loadRecords(conn, boardFor(vault)), admin.toBase58());
  const all: { proposal: Proposal; choices: Map<string, Choice> }[] = [];
  for (const proposal of proposals) {
    all.push({ proposal, choices: latestChoices(await loadRecords(conn, new PublicKey(proposal.id)), proposal) });
  }
  const voters = [...new Set(all.flatMap(({ choices }) => [...choices.keys()]))];
  const shares = await loadShares(conn, shareMint, voters);
  return all.map(({ proposal, choices }) => ({ ...proposal, ...tally(choices, shares) }));
}
