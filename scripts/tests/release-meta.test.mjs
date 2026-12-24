import assert from "node:assert/strict";
import test from "node:test";

import { VERSION_FILES, compareVersions, isVersionRegression, packageVersionForRelease, windowsReleaseVersion } from "../release-meta.mjs";

test("four-part Windows release tags map to numeric Cargo build metadata", () => {
  assert.equal(packageVersionForRelease("2.9.9.50"), "2.9.9+50");
  assert.equal(packageVersionForRelease("2.9.4"), "2.9.4");
  assert.equal(packageVersionForRelease("2.9.4-rc.1"), "2.9.4-rc.1");
  assert.equal(packageVersionForRelease("2.9.9.65536"), "2.9.9.65536");
  assert.equal(windowsReleaseVersion("2.9.9+50"), "2.9.9.50");
  assert.equal(windowsReleaseVersion("2.9.4"), "2.9.4");
  assert.ok(compareVersions("2.9.9.50", "2.9.9+49") > 0);
  assert.equal(isVersionRegression("2.9.9.50", "2.9.9+49"), false);
  assert.equal(isVersionRegression("2.9.9.48", "2.9.9+49"), true);
  assert.equal(isVersionRegression("2.9.19.1", "2.9.14"), false);
  assert.equal(isVersionRegression("2.9.15", "2.9.19+1"), true, "cannot regress from 4-part personal release to older 3-part version");
  assert.equal(isVersionRegression("2.9.19.2", "2.9.19+1"), false);
  assert.equal(isVersionRegression("2.9.20.1", "2.9.19+1"), false);
  assert.equal(isVersionRegression("2.9.14", "2.9.15"), true);
  assert.equal(isVersionRegression("2.9.16", "2.9.15"), false);
});

const cargoLock = VERSION_FILES.find((entry) => entry.file === "Cargo.lock");
assert.ok(cargoLock, "Cargo.lock version handling is registered");
const npmLock = VERSION_FILES.find((entry) => entry.file === "apps/codex-plus-manager/package-lock.json");
assert.ok(npmLock, "package-lock.json version handling is registered");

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

    const nextPackageVersion = packageVersionForRelease("2.9.9.50");
    const bumped = cargoLock.bump(lock, "2.9.9+49", nextPackageVersion);

    assert.equal(cargoLock.read(bumped), nextPackageVersion);
    assert.equal(bumped.split('version = "2.9.9+49"').length - 1, 1);
    assert.equal(bumped.split(`version = "${nextPackageVersion}"`).length - 1, 2);
    assert.equal(bumped.includes(`[[package]]${lineEnding}name = "codex-plus-launcher"${lineEnding}`), true);
  });

  test(`package-lock.json version bump preserves ${name} line endings and dependency versions`, () => {
    const lock = [
      "{",
      '  "name": "codex-plus-manager",',
      '  "version": "2.9.9+49",',
      '  "lockfileVersion": 3,',
      '  "packages": {',
      '    "": {',
      '      "name": "codex-plus-manager",',
      '      "version": "2.9.9+49",',
      '      "license": "AGPL-3.0-only"',
      "    },",
      '    "node_modules/fixture": {',
      '      "version": "2.9.9+49"',
      "    }",
      "  }",
      "}",
    ].join(lineEnding);

    const bumped = npmLock.bump(lock, "2.9.9+49", "2.9.9+50");

    assert.equal(npmLock.read(bumped), "2.9.9+50");
    assert.equal(bumped.split('"version": "2.9.9+49"').length - 1, 1);
    assert.equal(bumped.split('"version": "2.9.9+50"').length - 1, 2);
  });
}
