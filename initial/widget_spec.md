# Curatorium shared widgets — version 2

In a response, emit a fenced `widget` block containing JSON:
```widget
{"path":"/shared/workspace/example.json","data":{"slope":2}}
```
The referenced JSON and optional WASM are ordinary files in /shared. Paths are
absolute /shared paths and may not traverse directories or symlinks. Existing
conversation widgets reload the definition and WASM after execution events (or
when the conversation is opened again); their meaning is not permanently
snapshotted. Unchanged definitions preserve local widget state. Use unique
paths if the old behavior must remain visible.

A v2 definition contains:
```json
{
  "version":2,
  "state":[{"id":"slope","value":1},{"id":"y5","value":5}],
  "wasm":"/shared/workspace/line.wasm",
  "export":"compute",
  "writeback":["y5"],
  "layout":{"type":"column","children":[
    {"type":"range","id":"slope","label":"Slope","min":-2,"max":2,"step":0.1},
    {"type":"graph","label":"y = mx","xMin":0,"xMax":5,"yMin":-10,"yMax":10,
     "series":[{"color":"#2563eb","points":[{"x":0,"y":0},{"x":5,"y":{"ref":"y5"}}]}]},
    {"type":"output","label":"y(5)","ref":"y5"}
  ]}
}
```
The data object may override numeric initial values by ID. Inputs without a
state entry may declare a numeric value themselves; they are appended in
layout traversal order. Prefer declaring all state explicitly. All state is
local to a single mounted component. Numeric references have the exact shape
{"ref":"state-id"}. Literal coordinates are numbers.

## Components
- column, row, grid: children array; grid also accepts integer columns (default
  3). Layout is provided by the application, not arbitrary CSS or HTML.
- text: text (plain literal text).
- number: id, label, numeric value if not in state; optional min/max/step.
- range: id, label, numeric value if not in state, min/max/step.
- checkbox: id, label, initial number 0 or 1; writes 0 or 1.
- color: id, label, initial packed RGB integer 0..16777215, changes write packed
  RGB. Native graphical color selection (a convenience input, not needed for
  a custom picker). For an independently implemented color picker, use the
  framebuffer component and WASM as shown below.
- button: label and numeric action. Calls WASM with action as last argument.
- output: label and ref (state) or index (zero-based WASM result index).
- graph: label, xMin/xMax/yMin/yMax and series array. Each series has points
  [{x:number or ref,y:number or ref},...] and optional color "#rrggbb".
- canvas: same coordinate bounds. shapes array with type polygon, line or
  points, points array, optional color, optional draggable:true. A draggable
  vertex must reference a state coordinate; it can update both x and y
  independently. Updates invoke WASM. Literal coordinates cannot be moved.
- framebuffer: version 2, WASM required. id (unique among framebuffers),
  width and height (positive integer logical pixel dimensions), offset
  (nonnegative byte offset into exported memory; default 0; or a string
  naming an exported zero-argument function or numeric WebAssembly global
  returning the offset). Optional label. Optional pointer object
  {"x":"state-id","y":"state-id","pressed":"state-id"} maps physical pointer
  coordinates and press state to distinct declared numeric states.
  Multiple framebuffers can display different regions of the same memory.
- diff: before and after strings. The application computes a line diff and
  colors additions/removals, escaping all text.

## WASM ABI
Optional. Use an ordinary WebAssembly module with **no imports**, not WASI,
JavaScript or Emscripten host APIs. The default exported function is compute.
Inputs are numbers in declared state order, then any appended inputs, then
the action number (0 on initial load and normal input updates). Use f64
parameters and results (or i32 where integer math is intended). Return one
finite number or a WebAssembly multi-value tuple of finite numbers. A module
with framebuffer outputs may also return no numeric values (void). Use
writeback to map return slots to state IDs; other outputs can reference
result indices. Omit writeback to avoid changing controls. Sequential calls
are handled by a dedicated worker. State changes on normal input use action
0; use distinct nonzero numbers for buttons. The user can stop calculation.
A definition or module update terminates the old worker.

### Framebuffer and pointer ABI

The module exports its WebAssembly memory under the name `memory`. Each
framebuffer contains width × height × 4 consecutive bytes, RGBA8, in
row-major order: R, G, B, A, each 0–255. Origin is the top-left pixel.
The host invokes compute on initial load and after input, then checks each
requested range against the actual allocated memory, copies only that
region, and transfers the independent ArrayBuffer from its Worker to
the renderer. It is not necessary to return pixel values individually.
There are no arbitrary size or frame-count quotas; dimensions must be
positive safe integers and the bytes must actually fit the exported memory
and the browser's canvas implementation. Invalid regions produce an error,
not a read outside the WASM memory.

The optional pointer binding is independent of drawing. After pointer-down,
the host captures that pointer and updates x and y in logical pixel
coordinates, clamped to 0..width-1 and 0..height-1. It also sets pressed to
1 (if specified). Drag moves update coordinates. Release sets pressed to 0;
cancel/lost capture clears pressed without changing the position. All
invoke compute with action 0. Continuous input may be coalesced while a
calculation is running, but down/up/cancel transitions are delivered in
order. No raw pointer events, browser objects, canvas APIs or host
capabilities are passed to WASM. A custom widget can draw its own
handles, gradients, shapes, selection markers, and preview surfaces in
the pixel buffer. The SVG canvas component remains available for
declarative draggable vertices.

