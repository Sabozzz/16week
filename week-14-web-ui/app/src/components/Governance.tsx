import { useCallback, useEffect, useRef, useState } from "react";
import { Keypair, PublicKey } from "@solana/web3.js";
import { EXPLORER } from "../config";
import { describeError } from "../lib/errors";
import {
  MAX_HOURS,
  MAX_QUESTION,
  boardFor,
  buildMemoTx,
  loadProposals,
  percent,
  type Choice,
  type ProposalView,
} from "../lib/governance";
import { connection, getProgram, shareMintPda, vaultPda, type VaultView } from "../lib/vault";
import type { BrowserWallet } from "../lib/wallet";

interface Props {
  wallet: BrowserWallet | null;
  vault: VaultView;
  shares: bigint; // shares подключённого кошелька
  busy: boolean;
  run: (okText: string, send: () => Promise<string>) => Promise<boolean>;
  shareFmt: (raw: bigint) => string;
}

const REFRESH_MS = 30_000;
const CHOICE_TEXT: Record<Choice, string> = { yes: "За", no: "Против" };

export function Governance({ wallet, vault, shares, busy, run, shareFmt }: Props) {
  const [items, setItems] = useState<ProposalView[] | null>(null);
  const [error, setError] = useState("");
  const [question, setQuestion] = useState("");
  const [hours, setHours] = useState("24");
  const requestId = useRef(0);

  const admin = vault.admin.toBase58();
  const me = wallet?.publicKey.toBase58();
  const hoursNumber = Number(hours);
  const hoursOk = Number.isInteger(hoursNumber) && hoursNumber >= 1 && hoursNumber <= MAX_HOURS;

  const reload = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const next = await loadProposals(connection, vaultPda, shareMintPda, new PublicKey(admin));
      if (id !== requestId.current) return;
      setItems(next);
      setError("");
    } catch (e) {
      if (id === requestId.current) setError(describeError(e));
    }
  }, [admin]);

  useEffect(() => {
    void reload();
    const timer = setInterval(() => void reload(), REFRESH_MS);
    return () => {
      clearInterval(timer);
      requestId.current++; // ответ, пришедший после закрытия вкладки, не нужен
    };
  }, [reload]);

  async function send(okText: string, reference: PublicKey, memo: Parameters<typeof buildMemoTx>[2]) {
    if (!wallet) return false;
    const ok = await run(okText, () =>
      getProgram(wallet).provider.sendAndConfirm!(buildMemoTx(wallet.publicKey, reference, memo))
    );
    await reload();
    return ok;
  }

  const now = Date.now() / 1000;

  return (
    <>
      <section className="card">
        <h2>Голосование участников</h2>
        <p className="muted">
          Админ задаёт вопрос, держатели shares отвечают. Чем больше ваша доля в vault, тем весомее голос. Токены при
          этом остаются у вас, вы платите только комиссию сети.
        </p>
        {me && (
          <p className="note">
            Ваш вес: {shareFmt(shares)} — {percent(shares, vault.totalShares)}% всех shares.
            {shares === 0n && " Чтобы голос учитывался, сначала внесите токены на вкладке Vault."}
          </p>
        )}
      </section>

      {me === admin && (
        <section className="card">
          <h2>Новый вопрос</h2>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const id = Keypair.generate().publicKey.toBase58(); // случайный адрес, ключ от него не нужен
              const memo = { type: "proposal", id, question: question.trim(), hours: hoursNumber } as const;
              if (await send("Вопрос опубликован.", boardFor(vaultPda), memo)) setQuestion("");
            }}
          >
            <label className="field">
              Вопрос, на который можно ответить «за» или «против»
              <input
                value={question}
                maxLength={MAX_QUESTION}
                placeholder="Вывести деньги из рынка сегодня?"
                disabled={busy}
                onChange={(e) => setQuestion(e.target.value)}
              />
            </label>
            <label className="field">
              Срок в часах (от 1 до {MAX_HOURS})
              <input value={hours} inputMode="numeric" disabled={busy} onChange={(e) => setHours(e.target.value)} />
            </label>
            <button type="submit" disabled={busy || !question.trim() || !hoursOk}>
              {busy ? "Ждём подтверждения…" : "Опубликовать"}
            </button>
          </form>
        </section>
      )}

      <section className="card">
        <div className="card-row">
          <h2>Вопросы</h2>
          <button className="ghost small-btn" onClick={() => void reload()}>
            Обновить
          </button>
        </div>
        {error && <p className="bad small">Не удалось загрузить голосование: {error}</p>}
        {items === null && !error && <p className="muted">Загружаем…</p>}
        {items?.length === 0 && <p className="muted">Вопросов пока нет. Создать вопрос может админ vault.</p>}
        {items?.map((p) => {
          const cast = p.yes + p.no;
          const open = now < p.endsAt;
          const mine = me ? p.choices.get(me) : undefined;
          return (
            <article key={p.id} className="proposal">
              <h3>{p.question}</h3>
              <p className="muted small">
                {open ? "Идёт до" : "Завершено"} {new Date(p.endsAt * 1000).toLocaleString("ru-RU")} ·{" "}
                <a href={EXPLORER("tx", p.signature)} target="_blank" rel="noreferrer">
                  Вопрос в Explorer
                </a>{" "}
                ·{" "}
                <a href={EXPLORER("address", p.id)} target="_blank" rel="noreferrer">
                  Все голоса
                </a>
              </p>
              {(["yes", "no"] as const).map((c) => (
                <div key={c} className="vote-row">
                  <span>{CHOICE_TEXT[c]}</span>
                  <progress max={100} value={percent(p[c], cast)} aria-label={CHOICE_TEXT[c]} />
                  <span>{percent(p[c], cast)}%</span>
                </div>
              ))}
              <p className="muted small">
                Проголосовало: {p.voters}, это {percent(cast, vault.totalShares)}% всех shares.
                {mine && ` Ваш голос: ${CHOICE_TEXT[mine]}.`}
              </p>
              {open && !wallet && <p className="muted small">Подключите кошелёк, чтобы проголосовать.</p>}
              {open && wallet && (
                <div className="admin-actions">
                  {(["yes", "no"] as const).map((c) => (
                    <button
                      key={c}
                      className={c === "no" ? "ghost" : undefined}
                      disabled={busy || shares === 0n || mine === c}
                      onClick={() =>
                        send(`Голос «${CHOICE_TEXT[c]}» отправлен.`, new PublicKey(p.id), {
                          type: "vote",
                          id: p.id,
                          choice: c,
                        })
                      }
                    >
                      {CHOICE_TEXT[c]}
                    </button>
                  ))}
                </div>
              )}
            </article>
          );
        })}
        <p className="muted small">
          Итог считается по shares, которые есть у участников сейчас: если передать или вывести их, результат
          изменится, в том числе у завершённых вопросов. Голосование показывает мнение участников, но не выполняет
          решение само.
        </p>
      </section>
    </>
  );
}
