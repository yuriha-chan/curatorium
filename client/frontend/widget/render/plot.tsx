import { useRef } from "react";
import type { PlotNode, State, Value } from "../definition";
const defaultPlotColor = "var(--theme-primary-fg)";
const value = (v: Value, s: State) =>
  typeof v === "number" ? v : (s[v.ref] ?? 0);
export function Plot({
  node: n,
  state,
  change,
}: {
  node: PlotNode;
  state: State;
  change: (s: State) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const dragging = useRef<{
    point: { x: Value; y: Value };
    pointerId: number;
  } | null>(null);
  const { xMin: xmin, xMax: xmax, yMin: ymin, yMax: ymax } = n;
  const X = (x: Value) => 24 + ((value(x, state) - xmin) / (xmax - xmin)) * 352,
    Y = (y: Value) => 220 - ((value(y, state) - ymin) / (ymax - ymin)) * 196;
  const points = (p: { x: Value; y: Value }[]) =>
    p.map((q) => X(q.x) + "," + Y(q.y)).join(" ");
  const move = (event: React.PointerEvent) => {
    const drag = dragging.current,
      matrix = svg.current?.getScreenCTM();
    if (!drag || event.pointerId !== drag.pointerId || !matrix) return;
    const p = drag.point;
    const position = new DOMPoint(event.clientX, event.clientY).matrixTransform(
      matrix.inverse(),
    );
    const x = xmin + ((position.x - 24) / 352) * (xmax - xmin);
    const y = ymin + ((220 - position.y) / 196) * (ymax - ymin);
    const patch: State = Object.create(null);
    if (typeof p.x === "object")
      patch[p.x.ref] = Math.max(xmin, Math.min(xmax, x));
    if (typeof p.y === "object")
      patch[p.y.ref] = Math.max(ymin, Math.min(ymax, y));
    if (Object.keys(patch).length) change(patch);
  };
  const finish = (event: React.PointerEvent) => {
    if (dragging.current?.pointerId === event.pointerId)
      dragging.current = null;
  };
  return (
    <figure className="widget-plot">
      <figcaption>{n.label}</figcaption>
      <svg
        ref={svg}
        viewBox="0 0 400 244"
        role="img"
        aria-label={n.label || "グラフ"}
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
      >
        <path
          d="M24 24 V220 H376"
          fill="none"
          stroke="currentColor"
          strokeOpacity=".45"
        />
        <text x="24" y="236" fontSize="10">
          {xmin}
        </text>
        <text x="370" y="236" fontSize="10">
          {xmax}
        </text>
        <text x="4" y="25" fontSize="10">
          {ymax}
        </text>
        {n.series.map((s, i) => (
          <polyline
            key={i}
            points={points(s.points)}
            stroke={s.color ?? defaultPlotColor}
            strokeWidth="2"
            fill="none"
          />
        ))}
        {n.shapes.map((s, i) => (
          <g key={i}>
            {s.type === "polygon" ? (
              <polygon
                points={points(s.points)}
                fill={s.color ?? defaultPlotColor}
                fillOpacity=".17"
                stroke={s.color ?? defaultPlotColor}
                strokeWidth="2"
              />
            ) : s.type === "line" ? (
              <polyline
                points={points(s.points)}
                stroke={s.color ?? defaultPlotColor}
                fill="none"
              />
            ) : null}
            {(s.type === "points" || s.draggable) &&
              s.points.map((p, j) => (
                <circle
                  key={j}
                  cx={X(p.x)}
                  cy={Y(p.y)}
                  r={s.draggable ? 7 : 3}
                  fill={s.color ?? defaultPlotColor}
                  className={s.draggable ? "draggable" : ""}
                  onPointerDown={
                    s.draggable
                      ? (e) => {
                          if (dragging.current || e.button !== 0) return;
                          e.currentTarget.setPointerCapture(e.pointerId);
                          dragging.current = {
                            point: p,
                            pointerId: e.pointerId,
                          };
                        }
                      : undefined
                  }
                />
              ))}
          </g>
        ))}
      </svg>
    </figure>
  );
}
