import { describe, expect, it } from "vitest";
import {
  type LifecycleState,
  reduceLifecycle,
  resetLifecycleAttemptSeed,
  settleAttempt,
} from "../src/native-lifecycle.js";

describe("native-lifecycle reducer", () => {
  it("stop during starting before HostArmed does not settle ok into started", () => {
    resetLifecycleAttemptSeed(1);
    let state: LifecycleState = { phase: "stopped" };
    const start = reduceLifecycle(state, { type: "Start" });
    state = start.state;
    const stop = reduceLifecycle(state, { type: "Stop" });
    state = stop.state;
    const settled = settleAttempt(state, {
      type: "AttemptSettled",
      attempt: 1,
      sessionId: "session-a",
      outcome: "ok",
      hostTouched: false,
    });
    expect(settled.state.phase).not.toBe("started");
    expect(settled.effects.some((effect) => effect.type === "stop")).toBe(
      false,
    );
  });

  it("second Start while starting emits no start effect", () => {
    resetLifecycleAttemptSeed(1);
    let state: LifecycleState = { phase: "stopped" };
    const first = reduceLifecycle(state, { type: "Start" });
    state = first.state;
    const second = reduceLifecycle(state, { type: "Start" });
    expect(
      second.effects.filter((effect) => effect.type === "runStart"),
    ).toHaveLength(0);
    expect(
      first.effects.filter((effect) => effect.type === "runStart"),
    ).toHaveLength(1);
    expect(second.effects).toHaveLength(0);
  });

  const newerStarting: LifecycleState = {
    phase: "starting",
    attempt: 2,
    sessionId: "session-b",
    cancel: false,
    armed: true,
  };

  it("stale ok AttemptSettled does not stop a newer starting attempt", () => {
    const settled = reduceLifecycle(newerStarting, {
      type: "AttemptSettled",
      attempt: 1,
      sessionId: "session-a",
      outcome: "ok",
      hostTouched: true,
    });
    expect(settled.state).toEqual(newerStarting);
    expect(settled.effects).toHaveLength(0);
  });

  it("stale not-ok AttemptSettled does not stop a newer starting attempt", () => {
    const settled = reduceLifecycle(newerStarting, {
      type: "AttemptSettled",
      attempt: 1,
      sessionId: "session-a",
      outcome: "not-ok",
      hostTouched: true,
    });
    expect(settled.state).toEqual(newerStarting);
    expect(settled.effects).toHaveLength(0);
  });

  it("stale throw AttemptSettled does not stop a newer starting attempt", () => {
    const settled = reduceLifecycle(newerStarting, {
      type: "AttemptSettled",
      attempt: 1,
      sessionId: "session-a",
      outcome: "throw",
      hostTouched: true,
    });
    expect(settled.state).toEqual(newerStarting);
    expect(settled.effects).toHaveLength(0);
  });

  const newerStartingUnarmed: LifecycleState = {
    phase: "starting",
    attempt: 2,
    sessionId: "session-b",
    cancel: false,
    armed: false,
  };

  it("stale hostTouched with newer unarmed starting attempt does not stop", () => {
    const settled = reduceLifecycle(newerStartingUnarmed, {
      type: "AttemptSettled",
      attempt: 1,
      sessionId: "session-a",
      outcome: "not-ok",
      hostTouched: true,
    });
    expect(settled.state).toEqual(newerStartingUnarmed);
    expect(settled.effects).toHaveLength(0);
  });

  it("StopSettled for a different session id leaves stopping unchanged", () => {
    const state: LifecycleState = {
      phase: "stopping",
      sessionId: "session-b",
    };
    const result = reduceLifecycle(state, {
      type: "StopSettled",
      sessionId: "session-a",
      outcome: "stopped",
    });
    expect(result.state).toEqual(state);
    expect(result.effects).toHaveLength(0);
  });

  it("StopSettled stop-failed keeps the session id", () => {
    const state: LifecycleState = {
      phase: "stopping",
      sessionId: "session-z",
    };
    const result = reduceLifecycle(state, {
      type: "StopSettled",
      sessionId: "session-z",
      outcome: "stop-failed",
    });
    expect(result.state).toEqual({
      phase: "stop-failed",
      sessionId: "session-z",
      pendingStart: false,
    });
  });

  it("Start from stop-failed stops before any runStart", () => {
    const state: LifecycleState = {
      phase: "stop-failed",
      sessionId: "session-z",
      pendingStart: false,
    };
    const result = reduceLifecycle(state, { type: "Start" });
    expect(result.effects[0]).toEqual({ type: "stop", sessionId: "session-z" });
    expect(result.effects.some((effect) => effect.type === "runStart")).toBe(
      false,
    );
    expect(result.state).toMatchObject({
      phase: "stopping",
      sessionId: "session-z",
      pendingStart: true,
    });
    const afterStop = reduceLifecycle(
      { phase: "stopping", sessionId: "session-z", pendingStart: true },
      { type: "StopSettled", sessionId: "session-z", outcome: "stopped" },
    );
    expect(afterStop.effects.some((effect) => effect.type === "runStart")).toBe(
      true,
    );
  });
});
