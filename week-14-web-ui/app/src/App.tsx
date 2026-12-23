import { useCallback, useEffect, useRef, useState } from "react";
import { ActionForm } from "./components/ActionForm";
import { Gifts } from "./components/Gifts";
import { Governance } from "./components/Governance";
import { VaultArt } from "./components/VaultArt";
import { EXPLORER, PROGRAM_ID, TOKEN_MINT, TOKEN_SYMBOL } from "./config";
import { formatAmount } from "./lib/amount";
import { describeError } from "./lib/errors";
import { secretFromHash } from "./lib/gift";
import { loadCardHistory, type CardHistoryEntry } from "./lib/history";
import { previewDeposit, previewShares, previewWithdraw } from "./lib/math";
import {
  cardPda,
  closeCard,
  connection,
  createCard,
  deposit,
  loadUser,
  loadVault,
  setPaused,
  subscribeVaultChanges,
  syncVault,
  vaultPda,
  withdraw,
  withdrawAll,
  type UserView,
  type VaultView,
} from "./lib/vault";
import {
  connectInjected,
  devWallet,
  hasInjectedWallet,
  onInjectedEvent,
  type BrowserWallet,
} from "./lib/wallet";

const SHARE_DECIMALS = 6; // share_mint в контракте: mint::decimals = 6
const MIN_SOL = 0.005; // примерно на создание карточки и пары аккаунтов

type Status = { kind: "ok" | "error"; text: string; sig?: string } | null;

const short = (key: string) => `${key.slice(0, 4)}…${key.slice(-4)}`;

