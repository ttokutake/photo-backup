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
