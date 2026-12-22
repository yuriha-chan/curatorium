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
