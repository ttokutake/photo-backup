export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// Reject the whole configuration on malformed entries. Do not trim or
// expand aliases.
export function address(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 254 ||
    !/^[!-~]+$/.test(value)
  )
    return;
  const [local, domain, ...extra] = value.split("@");
  if (
    !local ||
    local.length > 64 ||
    !domain ||
    extra.length ||
    !domain.includes(".")
  )
    return;
  if (!local.split(".").every((part) => /^[A-Za-z0-9_+%-]+$/.test(part)))
    return;
  if (
    !domain
      .split(".")
      .every((label) =>
        /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label),
      )
  )
    return;
  return value.toLowerCase();
}

export function allowedEmails(raw: unknown): [string, string] | undefined {
  if (typeof raw !== "string" || raw.length > 2048) return;
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || entries.length !== 2) return;
    const a = address(entries[0]),
      b = address(entries[1]);
    if (!a || !b || a === b) return;
    return a < b ? [a, b] : [b, a];
  } catch {
    return;
  }
}
export function storage(bucket: string, region: string) {
  return (
    typeof bucket === "string" &&
    typeof region === "string" &&
    /^us-west-\d{3}$/.test(region) &&
    /^[a-z0-9][a-z0-9-]{4,48}[a-z0-9]$/.test(bucket)
  );
}
