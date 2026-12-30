// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LivePoll, startLivePoll } from "@/lib/analytics/live-poll";

let poll: LivePoll | undefined;
let hidden = false;

function setHidden(value: boolean): void {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});

afterEach(() => {
  poll?.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const seconds = (count: number): Promise<unknown> =>
  vi.advanceTimersByTimeAsync(count * 1000);

describe("the timer of the Analytics page", () => {
  it("asks 10 seconds after the last answer, not after the last question", async () => {
    let answer: (ok: boolean) => void = () => undefined;
    const request = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        })
    );
    poll = startLivePoll(() => request);
    await seconds(10);
    expect(request).toHaveBeenCalledTimes(1);
    await seconds(30);
    expect(request).toHaveBeenCalledTimes(1);
    answer(true);
    await seconds(9);
    expect(request).toHaveBeenCalledTimes(1);
    await seconds(1);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("waits for a load the reader asked for", async () => {
    const request = vi.fn(async () => true);
    poll = startLivePoll(() => request);
    await seconds(9);
    await poll.track(async () => true);
    await seconds(9);
    expect(request).not.toHaveBeenCalled();
    await seconds(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("doubles its pause after each error, up to 60 seconds", async () => {
    let ok = false;
    const at: number[] = [];
    const start = Date.now();
    poll = startLivePoll(() => () => {
      at.push((Date.now() - start) / 1000);
      return ok ? Promise.resolve(true) : Promise.reject(new Error("down"));
    });
    await seconds(190);
    expect(at).toEqual([10, 30, 70, 130, 190]);
    ok = true;
    await seconds(70);
    expect(at.slice(5)).toEqual([250, 260]);
  });

  it("pauses while the tab is hidden and asks at once when it is late", async () => {
    const request = vi.fn(async () => true);
    poll = startLivePoll(() => request);
    setHidden(true);
    await seconds(60);
    expect(request).not.toHaveBeenCalled();
    setHidden(false);
    await seconds(0);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps looking when there was nothing to ask, and ends on stop", async () => {
    const next = vi.fn(() => null);
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    poll = startLivePoll(next);
    await seconds(30);
    expect(next).toHaveBeenCalledTimes(3);
    poll.stop();
    await seconds(30);
    expect(next).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove.mock.calls).toEqual(add.mock.calls);
  });
});
