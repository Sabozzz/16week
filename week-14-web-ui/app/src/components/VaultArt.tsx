// Рисунок сейфа для первого экрана. Чистое украшение, поэтому скрыт от программ чтения с экрана.
export function VaultArt() {
  const bolts = [0, 45, 90, 135, 180, 225, 270, 315];
  return (
    <svg className="vault-art" viewBox="0 0 420 360" aria-hidden="true">
      <defs>
        <linearGradient id="va-body" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#8f7bf0" />
          <stop offset="1" stopColor="#4a30bd" />
        </linearGradient>
        <linearGradient id="va-door" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f3efff" />
          <stop offset="1" stopColor="#b7a8f5" />
        </linearGradient>
        <linearGradient id="va-coin" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ffe08a" />
          <stop offset="1" stopColor="#f2a93b" />
        </linearGradient>
      </defs>
      <ellipse cx="205" cy="330" rx="185" ry="16" fill="#0d0920" opacity="0.55" />
      <rect x="82" y="300" width="44" height="28" rx="6" fill="#2f1d85" />
      <rect x="270" y="300" width="44" height="28" rx="6" fill="#2f1d85" />
      <rect x="50" y="22" width="296" height="286" rx="34" fill="url(#va-body)" />
      <rect x="70" y="42" width="256" height="246" rx="22" fill="#3a2499" />
      <circle cx="198" cy="165" r="106" fill="#2a1878" />
      <circle cx="198" cy="160" r="102" fill="url(#va-door)" />
      <circle cx="198" cy="160" r="80" fill="none" stroke="#7d68e0" strokeWidth="3" />
      {bolts.map((a) => (
        <circle key={a} cx="198" cy="69" r="6" fill="#6a53d6" transform={`rotate(${a} 198 160)`} />
      ))}
      <g stroke="#4a30bd" strokeWidth="13" strokeLinecap="round">
        {[0, 60, 120].map((a) => (
          <line key={a} x1="198" y1="106" x2="198" y2="214" transform={`rotate(${a} 198 160)`} />
        ))}
      </g>
      <circle cx="198" cy="160" r="25" fill="#5b3fd6" />
      <circle cx="198" cy="160" r="10" fill="#f3efff" />
      {[318, 300, 282].map((y) => (
        <g key={y}>
          <ellipse cx="348" cy={y + 7} rx="46" ry="14" fill="#c67f1d" />
          <ellipse cx="348" cy={y} rx="46" ry="14" fill="url(#va-coin)" />
        </g>
      ))}
      <ellipse cx="348" cy="282" rx="30" ry="8" fill="none" stroke="#c67f1d" strokeWidth="2.5" />
    </svg>
  );
}
