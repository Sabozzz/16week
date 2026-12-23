import { useCallback, useEffect, useRef, useState } from "react";
import { Keypair } from "@solana/web3.js";
import { describeError } from "../lib/errors";
import {
  MIN_GIFT_SOL,
  SHARE_DECIMALS,
  buildSendTx,
  claimGift,
  forgetGift,
  giftLink,
  giftSecret,
  giftShares,
  saveGift,
  sentGifts,
  type SentGift,
} from "../lib/gift";
import { previewWithdraw } from "../lib/math";
import { connection, getProgram, shareMintPda, type UserView, type VaultView } from "../lib/vault";
import type { BrowserWallet } from "../lib/wallet";
import { ActionForm } from "./ActionForm";

interface Props {
  wallet: BrowserWallet | null;
  vault: VaultView;
  user: UserView | null;
  busy: boolean;
  run: (okText: string, send: () => Promise<string>) => Promise<boolean>;
  shareFmt: (raw: bigint) => string;
  tokenFmt: (raw: bigint) => string;
  incoming: string | null; // ключ из открытой ссылки
  onIncomingDone: () => void;
}

const isLocal = ["localhost", "127.0.0.1"].includes(window.location.hostname);

export function Gifts(p: Props) {
  const { wallet, vault, user, busy, run, shareFmt, tokenFmt, incoming } = p;
  const [incomingShares, setIncomingShares] = useState<bigint | null>(null);
  const [sent, setSent] = useState<{ gift: SentGift; shares: bigint }[] | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const requestId = useRef(0);

  const worth = (shares: bigint) => tokenFmt(previewWithdraw(shares, vault.totalTokens, vault.totalShares));

  const reload = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const gifts = wallet ? sentGifts(localStorage, wallet.publicKey, shareMintPda) : [];
      const [inc, balances] = await Promise.all([
        incoming ? giftShares(connection, incoming, shareMintPda) : null,
        Promise.all(gifts.map((g) => giftShares(connection, g.secret, shareMintPda))),
      ]);
      if (id !== requestId.current) return;
      setIncomingShares(inc);
      setSent(gifts.map((gift, i) => ({ gift, shares: balances[i] })));
      setError("");
    } catch (e) {
      if (id === requestId.current) setError(describeError(e));
    }
  }, [wallet, incoming]);

  useEffect(() => {
    setIncomingShares(null);
    setSent(null);
    void reload();
    return () => {
      requestId.current++;
    };
  }, [reload]);

  async function send(amount: bigint) {
    if (!wallet) return false;
    const gift = Keypair.generate();
    const ok = await run("Подарок готов. Скопируйте ссылку из списка ниже.", () => {
      // Ключ сохраняем ДО отправки: если вкладка закроется, shares не потеряются
      saveGift(localStorage, {
        secret: giftSecret(gift),
        sender: wallet.publicKey.toBase58(),
        shareMint: shareMintPda.toBase58(),
        amount: amount.toString(),
        createdAt: Date.now(),
      });
      return getProgram(wallet).provider.sendAndConfirm!(
        buildSendTx(wallet.publicKey, gift.publicKey, shareMintPda, amount)
      );
    });
    await reload();
    return ok;
  }

  async function claim(secret: string, okText: string) {
    if (!wallet) return false;
    const ok = await run(okText, () => claimGift(connection, secret, wallet.publicKey, shareMintPda));
    await reload();
    return ok;
  }

  async function copy(secret: string) {
    try {
      await navigator.clipboard.writeText(giftLink(window.location.href, secret));
      setCopied(secret);
    } catch {
      setError("Не удалось скопировать. Выделите ссылку и скопируйте вручную.");
    }
  }

  return (
    <>
      {error && <div className="status error">{error}</div>}

      {incoming && (
        <section className="card">
          <h2>Вам подарок</h2>
          {incomingShares === null && !error && <p className="muted">Открываем…</p>}
          {incomingShares === 0n && (
            <>
              <p>Этот подарок уже получен, возвращён или ещё не отправлен.</p>
              <button className="ghost" onClick={p.onIncomingDone}>
                Закрыть
              </button>
            </>
          )}
          {incomingShares !== null && incomingShares > 0n && (
            <>
              <p>
                <strong>{shareFmt(incomingShares)}</strong> ≈ {worth(incomingShares)}
                {vault.inMarket && " (цена до выхода в рынок)"}
              </p>
              <p className="hint">SOL для получения не нужен: комиссия уже оплачена дарителем.</p>
              <button
                disabled={busy || !wallet}
                onClick={async () => {
                  if (await claim(incoming, "Подарок получен: shares на вашем кошельке.")) p.onIncomingDone();
                }}
              >
                {busy ? "Ждём подтверждения…" : wallet ? "Забрать" : "Сначала подключите кошелёк"}
              </button>
            </>
          )}
        </section>
      )}

      <section className="card">
        <h2>Подарить долю</h2>
        <p className="muted">
          Shares уйдут в «конверт», а вы получите ссылку. Адрес получателя знать не нужно. Неполученный подарок можно
          вернуть.
        </p>
        <p className="note">
          Подарок заберёт любой, у кого есть ссылка, поэтому отправляйте её лично. Вместе с shares в конверт уйдёт 0.01
          SOL, чтобы новичку хватило на комиссии.
        </p>
        {!wallet && <p className="muted">Подключите кошелёк, чтобы сделать подарок.</p>}
        {wallet && user && (
          <ActionForm
            key={wallet.publicKey.toBase58()}
            title="Сколько подарить"
            unit="shares"
            decimals={SHARE_DECIMALS}
            max={user.shares}
            busy={busy}
            blockedReason={
              user.shares === 0n
                ? "У вас нет shares. Сначала внесите токены на вкладке Vault."
                : user.sol < MIN_GIFT_SOL
                  ? `Нужно не меньше ${MIN_GIFT_SOL} SOL.`
                  : undefined
            }
            submitLabel="Создать подарок"
            previewOut={(s) => previewWithdraw(s, vault.totalTokens, vault.totalShares)}
            formatOut={tokenFmt}
            formatPreview={(s) =>
              `Сейчас это ≈ ${worth(s)}.` +
              (s === user.shares ? " Вы дарите всё: карточку нельзя будет закрыть, пока shares не вернутся." : "")
            }
            onSubmit={send}
          />
        )}
      </section>

      {wallet && (
        <section className="card">
          <div className="card-row">
            <h2>Мои подарки</h2>
            <button className="ghost small-btn" onClick={() => void reload()}>
              Обновить
            </button>
          </div>
          <p className="muted small">
            Список хранится только в этом браузере. Если очистить его данные, вернуть подарок можно будет лишь по ссылке.
          </p>
          {isLocal && (
            <p className="muted small">Сайт запущен локально: ссылка откроется только на этом компьютере.</p>
          )}
          {sent === null && !error && <p className="muted">Загружаем…</p>}
          {sent?.length === 0 && <p className="muted">Подарков пока нет.</p>}
          {sent?.map(({ gift, shares }) => (
            <article key={gift.secret} className="proposal">
              <p>
                <strong>{shareFmt(BigInt(gift.amount))}</strong> · {new Date(gift.createdAt).toLocaleString("ru-RU")} ·{" "}
                {shares > 0n ? <span className="warn">Ждёт получателя</span> : "Конверт пуст: получен, возвращён или не отправлен"}
              </p>
              {shares > 0n ? (
                <>
                  <input
                    className="gift-link"
                    readOnly
                    aria-label="Ссылка на подарок"
                    value={giftLink(window.location.href, gift.secret)}
                    onFocus={(e) => e.target.select()}
                  />
                  <div className="admin-actions">
                    <button onClick={() => void copy(gift.secret)}>
                      {copied === gift.secret ? "Скопировано" : "Скопировать ссылку"}
                    </button>
                    <button
                      className="ghost"
                      disabled={busy}
                      onClick={() => claim(gift.secret, "Подарок вернулся на ваш кошелёк.")}
                    >
                      Вернуть себе
                    </button>
                  </div>
                </>
              ) : (
                // Сразу после сбоя сети транзакция ещё может пройти, поэтому ключ не удаляем первые 5 минут
                Date.now() - gift.createdAt > 5 * 60_000 && (
                  <button
                    className="ghost small-btn"
                    onClick={() => {
                      forgetGift(localStorage, gift.secret);
                      void reload();
                    }}
                  >
                    Убрать из списка
                  </button>
                )
              )}
            </article>
          ))}
        </section>
      )}
    </>
  );
}
