import assert from "node:assert/strict";
import { test } from "node:test";
import { compareSemVer, parseSemVer } from "../src/index.ts";
import { assertThrowsCode } from "./helpers.ts";

test("SemVer 2.0.0 precedence chain from the spec is ordered ascending", () => {
  const chain = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
  ];
  for (let i = 0; i < chain.length - 1; i += 1) {
    const lower = chain[i] as string;
    const higher = chain[i + 1] as string;
    assert.equal(compareSemVer(lower, higher), -1, `${lower} < ${higher}`);
    assert.equal(compareSemVer(higher, lower), 1, `${higher} > ${lower}`);
  }
});

test("core version numbers compare numerically, never lexically", () => {
  assert.equal(compareSemVer("1.10.0", "1.9.0"), 1);
  assert.equal(compareSemVer("2.0.0", "10.0.0"), -1);
  assert.equal(compareSemVer("1.0.2147483647", "1.0.9"), 1);
  assert.equal(compareSemVer("0.0.1", "0.0.2"), -1);
});

test("numeric prerelease identifiers compare numerically without float loss", () => {
  assert.equal(compareSemVer("1.0.0-beta.2", "1.0.0-beta.11"), -1);
  assert.equal(compareSemVer("1.0.0-beta.11", "1.0.0-beta.2"), 1);
  assert.equal(compareSemVer("1.0.0-beta.11", "1.0.0-beta.11"), 0);
  // 19 digits would lose precision through Number(); compare via digit strings.
  assert.equal(compareSemVer("1.0.0-1.99999999999999999999", "1.0.0-1.99999999999999999999"), 0);
  assert.equal(compareSemVer("1.0.0-1.9999999999999999999", "1.0.0-1.99999999999999999999"), -1);
});

test("numeric prerelease identifiers rank below alphanumeric ones", () => {
  assert.equal(compareSemVer("1.0.0-1", "1.0.0-alpha"), -1);
  assert.equal(compareSemVer("1.0.0-alpha", "1.0.0-1"), 1);
});

test("a release outranks its prereleases; shorter prerelease lists rank lower", () => {
  assert.equal(compareSemVer("1.0.0-alpha", "1.0.0"), -1);
  assert.equal(compareSemVer("1.0.0", "1.0.0-alpha"), 1);
  assert.equal(compareSemVer("1.0.0-alpha", "1.0.0-alpha.1"), -1);
  assert.equal(compareSemVer("1.0.0-alpha.1", "1.0.0-alpha.beta"), -1);
});

test("build metadata is ignored for precedence", () => {
  assert.equal(compareSemVer("1.0.0+build.1", "1.0.0+build.2"), 0);
  assert.equal(compareSemVer("1.2.3+a", "1.2.3"), 0);
  assert.equal(compareSemVer("1.0.0-alpha.1+meta", "1.0.0-alpha.1"), 0);
});

test("equal versions compare as 0", () => {
  assert.equal(compareSemVer("0.1.1", "0.1.1"), 0);
  assert.equal(compareSemVer("2147483647.2147483647.2147483647", "2147483647.2147483647.2147483647"), 0);
});

test("parseSemVer exposes the parsed components", () => {
  const parsed = parseSemVer("1.2.3-alpha.1+build.9");
  assert.equal(parsed.major, 1);
  assert.equal(parsed.minor, 2);
  assert.equal(parsed.patch, 3);
  assert.deepEqual(parsed.prerelease, ["alpha", "1"]);
  assert.deepEqual(parsed.build, ["build", "9"]);
  const plain = parseSemVer("0.0.0");
  assert.deepEqual(plain.prerelease, []);
  assert.deepEqual(plain.build, []);
});

test("invalid SemVer strings are rejected with invalid_semver", () => {
  const invalid = [
    "1.0",
    "1",
    "",
    "v1.0.0",
    " 1.0.0",
    "1.0.0 ",
    "01.0.0",
    "1.02.0",
    "1.0.03",
    "1.0.0.0",
    "1.0.0-",
    "1.0.0-01",
    "1.0.0-alpha..beta",
    "1.0.0-alpha.01",
    "1.0.0-alpha_1",
    "1.0.0+",
    "1.0.0++",
    "1.0.0-a..b",
    "x.y.z",
    "1.0.0-alpha+meta..x",
    "2147483648.0.0",
    "0.2147483648.0",
    "0.0.2147483648",
    "99999999999999999999.0.0",
    "1.0.0-" + "a".repeat(256),
  ];
  for (const value of invalid) {
    assertThrowsCode(() => parseSemVer(value), "invalid_semver");
  }
});

test("non-string input is rejected as invalid_semver (runtime defense)", () => {
  assertThrowsCode(() => parseSemVer(42 as unknown as string), "invalid_semver");
  assertThrowsCode(() => parseSemVer(null as unknown as string), "invalid_semver");
  assertThrowsCode(() => compareSemVer("1.0.0", undefined as unknown as string), "invalid_semver");
});

test("boundary: core components up to 2^31-1 are accepted", () => {
  const parsed = parseSemVer("2147483647.0.0");
  assert.equal(parsed.major, 2147483647);
  assert.doesNotThrow(() => parseSemVer("0.2147483647.0"));
});

test("boundary: total length up to 255 characters is accepted, 256 is not", () => {
  const ok = `1.0.0-${"a".repeat(249)}`;
  assert.equal(ok.length, 255);
  assert.doesNotThrow(() => parseSemVer(ok));
  const tooLong = `1.0.0-${"a".repeat(250)}`;
  assert.equal(tooLong.length, 256);
  assertThrowsCode(() => parseSemVer(tooLong), "invalid_semver");
});
