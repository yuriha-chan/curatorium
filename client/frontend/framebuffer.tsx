import { useLayoutEffect, useRef, type PointerEvent } from "react";

export type FramebufferDescriptor = {
  id: string;
  width: number;
  height: number;
  offset: number | string;
};

export type FramebufferPointer = {
  x: string;
  y: string;
  pressed?: string;
};

export type FramebufferImage = {
  id: string;
  width: number;
  height: number;
  pixels: ArrayBuffer;
};

type State = Record<string, number>;
export type UpdateWidgetState = (
  patch: State,
  action?: number,
  coalesce?: boolean,
) => void;

export function Framebuffer({
  descriptor,
  pointer,
  frame,
  label,
  change,
}: {
  descriptor: FramebufferDescriptor;
  pointer?: FramebufferPointer;
  frame?: FramebufferImage;
  label?: string;
  change: UpdateWidgetState;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const captured = useRef<number | null>(null);
  const { width, height } = descriptor;
  useLayoutEffect(() => {
    const surface = canvas.current;
    if (!surface) return;
    const context = surface.getContext("2d");
    if (!context) throw new Error("画素バッファを表示できない。");
    if (!frame) {
      context.clearRect(0, 0, width, height);
      return;
    }
    if (
      frame.width !== width ||
      frame.height !== height ||
      !(frame.pixels instanceof ArrayBuffer) ||
      frame.pixels.byteLength !== width * height * 4
    )
      throw new Error("画素バッファが不正である。");
    context.putImageData(
      new ImageData(new Uint8ClampedArray(frame.pixels), width, height),
      0,
      0,
    );
  }, [frame, width, height]);

  const coordinates = (e: PointerEvent<HTMLCanvasElement>, pressed: number) => {
    if (!pointer) return {};
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return {};
    const patch: State = {
      [pointer.x]: Math.max(
        0,
        Math.min(
          width - 1,
          Math.floor(((e.clientX - rect.left) / rect.width) * width),
        ),
      ),
      [pointer.y]: Math.max(
        0,
        Math.min(
          height - 1,
          Math.floor(((e.clientY - rect.top) / rect.height) * height),
        ),
      ),
    };
    if (pointer.pressed !== undefined) patch[pointer.pressed] = pressed;
    return patch;
  };

  const finish = (e: PointerEvent<HTMLCanvasElement>, cancelled = false) => {
    if (!pointer || captured.current !== e.pointerId) return;
    captured.current = null;
    // Cancellation must release the pressed state without jumping to an
    // artificial position from a lost-pointer-capture event.
    const patch = cancelled
      ? pointer.pressed === undefined
        ? {}
        : { [pointer.pressed]: 0 }
      : coordinates(e, 0);
    if (Object.keys(patch).length) change(patch, 0, false);
    if (e.currentTarget.hasPointerCapture(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
  };

  return (
    <figure className="widget-framebuffer">
      {label && <figcaption>{label}</figcaption>}
      {frame ? (
        <canvas
          ref={canvas}
          width={width}
          height={height}
          aria-label={label ?? "画素バッファ"}
          className={pointer ? "widget-pointer-surface" : undefined}
          onPointerDown={
            pointer
              ? (e) => {
                  if (captured.current !== null || e.button !== 0) return;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  captured.current = e.pointerId;
                  change(coordinates(e, 1), 0, false);
                }
              : undefined
          }
          onPointerMove={
            pointer
              ? (e) => {
                  if (captured.current === e.pointerId)
                    change(coordinates(e, 1));
                }
              : undefined
          }
          onPointerUp={(e) => finish(e)}
          onPointerCancel={(e) => finish(e, true)}
          onLostPointerCapture={(e) => finish(e, true)}
        >
          {label ?? "画素バッファ"}
        </canvas>
      ) : (
        <small>描画を待機中</small>
      )}
    </figure>
  );
}