For the line graph above, an example WAT is:
```wat
(module
  (func (export "compute") (param f64 f64 f64) (result f64)
    local.get 0
    f64.const 5
    f64.mul))
```
Compile to .wasm with an installed compiler, e.g. wat2wasm if available.

## Examples

Colored file diff, no WASM:
```json
{"version":2,"layout":{"type":"diff","before":"a\nb\n","after":"a\nc\n"}}
```

Calculator: create a state entry for the display, accumulator and operator.
Use an output with ref:"display", followed by a grid with columns:4
containing buttons labelled 0 through 9, +, −, ×, ÷, = and C. Give each
button a distinct numeric action. WASM receives the state and action and
returns the new display, accumulator and operator as three f64 results;
writeback:["display","accumulator","operator"]. Distinguish entry vs previous
operation using another numeric state if needed. There is no interpreter of
user-supplied expressions; calculate in WASM.

Quadrilateral with draggable vertices: declare x1,y1,...,x4,y4 and count.
Use a canvas with a polygon shape containing four points with x/y refs
and draggable:true. Add a points shape with literal coordinates for points
to count. In WASM, use the ray-crossing point-in-polygon test against the
four current vertices for each point, return count and map it through
writeback:["count"]. Use output ref:"count". The graph and polygon rendering
are declarative, and WASM performs the geometry only.

Custom RGB picker (not a native color input). The WASM draws a red/green
plane with adjustable blue, a crosshair at the selected pixel, and a
separate selected-color swatch. The pointer directly moves the crosshair.

```json
{
  "version":2,
  "state":[{"id":"x","value":0},{"id":"y","value":0},{"id":"pressed","value":0},{"id":"blue","value":128}],
  "wasm":"/shared/workspace/color-picker.wasm",
  "layout":{"type":"column","children":[
    {"type":"framebuffer","id":"plane","label":"Color plane","width":256,"height":256,
     "offset":0,"pointer":{"x":"x","y":"y","pressed":"pressed"}},
    {"type":"range","id":"blue","label":"Blue","min":0,"max":255,"step":1},
    {"type":"framebuffer","id":"swatch","label":"Selected color","width":64,"height":24,"offset":"swatch"},
    {"type":"output","index":0,"label":"Packed RGB"}
  ]}
}
```

The following module can be compiled to color-picker.wasm. The host
does not implement the color model or draw the crosshair.

```wat
(module
  (memory (export "memory") 5)
  (global (export "swatch") i32 (i32.const 262144))
  (func (export "compute") (param $x i32) (param $y i32)
        (param $pressed i32) (param $blue i32) (param $action i32)
        (result i32)
    (local $i i32) (local $r i32) (local $g i32)
    (local $mask i32) (local $pixel i32)
    (local.set $x (i32.and (local.get $x) (i32.const 255)))
    (local.set $y (i32.and (local.get $y) (i32.const 255)))
    (local.set $blue (i32.and (local.get $blue) (i32.const 255)))
    (local.set $mask (i32.or (i32.const -16777216)
                           (i32.shl (local.get $blue) (i32.const 16))))
    (loop $plane
      (local.set $r (i32.and (local.get $i) (i32.const 255)))
      (local.set $g (i32.shr_u (local.get $i) (i32.const 8)))
      (local.set $pixel (i32.or (local.get $mask)
                         (i32.or (local.get $r)
                            (i32.shl (local.get $g) (i32.const 8)))))
      ;; Draw a crosshair by inverting pixels within three pixels of center.
      (if (i32.or
            (i32.and (i32.eq (local.get $r) (local.get $x))
              (i32.le_u (i32.add (i32.sub (local.get $g) (local.get $y)) (i32.const 3)) (i32.const 6)))
            (i32.and (i32.eq (local.get $g) (local.get $y))
              (i32.le_u (i32.add (i32.sub (local.get $r) (local.get $x)) (i32.const 3)) (i32.const 6))))
        (then (local.set $pixel (i32.xor (local.get $pixel) (i32.const 16777215)))))
      (i32.store (i32.shl (local.get $i) (i32.const 2)) (local.get $pixel))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $plane (i32.lt_u (local.get $i) (i32.const 65536))))
    ;; Fill the second region with the selected color.
    (local.set $pixel
      (i32.or (local.get $mask)
        (i32.or (local.get $x) (i32.shl (local.get $y) (i32.const 8)))))
    (loop $swatch
      (i32.store (i32.shl (local.get $i) (i32.const 2)) (local.get $pixel))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $swatch (i32.lt_u (local.get $i) (i32.const 67072))))
    (i32.or (i32.shl (local.get $x) (i32.const 16))
      (i32.or (i32.shl (local.get $y) (i32.const 8)) (local.get $blue)))))
```

The earlier layout format (widgets array, number/range/checkbox/text/output
controls with positional compute inputs, no action number) remains readable
for existing widget definitions.

## Isolation
The widget cannot read or write arbitrary paths, send dialogue messages, send
network requests, use browser storage, execute JS or render arbitrary HTML.
The browser resolves only the definition and the specified WASM within /shared,
and uses a dedicated worker with no imports or network. Framebuffer transfers
carry only validated copies of RGBA8 pixels, not WASM memory or host objects.
State changes do not modify definition files or server state. All displayed strings are text.
