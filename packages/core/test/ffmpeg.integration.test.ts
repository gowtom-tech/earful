/**
 * Real videos, made and played by ffmpeg (a pinned image, run with Docker like the other adapter
 * services): a QuickTime .mov and an MP4 must pass the sanitizer, and after a GPS metadata track is
 * added and zeroed, ffmpeg must decode exactly the same audio and video as from the original.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/rules.js";
import { sanitizeStructure } from "../src/sanitize.js";

const IMAGE = "linuxserver/ffmpeg:7.1.1";
let dir = "";

const user = () => {
  const { uid, gid } = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
  return `${uid}:${gid}`;
};
/** Runs ffmpeg in the container with `dir` mounted at /w; returns stdout. */
const ffmpeg = (...args: string[]) =>
  execFileSync(
    "docker",
    ["run", "--rm", "--user", user(), "--entrypoint", "/usr/local/bin/ffmpeg", "-v", `${dir}:/w`, IMAGE, "-v", "error", ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
/** The MD5 of every decoded audio and video frame: equal when two files play the same. */
const decodedMd5 = (name: string) => ffmpeg("-i", `/w/${name}`, "-map", "0:v", "-map", "0:a?", "-f", "md5", "-").trim();

const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const box = (type: string, ...payload: number[][]) => {
  const body = payload.flat();
  return [...be32(body.length + 8), ...ascii(type), ...body];
};
const full = (type: string, ...payload: number[][]) => box(type, [0, 0, 0, 0], ...payload);

/**
 * Adds an iPhone-style mebx GPS track whose one sample lives in a new mdat at the end of the file.
 * ffmpeg writes moov after mdat, so growing moov moves no existing sample.
 */
function withGpsTrack(file: Buffer): { bytes: Buffer; gps: string } {
  const gps = "+53.3498-006.2603+010.000/GPS-FROM-THE-PHONE";
  let moov = -1;
  for (let p = 0; p + 8 <= file.length; p += file.readUInt32BE(p)) if (file.toString("latin1", p + 4, p + 8) === "moov") moov = p;
  if (moov < 0 || moov + file.readUInt32BE(moov) !== file.length) throw new Error("expected moov last");
  const mdatData = file.length + 0; // the new mdat goes after moov; fixed up below
  const trak = (sampleAt: number) =>
    box(
      "trak",
      full("tkhd", new Array(80).fill(0)),
      box(
        "mdia",
        full("mdhd", [0, 0, 0, 0, 0, 0, 0, 0, ...be32(600), ...be32(600), 0, 0, 0, 0]),
        full("hdlr", ascii("mhlr"), ascii("meta"), new Array(12).fill(0), [0]),
        box(
          "minf",
          full("nmhd"),
          full("hdlr", ascii("dhlr"), ascii("url "), new Array(12).fill(0), [0]),
          box(
            "dinf",
            full(
              "dref",
              be32(1),
              full("url ", []).map((v, i) => (i === 11 ? 1 : v)),
            ),
          ),
          box(
            "stbl",
            full(
              "stsd",
              be32(1),
              box(
                "mebx",
                [0, 0, 0, 0, 0, 0, 0, 1],
                box("keys", full("mdta", be32(1), box("keyd", ascii("mdtacom.apple.quicktime.location.ISO6709")))),
              ),
            ),
            full("stts", be32(1), be32(1), be32(600)),
            full("stsc", be32(1), be32(1), be32(1), be32(1)),
            full("stsz", be32(0), be32(1), be32(gps.length)),
            full("stco", be32(1), be32(sampleAt)),
          ),
        ),
      ),
    );
  const size = trak(0).length;
  const sampleAt = mdatData + size + 8; // after the grown moov and the new mdat's header
  const newMoov = Buffer.concat([file.subarray(moov, file.length), Buffer.from(trak(sampleAt))]);
  newMoov.writeUInt32BE(newMoov.length, 0);
  const mdat = Buffer.from(box("mdat", ascii(gps)));
  return { bytes: Buffer.concat([file.subarray(0, moov), newMoov, mdat]), gps };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "earful-ffmpeg-"));
  const source = ["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1"];
  ffmpeg(...source, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-f", "mov", "/w/camera.mov");
  ffmpeg(...source, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-f", "mp4", "/w/camera.mp4");
}, 120_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("real videos made by ffmpeg", () => {
  it.each(["camera.mov", "camera.mp4"])(
    "%s passes unchanged in what it plays",
    (name) => {
      const original = readFileSync(join(dir, name));
      const result = sanitizeStructure("mp4", original, DEFAULT_LIMITS);
      expect(result.ok ? "ok" : result.error).toBe("ok");
      if (!result.ok) return;
      writeFileSync(join(dir, `clean-${name}`), result.bytes);
      expect(decodedMd5(`clean-${name}`)).toBe(decodedMd5(name));
    },
    120_000,
  );

  it.each(["camera.mov", "camera.mp4"])(
    "%s with a GPS track: the GPS is zeroed and the video still plays the same",
    (name) => {
      const { bytes, gps } = withGpsTrack(readFileSync(join(dir, name)));
      writeFileSync(join(dir, `gps-${name}`), bytes);
      expect(decodedMd5(`gps-${name}`)).toBe(decodedMd5(name)); // ffmpeg reads the doctored file
      const result = sanitizeStructure("mp4", bytes, DEFAULT_LIMITS);
      expect(result.ok ? "ok" : result.error).toBe("ok");
      if (!result.ok) return;
      expect(Buffer.from(result.bytes).toString("latin1")).not.toContain(gps);
      writeFileSync(join(dir, `clean-gps-${name}`), result.bytes);
      expect(decodedMd5(`clean-gps-${name}`)).toBe(decodedMd5(name));
    },
    120_000,
  );
});
