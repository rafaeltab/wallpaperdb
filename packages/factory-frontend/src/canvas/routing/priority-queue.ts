/**
 * A binary min-heap of integer keys ordered by score, stored in typed arrays. A key can be
 * pushed more than once; callers skip outdated entries when they pop them.
 */
export class PriorityQueue {
  length = 0;
  /** The score of the most recently popped key. */
  poppedScore = 0;
  private keys: Int32Array | Float64Array;
  private scores = new Float64Array(1024);

  constructor(maximumKey: number) {
    this.keys = maximumKey <= 2_147_483_647 ? new Int32Array(1024) : new Float64Array(1024);
  }

  push(key: number, score: number) {
    if (this.length === this.keys.length) this.grow();
    let index = this.length++;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.scores[parent] <= score) break;
      this.keys[index] = this.keys[parent];
      this.scores[index] = this.scores[parent];
      index = parent;
    }
    this.keys[index] = key;
    this.scores[index] = score;
  }

  /**
   * Removes and returns the key with the lowest score, or `undefined` when empty. The sift-down
   * stays inline because this runs once per search state.
   */
  pop() {
    if (!this.length) return undefined;
    const first = this.keys[0];
    this.poppedScore = this.scores[0];
    const last = --this.length;
    if (!this.length) return first;
    // Move the last entry to the root, then down until the heap is ordered again.
    const key = this.keys[last];
    const score = this.scores[last];
    let index = 0;
    while (index * 2 + 1 < this.length) {
      let child = index * 2 + 1;
      if (child + 1 < this.length && this.scores[child + 1] < this.scores[child]) child++;
      if (this.scores[child] >= score) break;
      this.keys[index] = this.keys[child];
      this.scores[index] = this.scores[child];
      index = child;
    }
    this.keys[index] = key;
    this.scores[index] = score;
    return first;
  }

  private grow() {
    const keys =
      this.keys instanceof Int32Array
        ? new Int32Array(this.length * 2)
        : new Float64Array(this.length * 2);
    const scores = new Float64Array(this.length * 2);
    keys.set(this.keys);
    scores.set(this.scores);
    this.keys = keys;
    this.scores = scores;
  }
}
