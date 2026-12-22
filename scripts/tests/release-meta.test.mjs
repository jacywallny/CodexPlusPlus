import assert from "node:assert/strict";
import test from "node:test";

import { VERSION_FILES } from "../release-meta.mjs";

const cargoLock = VERSION_FILES.find((entry) => entry.file === "Cargo.lock");
assert.ok(cargoLock, "Cargo.lock version handling is registered");

for (const [name, lineEnding] of [
  ["LF", "\n"],
  ["CRLF", "\r\n"],
]) {
  test(`Cargo.lock version read and bump preserve ${name} line endings`, () => {
    const lock = [
      "version = 4",
      "",
      "[[package]]",
      'name = "codex-plus-core"',
      'version = "2.9.9+49"',
      "",
      "[[package]]",
      'name = "codex-plus-launcher"',
      'version = "2.9.9+49"',
      "",
      "[[package]]",
      'name = "codex-plus-core"',
      'version = "2.9.9+49"',
      'source = "registry+https://example.invalid/index"',
    ].join(lineEnding);

    assert.equal(cargoLock.read(lock), "2.9.9+49");

    const bumped = cargoLock.bump(lock, "2.9.9+49", "2.9.15");

    assert.equal(cargoLock.read(bumped), "2.9.15");
    assert.equal(bumped.split('version = "2.9.9+49"').length - 1, 1);
    assert.equal(bumped.split('version = "2.9.15"').length - 1, 2);
    assert.equal(bumped.includes(`[[package]]${lineEnding}name = "codex-plus-launcher"${lineEnding}`), true);
  });
}
