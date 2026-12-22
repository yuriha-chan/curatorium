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
  RGB. Native graphical color selection.
- button: label and numeric action. Calls WASM with action as last argument.
- output: label and ref (state) or index (zero-based WASM result index).
- graph: label, xMin/xMax/yMin/yMax and series array. Each series has points
  [{x:number or ref,y:number or ref},...] and optional color "#rrggbb".
- canvas: same coordinate bounds. shapes array with type polygon, line or
  points, points array, optional color, optional draggable:true. A draggable
  vertex must reference a state coordinate; it can update both x and y
  independently. Updates invoke WASM. Literal coordinates cannot be moved.
- diff: before and after strings. The application computes a line diff and
  colors additions/removals, escaping all text.

## WASM ABI
Optional. Use an ordinary WebAssembly module with **no imports**, not WASI,
JavaScript or Emscripten host APIs. The default exported function is compute.
Inputs are numbers in declared state order, then any appended inputs, then
the action number (0 on initial load and normal input updates). Use f64
parameters and results (or i32 where integer math is intended). Return one
finite number or a WebAssembly multi-value tuple of finite numbers. Use
writeback to map return slots to state IDs; other outputs can reference
result indices. Omit writeback to avoid changing controls. Sequential calls
are handled by a dedicated worker. State changes on normal input use action
0; use distinct nonzero numbers for buttons. The user can stop calculation.
A definition or module update terminates the old worker.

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

Color picker, no WASM:
```json
{"version":2,"state":[{"id":"rgb","value":16711680}],"layout":{"type":"column","children":[{"type":"color","id":"rgb","label":"Color"},{"type":"output","ref":"rgb","label":"Packed RGB"}]}}
```

The earlier layout format (widgets array, number/range/checkbox/text/output
controls with positional compute inputs, no action number) remains readable
for existing widget definitions.

## Isolation
The widget cannot read or write arbitrary paths, send dialogue messages, send
network requests, use browser storage, execute JS or render arbitrary HTML.
The browser resolves only the definition and the specified WASM within /shared,
and uses a dedicated worker with no imports or network. State changes do not
modify definition files or server state. All displayed strings are text.
