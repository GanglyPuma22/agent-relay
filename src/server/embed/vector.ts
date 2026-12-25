/**
 * In-memory brute-force vector index over quantized (int8 + scale) chunk
 * embeddings. Loaded once from `chunks` at startup (or after a batch of new
 * embeddings), then queried per search. Deliberately not an ANN index: at
 * the scale of one person's session history (tens to low hundreds of
 * thousands of chunks) a tight dot-product loop over contiguous typed
 * arrays is fast enough and much simpler than maintaining a graph/tree
 * index incrementally.
 */
import type { Database } from "bun:sqlite";
import { sameEmbeddingSpace } from "../../config/models.ts";
import { NOT_A_COPY } from "../copies.ts";

export interface VectorHit {
  chunkId: number;
  score: number;
}

const INITIAL_CAPACITY = 1024;

function swap(scores: Float64Array, idxs: Int32Array, a: number, b: number): void {
  const ts = scores[a]!;
  scores[a] = scores[b]!;
  scores[b] = ts;
  const ti = idxs[a]!;
  idxs[a] = idxs[b]!;
  idxs[b] = ti;
}

/** Standard min-heap sift-up, used when growing the heap toward size k. */
function siftUp(scores: Float64Array, idxs: Int32Array, start: number): void {
  let pos = start;
  while (pos > 0) {
    const parent = (pos - 1) >> 1;
    if (scores[parent]! <= scores[pos]!) break;
    swap(scores, idxs, parent, pos);
    pos = parent;
  }
}

/** Standard min-heap sift-down, used after replacing the root once the heap is full. */
function siftDown(scores: Float64Array, idxs: Int32Array, size: number): void {
  let pos = 0;
  for (;;) {
    const left = pos * 2 + 1;
    const right = left + 1;
    let smallest = pos;
    if (left < size && scores[left]! < scores[smallest]!) smallest = left;
    if (right < size && scores[right]! < scores[smallest]!) smallest = right;
    if (smallest === pos) break;
    swap(scores, idxs, smallest, pos);
    pos = smallest;
  }
}

export class VectorIndex {
  readonly dims: number;
  /** BLOBs whose length didn't match `dims` and were skipped by `load`. */
  skippedOnLoad = 0;

  private capacity = 0;
  private len = 0;
  private vecs = new Int8Array(0);
  private scales = new Float32Array(0);
  private ids = new Float64Array(0); // chunk ids fit exactly in a double up to 2^53

  constructor(dims: number) {
    this.dims = dims;
  }

  get size(): number {
    return this.len;
  }

  private ensureCapacity(minCapacity: number): void {
    if (this.capacity >= minCapacity) return;
    let next = this.capacity === 0 ? INITIAL_CAPACITY : this.capacity;
    while (next < minCapacity) next *= 2;

    const vecs = new Int8Array(next * this.dims);
    vecs.set(this.vecs.subarray(0, this.len * this.dims));
    const scales = new Float32Array(next);
    scales.set(this.scales.subarray(0, this.len));
    const ids = new Float64Array(next);
    ids.set(this.ids.subarray(0, this.len));

    this.vecs = vecs;
    this.scales = scales;
    this.ids = ids;
    this.capacity = next;
  }

  /** Drops the given chunks (their rows were deleted); order of the rest is not preserved. Returns how many went. */
  remove(chunkIds: Iterable<number>): number {
    const gone = new Set(chunkIds);
    if (gone.size === 0) return 0;
    const dims = this.dims;
    let w = 0;
    for (let r = 0; r < this.len; r++) {
      if (gone.has(this.ids[r]!)) continue;
      if (w !== r) {
        this.vecs.copyWithin(w * dims, r * dims, (r + 1) * dims);
        this.scales[w] = this.scales[r]!;
        this.ids[w] = this.ids[r]!;
      }
      w++;
    }
    const removed = this.len - w;
    this.len = w;
    return removed;
  }

  /** Appends one chunk's quantized vector. `q.length` must equal `dims`. */
  add(chunkId: number, q: Int8Array, scale: number): void {
    if (q.length !== this.dims) {
      throw new Error(`VectorIndex.add: expected a ${this.dims}-dim vector, got ${q.length}`);
    }
    this.ensureCapacity(this.len + 1);
    this.vecs.set(q, this.len * this.dims);
    this.scales[this.len] = scale;
    this.ids[this.len] = chunkId;
    this.len++;
  }

  /**
   * Brute-force top-k by (scaled) dot product against `query`, best first.
   * `query` is expected to already be a unit vector (normalized) and each
   * stored vector's dot product is scaled by its own per-chunk `scale`
   * (see quantize.ts), so the result approximates cosine similarity.
   *
   * Keeps a bounded min-heap of size k instead of sorting all N scores, and
   * avoids allocating inside the per-vector loop (no closures, no temp
   * arrays) since this runs over the full index on every query.
   */
  search(query: Float32Array, k: number): VectorHit[] {
    if (k <= 0 || this.len === 0) return [];
    const dims = this.dims;
    const vecs = this.vecs;
    const scales = this.scales;
    const len = this.len;

    const heapScores = new Float64Array(k);
    const heapIdxs = new Int32Array(k);
    let heapSize = 0;

    for (let i = 0; i < len; i++) {
      const base = i * dims;
      let dot = 0;
      for (let d = 0; d < dims; d++) {
        dot += vecs[base + d]! * query[d]!;
      }
      const score = dot * scales[i]!;

      if (heapSize < k) {
        heapScores[heapSize] = score;
        heapIdxs[heapSize] = i;
        heapSize++;
        siftUp(heapScores, heapIdxs, heapSize - 1);
      } else if (score > heapScores[0]!) {
        heapScores[0] = score;
        heapIdxs[0] = i;
        siftDown(heapScores, heapIdxs, heapSize);
      }
    }

    const hits: VectorHit[] = [];
    for (let i = 0; i < heapSize; i++) {
      hits.push({ chunkId: this.ids[heapIdxs[i]!]!, score: heapScores[i]! });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits;
  }

  /** Rebuilds an index from every 'done' chunk `model` can search (see `sameEmbeddingSpace`), in id order, except those of copies (copies.ts). */
  static load(db: Database, model: string, dims: number): VectorIndex {
    const index = new VectorIndex(dims);
    const rows = db
      .query(
        `SELECT c.id, c.vec, c.scale FROM chunks c LEFT JOIN events e ON e.id = c.event_id LEFT JOIN sessions s ON s.id = e.session_id
         WHERE c.status = 'done' AND c.model IN (SELECT value FROM json_each(?)) AND ${NOT_A_COPY} IS NOT 0 ORDER BY c.id`,
      )
      .all(JSON.stringify(sameEmbeddingSpace(model))) as { id: number; vec: Uint8Array | null; scale: number | null }[];

    for (const row of rows) {
      if (!row.vec || row.scale === null || row.vec.length !== dims) {
        index.skippedOnLoad++;
        continue;
      }
      // Copy out of the row's buffer (bun:sqlite may reuse/release it) into
      // a standalone Int8Array view before handing it to add().
      const q = new Int8Array(row.vec.length);
      q.set(row.vec);
      index.add(row.id, q, row.scale);
    }
    return index;
  }
}