export default function App() {
  // Ключ подарка, если сайт открыт по ссылке вида #gift=…
  const [incomingGift, setIncomingGift] = useState(() => secretFromHash(window.location.hash));
  const [tab, setTab] = useState<"vault" | "vote" | "gift">(incomingGift ? "gift" : "vault");
  const [wallet, setWallet] = useState<BrowserWallet | null>(null);
  const [vault, setVault] = useState<VaultView | null | undefined>(undefined); // undefined = грузим
  const [user, setUser] = useState<UserView | null>(null);
  const [history, setHistory] = useState<CardHistoryEntry[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);

  // Текущий кошелёк для асинхронного кода: замыкание могло запомнить уже старый
  const walletRef = useRef<BrowserWallet | null>(null);
  walletRef.current = wallet;
  const requestId = useRef(0);
  // Пользователь сам нажал «Подключить» или «Отключить» — тихое автоподключение больше не вмешивается
  const userChoseWallet = useRef(false);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    const w = walletRef.current;
    // Ответ устарел, если за это время начался новый запрос или сменился кошелёк:
    // иначе медленный ответ для кошелька A перезапишет данные кошелька B
    const stale = () => id !== requestId.current || walletRef.current !== w;
    try {
      const [v, u] = await Promise.all([loadVault(), w ? loadUser(w.publicKey) : null]);
      if (stale()) return;
      setVault(v);
      setUser(u);
      setLoadError("");

      if (w) {
        try {
          const items = await loadCardHistory(connection, cardPda(w.publicKey));
          if (stale()) return;
          setHistory(items);
          setHistoryError("");
        } catch (he) {
          if (stale()) return;
          setHistoryError(describeError(he));
        }
      }
    } catch (e) {
      if (stale()) return;
      setLoadError(describeError(e));
    }
  }, []);

  // Сменился кошелёк — сразу убираем чужие балансы и подписываемся через connection.onAccountChange
  useEffect(() => {
    setUser(null);
    setHistory(null);
    setHistoryError("");
    setLoadError("");
    refresh();

    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        void refresh();
      }, 150);
    };

    const unsubscribe = subscribeVaultChanges(scheduleRefresh, wallet?.publicKey);
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
    };
  }, [wallet, refresh]);

  // Phantom: тихое подключение, если сайт уже разрешён; смена аккаунта; отключение из кошелька.
  // Тестовый кошелёк события Phantom не трогают.
  useEffect(() => {
    if (!hasInjectedWallet()) return;
    const usingPhantom = () => walletRef.current?.kind === "injected";
    connectInjected(true)
      .then((w) => {
        if (!userChoseWallet.current) setWallet(w); // пользователь мог уже выбрать кошелёк или отключиться
      })
      .catch(() => {});
    const offAccount = onInjectedEvent("accountChanged", () => {
      if (!usingPhantom()) return;
      connectInjected(true)
        .then((w) => usingPhantom() && setWallet(w))
        .catch(() => usingPhantom() && setWallet(null));
    });
    const offDisconnect = onInjectedEvent("disconnect", () => usingPhantom() && setWallet(null));
    return () => {
      offAccount();
      offDisconnect();
    };
  }, []);

  // Ссылку на подарок открыли в уже загруженной вкладке: страница при этом не перезагружается
  useEffect(() => {
    const onHash = () => {
      const secret = secretFromHash(window.location.hash);
      if (!secret) return;
      setIncomingGift(secret);
      setTab("gift");
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  function closeIncomingGift() {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setIncomingGift(null);
  }

  async function connect(kind: "injected" | "dev") {
    userChoseWallet.current = true;
    setStatus(null);
    try {
      // import.meta.env.DEV = false в `yarn build` — код тестового кошелька туда не попадёт
      setWallet(import.meta.env.DEV && kind === "dev" ? devWallet() : await connectInjected());
    } catch (e) {
      setStatus({ kind: "error", text: describeError(e) });
    }
  }

  async function disconnect() {
    userChoseWallet.current = true;
    await wallet?.disconnect().catch(() => {});
    setWallet(null);
    setStatus(null);
  }

  /** Отправить транзакцию, показать результат и обновить данные. */
  async function run(okText: string, send: () => Promise<string>): Promise<boolean> {
    setBusy(true);
    setStatus(null);
    try {
      const sig = await send();
      setStatus({ kind: "ok", text: okText, sig });
      return true;
    } catch (e) {
      console.error(e);
      setStatus({ kind: "error", text: describeError(e) });
      return false;
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  const tokenFmt = (raw: bigint) => `${formatAmount(raw, vault?.decimals ?? 6)} ${TOKEN_SYMBOL}`;
  const shareFmt = (raw: bigint) => `${formatAmount(raw, SHARE_DECIMALS)} shares`;

  const marketReason = vault?.inMarket
    ? "Деньги vault сейчас в рынке (swap или позиция Raydium). Внесение и вывод откроются после sync_vault."
    : undefined;
  const depositBlockedReason = marketReason ?? (vault?.paused ? "Депозиты временно приостановлены админом." : undefined);

  const isAdmin = !!wallet && !!vault && wallet.publicKey.equals(vault.admin);

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true">
            <rect width="32" height="32" rx="9" fill="#7a5ff0" />
            <circle cx="16" cy="16" r="8.5" fill="none" stroke="#fff" strokeWidth="2.5" />
            <path d="M16 11v10M11 16h10" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
          </svg>
          <span>Simple Vault</span>
          <span className="badge">devnet</span>
        </div>
        <nav className="tabs" aria-label="Разделы">
          <button className="tab" aria-current={tab === "vault" ? "page" : undefined} onClick={() => setTab("vault")}>
            Vault
          </button>
          <button className="tab" aria-current={tab === "vote" ? "page" : undefined} onClick={() => setTab("vote")}>
            Голосование
          </button>
          <button className="tab" aria-current={tab === "gift" ? "page" : undefined} onClick={() => setTab("gift")}>
            Подарки
          </button>
        </nav>
        <div className="wallet">
          {wallet ? (
            <>
              <button
                className="ghost"
                title="Скопировать адрес"
                onClick={() => navigator.clipboard?.writeText(wallet.publicKey.toBase58())}
              >
                {wallet.name}: {short(wallet.publicKey.toBase58())}
              </button>
              <button className="ghost" onClick={disconnect}>
                Отключить
              </button>
            </>
          ) : (
            <>
              <button onClick={() => connect("injected")}>Подключить Phantom</button>
              {import.meta.env.DEV && (
                <button className="ghost" onClick={() => connect("dev")}>
                  Тестовый кошелёк
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {tab === "vault" && (
        <section className="hero">
          <div className="hero-in">
            <div>
              <h1>Общий сейф, где у каждого своя доля</h1>
              <p className="lead">
                Внесите токены, получите shares и заберите деньги обратно, когда захотите. Правила выполняет программа в
                сети Solana.
              </p>
              {!wallet && (
                <button className="light" onClick={() => connect("injected")}>
                  Подключить Phantom
                </button>
              )}
              {vault && (
                <dl className="hero-stats">
                  <div>
                    <dt>Всего в vault</dt>
                    <dd>{tokenFmt(vault.totalTokens)}</dd>
                  </div>
                  <div>
                    <dt>{vault.inMarket ? "Цена 1 share до выхода в рынок" : "Цена 1 share"}</dt>
                    <dd>
                      {vault.totalShares === 0n
                        ? `1 ${TOKEN_SYMBOL}`
                        : tokenFmt(previewWithdraw(10n ** BigInt(SHARE_DECIMALS), vault.totalTokens, vault.totalShares))}
                    </dd>
                  </div>
                </dl>
              )}
            </div>
            <VaultArt />
          </div>
        </section>
      )}

      <main className="page">
      {status && (
        <div className={`status ${status.kind}`} role="status">
          {status.text}{" "}
          {status.sig && (
            <a href={EXPLORER("tx", status.sig)} target="_blank" rel="noreferrer">
              Транзакция в Explorer
            </a>
          )}
        </div>
      )}
      {loadError && <div className="status error">Не удалось загрузить данные: {loadError}</div>}

      {tab === "vote" && vault && (
        <Governance
          wallet={wallet}
          vault={vault}
          shares={user?.shares ?? 0n}
          busy={busy}
          run={run}
          shareFmt={shareFmt}
        />
      )}
      {tab === "gift" && vault && (
        <Gifts
          wallet={wallet}
          vault={vault}
          user={user}
          busy={busy}
          run={run}
          shareFmt={shareFmt}
          tokenFmt={tokenFmt}
          incoming={incomingGift}
          onIncomingDone={closeIncomingGift}
        />
      )}
      {tab !== "vault" && vault === undefined && !loadError && <p className="muted">Загружаем…</p>}
      {tab !== "vault" && vault === null && <p className="muted">Vault ещё не создан.</p>}

      {/* hidden, а не удаление: введённые суммы не пропадают при переключении вкладок */}
      <div hidden={tab !== "vault"}>
      {!wallet && (
        <ol className="steps">
          <li>
            <h2>Внесите токены</h2>
            <p>Комиссия 1%, минимум {vault ? tokenFmt(vault.minDeposit) : `1 ${TOKEN_SYMBOL}`}.</p>
          </li>
          <li>
            <h2>Получите shares</h2>
            <p>Это ваша доля в сейфе. Ею можно голосовать, а часть подарить по ссылке.</p>
          </li>
          <li>
            <h2>Заберите своё</h2>
            <p>Сдайте shares и получите токены по текущей цене доли.</p>
          </li>
        </ol>
      )}

      <div className={wallet ? "layout" : undefined}>
      <div>
      {vault && wallet && (
        <section className="card">
          <h2>Мой счёт</h2>
          {wallet && !user && <p className="muted">Загружаем…</p>}
          {wallet && user && (
            <>
              <dl className="stats">
                <div>
                  <dt>SOL</dt>
                  <dd>{user.sol.toFixed(4)}</dd>
                </div>
                <div>
                  <dt>{TOKEN_SYMBOL} на кошельке</dt>
                  <dd>{tokenFmt(user.tokens)}</dd>
                </div>
                <div>
                  <dt>Мои shares</dt>
                  <dd>{shareFmt(user.shares)}</dd>
                </div>
                <div>
                  {/* total_tokens обновляется только на sync_vault — пока деньги в рынке, цифра старая */}
                  <dt>{vault.inMarket ? "Стоили до выхода в рынок" : "Они стоят сейчас"}</dt>
                  <dd>{tokenFmt(previewWithdraw(user.shares, vault.totalTokens, vault.totalShares))}</dd>
                </div>
              </dl>

              {(user.sol < MIN_SOL || user.tokens === 0n) && (
                <p className="note">
                  Нужны тестовые SOL и {TOKEN_SYMBOL}. Попросите админа выполнить в корне проекта:
                  <br />
                  <code>yarn faucet {wallet.publicKey.toBase58()}</code>
                </p>
              )}

              {!user.card ? (
                <div className="action">
                  <h3>Шаг 1. Карточка</h3>
                  <p className="hint">
                    Карточка — ваш личный аккаунт в vault (PDA). Без неё контракт не примет депозит. Создаётся один
                    раз, стоит ~0.001 SOL ренты.
                  </p>
                  <button
                    disabled={busy || user.sol < MIN_SOL}
                    onClick={() => run("Карточка создана.", () => createCard(wallet))}
                  >
                    {busy ? "Ждём подтверждения…" : "Создать карточку"}
                  </button>
                </div>
              ) : (
                <>
                  <div className="card-row">
                    <p className="muted small">
                      Карточка: внесено {tokenFmt(user.card.deposited)}, shares по карточке {shareFmt(user.card.shares)}
                    </p>
                    {user.card.shares === 0n && user.shares === 0n && (
                      <button
                        className="ghost small-btn"
                        disabled={busy}
                        onClick={() => run("Карточка закрыта, рента возвращена.", () => closeCard(wallet))}
                      >
                        Закрыть карточку
                      </button>
                    )}
                  </div>
                  {/* key: при смене кошелька формы создаются заново, введённые суммы не переносятся */}
                  <div className="actions" key={wallet.publicKey.toBase58()}>
                    <ActionForm
                      title="Внести"
                      unit={TOKEN_SYMBOL}
                      decimals={vault.decimals}
                      max={user.tokens}
                      min={vault.minDeposit}
                      busy={busy}
                      blockedReason={depositBlockedReason}
                      submitLabel="Внести"
                      previewOut={(a) => previewShares(a, vault.totalTokens, vault.totalShares)}
                      formatOut={shareFmt}
                      formatPreview={(a) => {
                        const d = previewDeposit(a, vault.totalTokens, vault.totalShares);
                        return `Комиссия 1%: ${tokenFmt(d.fee)} · В vault: ${tokenFmt(d.net)} · Получите ≈ ${shareFmt(d.shares)}`;
                      }}
                      onSubmit={(a) => run(`Внесено ${tokenFmt(a)}.`, () => deposit(wallet, a, vault.feeWallet))}
                    />
                    <div className="withdraw-box">
                      <ActionForm
                        title="Вывести"
                        unit="shares"
                        decimals={SHARE_DECIMALS}
                        max={user.shares}
                        busy={busy}
                        blockedReason={marketReason}
                        submitLabel="Вывести"
                        previewOut={(s) => previewWithdraw(s, vault.totalTokens, vault.totalShares)}
                        formatOut={tokenFmt}
                        onSubmit={(s) => run(`Выведено ${shareFmt(s)}.`, () => withdraw(wallet, s))}
                      />
                      <button
                        type="button"
                        className="ghost full-btn"
                        disabled={busy || !!marketReason || user.shares === 0n}
                        onClick={() => run("Выведены все shares, карточка закрыта.", () => withdrawAll(wallet))}
                      >
                        Вывести всё ({shareFmt(user.shares)})
                      </button>
                    </div>
                  </div>
                </>
              )}
            </>
          )}
        </section>
      )}

      {vault && wallet && (
        <section className="card">
          <h2>История операций</h2>
          {historyError && <p className="bad small">Не удалось загрузить историю: {historyError}</p>}
          {history === null && !historyError && <p className="muted">Загружаем историю карточки…</p>}
          {history && history.length === 0 && (
            <p className="muted">Операций по карточке ({short(cardPda(wallet.publicKey).toBase58())}) пока нет.</p>
          )}
          {history && history.length > 0 && (
            <ul className="history-list">
              {history.map((item) => (
                <li key={item.signature} className="history-item">
                  <div>
                    <strong>{item.label}</strong>{" "}
                    <span className={item.ok ? "ok-tag" : "bad"}>{item.ok ? "OK" : "Ошибка"}</span>
                    <div className="muted small">
                      {item.blockTime ? new Date(item.blockTime * 1000).toLocaleString("ru-RU") : "Время неизвестно"}
                      {item.tokenAmount !== null && ` · ${tokenFmt(item.tokenAmount)}`}
                      {item.feeAmount !== null && ` (комиссия ${tokenFmt(item.feeAmount)})`}
                      {item.sharesAmount !== null && ` · ${shareFmt(item.sharesAmount)}`}
                    </div>
                  </div>
                  <a href={EXPLORER("tx", item.signature)} target="_blank" rel="noreferrer" className="small">
                    {short(item.signature)}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      </div>
      <div>
      <section className="card">
        <h2>О сейфе</h2>
        {vault === undefined && <p className="muted">Загружаем…</p>}
        {vault === null && (
          <p>
            Vault для токена <code>{short(TOKEN_MINT.toBase58())}</code> ещё не создан. Админ: в корне проекта
            выполните <code>yarn setup-demo</code>.
          </p>
        )}
        {vault && (
          <>
            <dl className="stats">
              <div>
                <dt>Выпущено shares</dt>
                <dd>{shareFmt(vault.totalShares)}</dd>
              </div>
              <div>
                <dt>Режим</dt>
                <dd>
                  {vault.inMarket ? (
                    <span className="warn">Деньги в рынке</span>
                  ) : vault.paused ? (
                    <span className="warn">Депозиты на паузе</span>
                  ) : (
                    "Обычный"
                  )}
                </dd>
              </div>
              <div>
                <dt>Мин. депозит (комиссия 1%)</dt>
                <dd>{tokenFmt(vault.minDeposit)}</dd>
              </div>
              <div>
                <dt>Комиссии CLMM (всего)</dt>
                <dd>
                  {tokenFmt(vault.totalFeesA)}
                  {vault.totalFeesB > 0n ? ` + ${formatAmount(vault.totalFeesB, vault.decimals)} B` : ""}
                </dd>
              </div>
            </dl>
            <dl className="facts">
              <div>
                <dt>Пара для Raydium</dt>
                <dd>{vault.pairSet ? "Задана" : "Не задана"}</dd>
              </div>
              <div>
                <dt>Позиция в пуле</dt>
                <dd>{vault.positionOpen ? "Открыта" : "Нет"}</dd>
              </div>
              {(
                [
                  ["Адрес vault", vaultPda],
                  ["Админ", vault.admin],
                  ["Кошелёк комиссий", vault.feeWallet],
                ] as const
              ).map(([name, key]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>
                    <a href={EXPLORER("address", key.toBase58())} target="_blank" rel="noreferrer">
                      {short(key.toBase58())}
                    </a>
                  </dd>
                </div>
              ))}
            </dl>
          </>
        )}
      </section>

      {isAdmin && vault && wallet && (
        <section className="card">
          <h2>Панель админа</h2>
          <p className="hint">
            Видна только кошельку админа.
          </p>
          <div className="admin-actions">
            <button
              disabled={busy}
              onClick={() =>
                run(
                  vault.paused ? "Депозиты возобновлены." : "Депозиты приостановлены.",
                  () => setPaused(wallet, !vault.paused)
                )
              }
            >
              {vault.paused ? "Возобновить депозиты" : "Приостановить депозиты"}
            </button>
            <button
              className="ghost"
              disabled={busy || !vault.pairSet || vault.positionOpen}
              onClick={() => run("Vault синхронизирован (sync_vault).", () => syncVault(wallet, vault.vaultTokenAccountB))}
            >
              {busy ? "Ждём подтверждения…" : "Синхронизировать vault (sync_vault)"}
            </button>
          </div>
          {!vault.pairSet && (
            <p className="muted small">
              Синхронизация нужна после работы с Raydium. Она включится, когда к vault подключат второй токен (
              <code>add_pair_token</code>).
            </p>
          )}
          {vault.pairSet && vault.positionOpen && (
            <p className="muted small">
              Сейчас открыта позиция в пуле — сначала закройте её (<code>close_position</code>).
            </p>
          )}
        </section>
      )}
      </div>
      </div>
      </div>
      </main>

      <footer className="site-footer">
        <div>
          <strong>Simple Vault</strong>
          <p>Учебный проект в тестовой сети devnet. Токены здесь ничего не стоят.</p>
        </div>
        <nav aria-label="Ссылки проекта">
          <a href={EXPLORER("address", PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">
            Программа в Explorer
          </a>
          <a href="https://github.com/Sabozzz/16week" target="_blank" rel="noreferrer">
            Код на GitHub
          </a>
        </nav>
      </footer>
    </>
  );
}
