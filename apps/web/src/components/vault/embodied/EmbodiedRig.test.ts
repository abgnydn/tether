// SPDX-License-Identifier: Apache-2.0

// Unit test for the embodied-controls movement math. We can't simulate
// PointerLock in jsdom/bun, so the component itself is left to e2e — but
// the *math* is the part that breaks under refactors, so it gets the test.
//
// Run: `bun test apps/web/src/components/vault/embodied/EmbodiedRig.test.ts`
// (or just `bun test` from this directory).

import { describe, it, expect } from "bun:test";
import * as THREE from "three";
import {
  applyMouseLook,
  applyMovement,
  isTypingTarget,
  keyToSlot,
  makeKeyState,
  resetKeyState,
} from "./embodied-controls";

function freshCamera(): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  // Default three.js camera looks down -Z. Place at origin so deltas == position.
  cam.position.set(0, 0, 0);
  cam.lookAt(0, 0, -1);
  cam.updateMatrixWorld();
  return cam;
}

const SPEED = 5;
const DT = 0.1; // 100 ms tick → 0.5 unit step at speed 5

describe("keyToSlot", () => {
  it("maps wasd to forward/back/left/right", () => {
    expect(keyToSlot("w")).toBe("forward");
    expect(keyToSlot("S")).toBe("back"); // case-insensitive
    expect(keyToSlot("a")).toBe("left");
    expect(keyToSlot("d")).toBe("right");
  });
  it("maps space to up and shift to down", () => {
    expect(keyToSlot(" ")).toBe("up");
    expect(keyToSlot("Shift")).toBe("down");
  });
  it("returns null for unbound keys", () => {
    expect(keyToSlot("q")).toBeNull();
    expect(keyToSlot("Enter")).toBeNull();
  });
});

describe("isTypingTarget", () => {
  it("returns true for input/textarea, false for null", () => {
    expect(isTypingTarget(null)).toBe(false);
    const input = { tagName: "INPUT", isContentEditable: false } as unknown as EventTarget;
    expect(isTypingTarget(input)).toBe(true);
    const ta = { tagName: "TEXTAREA", isContentEditable: false } as unknown as EventTarget;
    expect(isTypingTarget(ta)).toBe(true);
    const ce = { tagName: "DIV", isContentEditable: true } as unknown as EventTarget;
    expect(isTypingTarget(ce)).toBe(true);
    const div = { tagName: "DIV", isContentEditable: false } as unknown as EventTarget;
    expect(isTypingTarget(div)).toBe(false);
  });
});

describe("applyMovement — yaw-only WASD", () => {
  it("W moves camera in -Z (forward) when looking down -Z", () => {
    const cam = freshCamera();
    const keys = makeKeyState();
    keys.forward = true;
    applyMovement(cam, DT, keys, { speed: SPEED });
    expect(cam.position.z).toBeCloseTo(-0.5, 5);
    expect(cam.position.x).toBeCloseTo(0, 5);
    expect(cam.position.y).toBeCloseTo(0, 5);
  });

  it("S moves camera in +Z when looking down -Z", () => {
    const cam = freshCamera();
    const keys = makeKeyState();
    keys.back = true;
    applyMovement(cam, DT, keys, { speed: SPEED });
    expect(cam.position.z).toBeCloseTo(0.5, 5);
  });

  it("D moves camera in +X (strafe right) when looking down -Z", () => {
    const cam = freshCamera();
    const keys = makeKeyState();
    keys.right = true;
    applyMovement(cam, DT, keys, { speed: SPEED });
    expect(cam.position.x).toBeCloseTo(0.5, 5);
    expect(cam.position.z).toBeCloseTo(0, 5);
  });

  it("A moves camera in -X (strafe left)", () => {
    const cam = freshCamera();
    const keys = makeKeyState();
    keys.left = true;
    applyMovement(cam, DT, keys, { speed: SPEED });
    expect(cam.position.x).toBeCloseTo(-0.5, 5);
  });

  it("Space raises Y, Shift lowers Y", () => {
    const cam = freshCamera();
    const keys = makeKeyState();
    keys.up = true;
    applyMovement(cam, DT, keys, { speed: SPEED });
    expect(cam.position.y).toBeCloseTo(0.5, 5);

    keys.up = false;
    keys.down = true;
    applyMovement(cam, DT, keys, { speed: SPEED });
    expect(cam.position.y).toBeCloseTo(0, 5);
  });

  it("does NOT drift Y when looking up and pressing W (yaw-only)", () => {
    // If WASD followed full camera-direction, looking 45° up + W would lift Y.
    // The fix: zero Y on the forward vector before strafing.
    const cam = freshCamera();
    cam.rotateX(Math.PI / 4); // pitch up 45°
    const keys = makeKeyState();
    keys.forward = true;
    applyMovement(cam, DT, keys, { speed: SPEED });
    expect(cam.position.y).toBeCloseTo(0, 5);
    // And forward distance stays the full 0.5 (not cos(45°)·0.5).
    expect(cam.position.z).toBeCloseTo(-0.5, 5);
  });

  it("composes multiple keys in one tick (W + D = NE diagonal)", () => {
    const cam = freshCamera();
    const keys = makeKeyState();
    keys.forward = true;
    keys.right = true;
    applyMovement(cam, DT, keys, { speed: SPEED });
    expect(cam.position.x).toBeCloseTo(0.5, 5);
    expect(cam.position.z).toBeCloseTo(-0.5, 5);
  });

  it("zero dt is a no-op", () => {
    const cam = freshCamera();
    const keys = makeKeyState();
    keys.forward = true;
    applyMovement(cam, 0, keys, { speed: SPEED });
    expect(cam.position.z).toBe(0);
  });
});

describe("applyMouseLook", () => {
  it("clamps pitch so you can't flip upside-down", () => {
    const cam = freshCamera();
    // Push down many times — should saturate at ~+π/2.
    for (let i = 0; i < 50; i++) {
      applyMouseLook(cam, 0, 1000, 0.01); // dy positive = look down ⇒ -dy on euler.x
    }
    const e = new THREE.Euler().setFromQuaternion(cam.quaternion, "YXZ");
    expect(e.x).toBeGreaterThan(-Math.PI / 2);
    expect(e.x).toBeLessThan(-Math.PI / 2 + 0.01);
  });

  it("yaws right when dx is positive", () => {
    const cam = freshCamera();
    applyMouseLook(cam, 100, 0, 0.01);
    const e = new THREE.Euler().setFromQuaternion(cam.quaternion, "YXZ");
    expect(e.y).toBeLessThan(0); // negative-Y rotation = yaw clockwise from above = look right
  });
});

describe("resetKeyState", () => {
  it("clears every slot", () => {
    const keys = makeKeyState();
    keys.forward = true;
    keys.up = true;
    keys.down = true;
    resetKeyState(keys);
    expect(keys.forward).toBe(false);
    expect(keys.back).toBe(false);
    expect(keys.left).toBe(false);
    expect(keys.right).toBe(false);
    expect(keys.up).toBe(false);
    expect(keys.down).toBe(false);
  });
});
