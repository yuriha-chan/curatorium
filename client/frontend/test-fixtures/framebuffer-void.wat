(module
  (memory (export "memory") 1)
  (func (export "offset") (result i32) (i32.const 4))
  (func (export "compute")
    (i32.store (i32.const 4) (i32.const 0xFF010203))))
