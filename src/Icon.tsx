const paths = {
  settings:
    "M4 6h7m4 0h5M4 12h2m4 0h10M4 18h10m4 0h2M15 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M10 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  people:
    "M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20a7 6 0 0 1 14 0M16 5a3.5 3.5 0 0 1 0 7m1 3q5 1 5 5",
  video: "M8 5v14l11-7z",
  photo:
    "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2M3 17l6-6 5 5 3-3 4 4M16 8h.1",
  folder: "M2 6q0-2 2-2h6l3 3h7q2 0 2 2v9q0 2-2 2H4q-2 0-2-2zM2 10h20",
  save: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 14q0 1 1 1h10q1 0 1-1l1-14M10 10v7m4-7v7",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5M12 7h.01",
  close: "M6 6l12 12M6 18 18 6",
  plus: "M5 12h14M12 5v14",
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      fill={name === "video" ? "currentColor" : "none"}
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

// 見出し用は小さな SVG にして、起動時にホーム画面用の PNG を追加取得しない。
export function Portrait() {
  return (
    <svg
      width="30"
      height="30"
      viewBox="0 0 512 512"
      fill="#491d32"
      aria-hidden="true"
    >
      <rect width="512" height="512" rx="115" fill="#fedde7" />
      <rect
        x="55"
        y="72"
        width="401"
        height="363"
        rx="29"
        transform="rotate(-6.5 256 254)"
        stroke="#491d32"
        strokeWidth="16"
        fill="#fff4e1"
      />
      <clipPath id="portrait-frame">
        <rect
          x="82"
          y="101"
          width="342"
          height="235"
          rx="12"
          transform="rotate(-6.5 253 218)"
        />
      </clipPath>
      <g clipPath="url(#portrait-frame)">
        <path fill="#f36d8b" d="M60 70h390v300H60z" />
        <g
          stroke="#491d32"
          strokeWidth="17"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path
            fill="#ffbd5a"
            d="M83 368Q89 303 112 262L82 156L141 188L191 182L240 144L239 222Q239 245 221 267Q249 301 266 354"
          />
          <path d="M147 190l2 14m19-15l2 14m-10 41l10-1" />
          <path fill="#ef873a" d="M280 350L299 271L391 257L452 333" />
          <path
            fill="#ffe1ac"
            stroke="none"
            d="M292 344L306 280L340 282L366 334Z"
          />
          <path
            fill="#ef873a"
            d="M266 218L273 131L317 169Q336 164 358 170L406 121L416 220C425 315 256 303 249 244Q247 229 266 218Z"
          />
          <path
            fill="#ffe8bd"
            stroke="none"
            d="M257 240Q265 216 303 229Q337 241 395 216C382 304 263 290 257 240"
          />
          <path
            d="M131 226v4m63-12v5m95-17v6m69-8v5M281 240h23l-13 11zM291 251q15 20 30 1"
            strokeWidth="19"
          />
        </g>
      </g>
      <path
        fill="#d73b62"
        d="M270 368C251 345 218 380 274 405C323 365 284 344 270 368"
      />
    </svg>
  );
}
