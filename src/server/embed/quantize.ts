/**
 * int8 quantization for embedding vectors: storing 768 floats per chunk
 * would be 3KB/chunk (4 bytes each); int8 + a single float scale is 1/4 the
 * size at a well-understood, small cosine-similarity error cost (embeddings
 * are near-uniformly distributed so per-vector linear quantization loses
 * little). `dotQuantized` lets a query stay full-precision (it's one vector,
 * computed once per search) while the indexed side stays quantized.
 */

/** Symmetric linear quantization: scale = max|v_i| / 127, q_i = round(v_i / scale) clamped to int8 range. */
export function quantize(v: Float32Array): { q: Int8Array; scale: number } {
  let maxAbs = 0;
  for (let i = 0; i < v.length; i++) {
    const abs = Math.abs(v[i]!);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs === 0) return { q: new Int8Array(v.length), scale: 1 };

  const scale = maxAbs / 127;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) {
    let n = Math.round(v[i]! / scale);
    if (n > 127) n = 127;
    else if (n < -127) n = -127;
    q[i] = n;
  }
  return { q, scale };
}

/** Dot product of a quantized vector against a full-precision query: scale * sum(q_i * query_i). */
export function dotQuantized(q: Int8Array, scale: number, query: Float32Array): number {
  let sum = 0;
  const n = Math.min(q.length, query.length);
  for (let i = 0; i < n; i++) {
    sum += q[i]! * query[i]!;
  }
  return sum * scale;
}

/** Unit-length copy of `v`; a zero vector is returned unchanged (nothing to normalize). */
export function normalize(v: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < v.length; i++) sumSq += v[i]! * v[i]!;
  if (sumSq === 0) return new Float32Array(v);

  const norm = Math.sqrt(sumSq);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / norm;
  return out;
}
