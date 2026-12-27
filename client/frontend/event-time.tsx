const recentWindowSeconds = 20 * 60 * 60;

export function Time({ at, reference }: { at: number; reference: number }) {
  const date = new Date(at * 1000);
  const recent = Math.abs(reference - at) <= recentWindowSeconds;
  const text = recent
    ? [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map((value) => String(value).padStart(2, "0"))
        .join(":")
    : date.toLocaleString();
  return <time dateTime={date.toISOString()}>{text}</time>;
}

export function TimeSpan({
  start,
  end,
  reference,
}: {
  start: number;
  end?: number;
  reference: number;
}) {
  return (
    <span>
      <Time at={start} reference={reference} />-
      {end !== undefined && ` (${Math.max(0, end - start)}秒)`}
    </span>
  );
}
