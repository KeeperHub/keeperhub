/**
 * When each block was announced on one chain, for the latest heights: the
 * source time of events whose logs carry no block time.
 */
export class BlockArrivals {
  private readonly times = new Map<number, number>();
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  /**
   * A height still owed keeps its first arrival. One already served that is
   * announced again was reorganised, so the newer arrival replaces it.
   */
  record(blockNumber: number, now: number, served: boolean): void {
    if (this.times.has(blockNumber) && !served) {
      return;
    }
    this.times.delete(blockNumber);
    this.times.set(blockNumber, now);
    if (this.times.size > this.capacity) {
      const oldest = this.times.keys().next().value;
      if (oldest !== undefined) {
        this.times.delete(oldest);
      }
    }
  }

  get(blockNumber: number): number | undefined {
    return this.times.get(blockNumber);
  }
}
