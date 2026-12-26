import { describe, expect, it } from "vitest";
import { nextFont, nextWidth, sizeWheel } from "./marks";

const tick = (deltaY: number, timeStamp = 0, deltaMode = 0, deltaX = 0) =>
  ({ deltaY, timeStamp, deltaMode, deltaX });

describe("tool size wheel", () => {
  it("steps immediately in either direction, including line and page units", () => {
    const step = sizeWheel();
    expect([-100, -120, 100].map((y) => step(tick(y)))).toEqual([1, 1, -1]);
    expect(step(tick(1, 10, 1))).toBe(-1);
    expect(step(tick(1, 20, 2))).toBe(-1);
  });
  it("coalesces touchpad deltas, resets after a pause or reversal", () => {
    const step = sizeWheel();
    expect([-1, -12, -12, -12, -12, 1].map((y, i) => step(tick(y, i * 5)))).toEqual([1, 0, 0, 0, 1, -1]);
    expect(step(tick(1, 500))).toBe(-1);
  });
  it("passes horizontal gestures through and respects the existing tool limits", () => {
    const step = sizeWheel();
    expect(step(tick(0))).toBeNull();
    expect(step(tick(1, 0, 0, -4))).toBeNull();
    expect([nextWidth(1, -1), nextWidth(40, 1)]).toEqual([1, 40]);
    expect([nextFont(12, -1), nextFont(100, 1)]).toEqual([12, 100]);
  });
});
