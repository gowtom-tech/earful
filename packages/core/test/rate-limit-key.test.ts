import { describe, expect, it } from "vitest";
import { rateLimitKeyForIp } from "../src/index.js";

// The same vectors are in dotnet/tests/Earful.Tests/RateLimitKeyTests.cs: both servers agree.
const vectors: [input: string | null | undefined, key: string][] = [
  ["203.0.113.7", "203.0.113.7"],
  [" 203.0.113.7 ", "203.0.113.7"],
  ["::ffff:203.0.113.7", "203.0.113.7"],
  ["::ffff:192.168.100.200", "192.168.100.200"],
  ["::FFFF:CB00:7107", "203.0.113.7"],
  ["x::ffff:203.0.113.7", "unknown"],
  ["::ffff:203.0.113.7x", "unknown"],
  ["::ffff:12.34.56.789", "unknown"],
  ["[2001:db8:0:1::5", "unknown"],
  ["2001:db8:0:1::5]", "unknown"],
  ["[]", "unknown"],
  ["2001:db8:0:1:abcd::1", "2001:db8:0:1::/64"],
  ["2001:DB8:0000:0001:FFFF:FFFF:FFFF:FFFF", "2001:db8:0:1::/64"],
  ["2001:db8::", "2001:db8:0:0::/64"],
  ["::1", "0:0:0:0::/64"],
  ["[2001:db8:0:1::5]", "2001:db8:0:1::/64"],
  ["fe80::1%eth0", "fe80:0:0:0::/64"],
  [null, "unknown"],
  [undefined, "unknown"],
  ["", "unknown"],
  ["not an ip", "unknown"],
  ["203.0.113.7, 10.0.0.1", "unknown"],
  ["1.2.3.256", "unknown"],
  ["2001:db8::1::2", "unknown"],
  ["2001:db8:0:1:2:3:4:5:6", "unknown"],
  ["1g::1", "unknown"],
  [":1::2", "unknown"],
  ["1::2:", "unknown"],
  [":::1", "unknown"],
  ["\u0661.\u0662.\u0663.\u0664", "unknown"],
];

describe("rateLimitKeyForIp", () => {
  it.each(vectors)("%j -> %s", (input, key) => {
    expect(rateLimitKeyForIp(input)).toBe(key);
  });

  it("puts every address of one /64 in one bucket, so rotating addresses inside it gains nothing", () => {
    const keys = new Set(Array.from({ length: 50 }, (_, i) => rateLimitKeyForIp(`2001:db8:0:1::${(i + 1).toString(16)}`)));
    expect([...keys]).toEqual(["2001:db8:0:1::/64"]);
  });
});
