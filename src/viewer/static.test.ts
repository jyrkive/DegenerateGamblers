import { describe, expect, it } from "vitest";
import { assetRelativePath, contentTypeOf } from "./static.js";

describe("assetRelativePath", () => {
  it("maps a request under /assets/ to a path inside the assets folder", () => {
    expect(assetRelativePath("/assets/viewer/web/app.js")).toBe("viewer/web/app.js");
    expect(assetRelativePath("/assets/viewer/web/styles.css")).toBe("viewer/web/styles.css");
  });

  it("rejects a parent-folder segment, raw or percent-encoded", () => {
    expect(assetRelativePath("/assets/../index.html")).toBeNull();
    expect(assetRelativePath("/assets/viewer/../../index.html")).toBeNull();
    expect(assetRelativePath("/assets/%2e%2e/index.html")).toBeNull();
    expect(assetRelativePath("/assets/%2E%2E/index.html")).toBeNull();
    expect(assetRelativePath("/assets/..%2findex.html")).toBeNull();
    expect(assetRelativePath("/assets/..%5cindex.html")).toBeNull();
  });

  it("rejects backslashes, NUL bytes, absolute paths and bad escapes", () => {
    expect(assetRelativePath("/assets/..\\index.html")).toBeNull();
    expect(assetRelativePath("/assets/a%5C..%5Cb")).toBeNull();
    expect(assetRelativePath("/assets/a%00b.js")).toBeNull();
    expect(assetRelativePath("/assets//etc/passwd")).toBeNull();
    expect(assetRelativePath("/assets/%E0%A4%A.js")).toBeNull();
  });

  it("rejects paths that are not under /assets/ or name nothing", () => {
    expect(assetRelativePath("/index.html")).toBeNull();
    expect(assetRelativePath("/assets/")).toBeNull();
    expect(assetRelativePath("/assets/.")).toBeNull();
  });
});

describe("contentTypeOf", () => {
  it("names the types the page needs, by extension and regardless of case", () => {
    expect(contentTypeOf("index.html")).toBe("text/html; charset=utf-8");
    expect(contentTypeOf("app.js")).toBe("text/javascript; charset=utf-8");
    expect(contentTypeOf("styles.CSS")).toBe("text/css; charset=utf-8");
    expect(contentTypeOf("0.png")).toBe("image/png");
  });

  it("serves unknown and extensionless names as bytes", () => {
    expect(contentTypeOf("archive.bin")).toBe("application/octet-stream");
    expect(contentTypeOf("README")).toBe("application/octet-stream");
  });
});
