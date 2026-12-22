// Presentation only: the validated format cannot execute code or alter state.
import type { NumberFormat } from "../definition";

export function formatNumber(
  value: number | undefined,
  format?: NumberFormat,
): string {
  if (value === undefined) return "";
  if (!format) return String(value);
  switch (format.mode) {
    case "f":
      return value.toFixed(format.digits);
    case "e":
      return value.toExponential(format.digits);
    case "g":
      return value.toPrecision(format.digits);
    case "%":
      return (value * 100).toFixed(format.digits) + "%";
    case "d":
      return String(Math.trunc(value));
    case "x":
      return Math.trunc(value).toString(16);
    case "X":
      return Math.trunc(value).toString(16).toUpperCase();
  }
}
