// タイムゾーンが不明でも、撮影地の暦日をそのまま扱う。
export function validCapture(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?)?$/.test(
      value,
    )
  )
    return false;
  const day = value.slice(0, 10);
  const date = new Date(day);
  return (
    day >= "0001-01-01" &&
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === day
  );
}
