/**
 * Types for the ONNX Runtime's WebGPU entry point.
 *
 * `onnxruntime-web` declares types for its root export but not for the
 * `./webgpu` subpath, even though that subpath is the same API — the WebGPU
 * build just *can* use the GPU. Re-exporting the root's declarations is
 * exactly the truth: the engine only uses `InferenceSession`, `Tensor` and
 * `env.wasm`, all of which are typed there.
 */
declare module 'onnxruntime-web/webgpu' {
  export * from 'onnxruntime-web';
}
