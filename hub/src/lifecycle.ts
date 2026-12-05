/** Tracks operations until their callbacks and writes have settled. */
export class Operations {
  private readonly pending = new Set<Promise<unknown>>();

  /** Retain an operation through fulfillment or rejection without changing its result. */
  track<T>(operation: Promise<T>): Promise<T> {
    this.pending.add(operation);
    void operation.then(() => this.pending.delete(operation), () => this.pending.delete(operation));
    return operation;
  }

  /** Wait for retained work, including operations added by its completion callbacks. */
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
