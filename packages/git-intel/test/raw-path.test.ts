import { describe, expect, it } from "vitest";
import {
  decodeRawPathBase64,
  encodeRawPath,
  rawPathDisplay,
  rawPathFromBase64,
  rawPathFromBytes,
  validatePathspec,
} from "@changeimpact/git-intel";

describe("ADR-027 RawPath encoding", () => {
  it("keeps ordinary paths unchanged", () => {
    expect(rawPathDisplay(Buffer.from("src/index.ts"))).toBe("src/index.ts");
    expect(encodeRawPath(Buffer.from("src/index.ts")).display).toBe("src/index.ts");
  });

  it("escapes spaces, quotes, leading dashes and control characters", () => {
    expect(encodeRawPath(Buffer.from("a b.ts")).display).toBe("a b.ts");
    expect(encodeRawPath(Buffer.from('a"b.ts')).display).toBe('a"b.ts');
    expect(encodeRawPath(Buffer.from("-danger.ts")).display).toBe("-danger.ts");
    expect(encodeRawPath(Buffer.from("a\nb")).display).toBe("a\\nb");
    expect(encodeRawPath(Buffer.from("a\rb")).display).toBe("a\\rb");
    expect(encodeRawPath(Buffer.from("a\tb")).display).toBe("a\\tb");
    expect(encodeRawPath(Buffer.from([0x01])).display).toBe("\\u0001");
  });

  it("escapes invalid UTF-8 bytes and C1 controls", () => {
    expect(encodeRawPath(Buffer.from([0xff])).display).toBe("\\xff");
    expect(encodeRawPath(Buffer.from([0x80])).display).toBe("\\x80");
    expect(encodeRawPath(Buffer.from([0xc2, 0x85])).display).toBe("\\u0085");
    expect(encodeRawPath(Buffer.from("é.ts", "utf8")).display).toBe("é.ts");
  });

  it("is injective for the literal-backslash collision case", () => {
    const literalEscape = encodeRawPath(Buffer.from("\\x41"));
    const realByte = encodeRawPath(Buffer.from([0x41]));
    expect(literalEscape.display).toBe("\\\\x41");
    expect(realByte.display).toBe("A");
    expect(literalEscape.display).not.toBe(realByte.display);
    expect(literalEscape.rawDigest).not.toBe(realByte.rawDigest);
  });

  it("provides stable authoritative byte identity", () => {
    const first = encodeRawPath(Buffer.from("weird\nname.ts"));
    const second = encodeRawPath(Buffer.from("weird\nname.ts"));
    expect(first).toEqual(second);
    expect(decodeRawPathBase64(first.rawBase64)).toEqual(Buffer.from("weird\nname.ts"));
    expect(rawPathFromBase64(first.rawBase64)).toEqual(first);
    expect(() => decodeRawPathBase64("not-base64!")).toThrow();
    expect(() => decodeRawPathBase64("QQ==")).not.toThrow();
  });

  it("rejects NUL bytes, absolute paths, traversal and over-long paths", () => {
    expect(() => encodeRawPath(Buffer.from([0x61, 0x00, 0x62]))).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
    expect(() => encodeRawPath(Buffer.from("/etc/passwd"))).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
    expect(() => encodeRawPath(Buffer.from("../escape"))).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
    expect(() => encodeRawPath(Buffer.alloc(5_000, 0x61))).toThrow(
      expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }),
    );
    expect(() => encodeRawPath(Buffer.alloc(5_000, 0x61), 8_193)).toThrow();
  });

  it("represents POSIX Git path bytes losslessly, including leading backslashes", () => {
    // A Git path may legitimately begin with two literal backslashes. RawPath
    // must not interpret that as a Windows UNC prefix.
    const twoLeading = encodeRawPath(Buffer.from("\\\\server\\share\\file.ts"));
    expect(decodeRawPathBase64(twoLeading.rawBase64).toString("utf8")).toBe(
      "\\\\server\\share\\file.ts",
    );
    expect(twoLeading.display).toBe(
      `${"\\".repeat(4)}server${"\\".repeat(2)}share${"\\".repeat(2)}file.ts`,
    );

    // A device-looking name is an ordinary POSIX filename.
    const deviceLike = encodeRawPath(Buffer.from("CON"));
    expect(deviceLike.display).toBe("CON");
    expect(decodeRawPathBase64(deviceLike.rawBase64).toString("utf8")).toBe("CON");

    // Interior and single-leading backslashes remain representable.
    for (const name of ["dir\\sub\\file.ts", "\\leading.ts", "\\\\?\\C:\\x"]) {
      const rawPath = encodeRawPath(Buffer.from(name));
      expect(decodeRawPathBase64(rawPath.rawBase64).toString("utf8")).toBe(name);
    }

    // Filesystem/pathspec validation still rejects these forms at its boundary.
    expect(() => validatePathspec("\\\\server\\share\\file.ts", 4096)).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
    expect(() => validatePathspec("\\\\.\\device", 4096)).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
    if (process.platform === "win32") {
      expect(() => validatePathspec("CON", 4096)).toThrow(
        expect.objectContaining({ code: "E_PATH_ESCAPE" }),
      );
    }
  });

  describe("rawPathFromBytes (Layer 2 identity only)", () => {
    it("preserves all structurally valid Git pathname bytes", () => {
      for (const bytes of [
        Buffer.from("src/index.ts"),
        Buffer.from([0xff, 0x2e, 0x62, 0x69, 0x6e]),
        Buffer.from("back\\slash.ts"),
        Buffer.from("a\nb\tc"),
        Buffer.from("CON.txt"),
        Buffer.from("C:\\drive-looking.txt"),
        Buffer.from("\\\\unc\\share"),
        Buffer.from("../traversal-looking"),
        Buffer.from("/absolute-looking"),
      ]) {
        const identity = rawPathFromBytes(bytes);
        expect(decodeRawPathBase64(identity.rawBase64)).toEqual(bytes);
        expect(identity.display).toBe(rawPathDisplay(bytes));
      }
    });

    it("rejects empty input, NUL bytes and length overflow", () => {
      expect(() => rawPathFromBytes(Buffer.alloc(0))).toThrow(
        expect.objectContaining({ code: "E_PATH_ESCAPE" }),
      );
      expect(() => rawPathFromBytes(Buffer.from([0x61, 0x00, 0x62]))).toThrow(
        expect.objectContaining({ code: "E_PATH_ESCAPE" }),
      );
      expect(() => rawPathFromBytes(Buffer.alloc(10, 0x61), 9)).toThrow(
        expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }),
      );
      expect(() => rawPathFromBytes(Buffer.alloc(9, 0x61), 9)).not.toThrow();
    });

    it("keeps injectivity for the literal escape collision", () => {
      const literal = rawPathFromBytes(Buffer.from("\\x41"));
      const byte = rawPathFromBytes(Buffer.from([0x41]));
      expect(literal.display).not.toBe(byte.display);
      expect(literal.rawDigest).not.toBe(byte.rawDigest);
    });
  });
});
