export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function members(raw: string) {
  if (typeof raw !== "string") return;
  try {
    const ids: unknown = JSON.parse(raw);
    if (
      Array.isArray(ids) &&
      ids.length === 2 &&
      ids.every((id) => typeof id === "string" && uuid.test(id)) &&
      ids[0] !== ids[1]
    )
      return ids as string[];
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
