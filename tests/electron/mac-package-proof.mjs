import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readSync, readlinkSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const [appPath, architecture, previousDigest] = process.argv.slice(2);
assert.ok(process.platform === "darwin" && appPath?.endsWith(".app") && ["arm64", "x64"].includes(architecture),
  "Usage: node tests/electron/mac-package-proof.mjs /path/to/Relay.app arm64|x64 [previous-bundle-digest]");
const app = realpathSync(appPath);
const resources = join(app, "Contents", "Resources");
const runtime = join(resources, "relay");

function bundleDigest() {
  const buffer = Buffer.alloc(256 * 1024);
  const hash = createHash("sha256");
  function visit(file) {
    const path = join(app, file);
    const info = lstatSync(path, { bigint: true });
    hash.update(JSON.stringify([file, String(info.mode), String(info.size), String(info.mtimeNs), String(info.ctimeNs)]));
    if (info.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(file, name));
    } else if (info.isSymbolicLink()) {
      hash.update(readlinkSync(path));
    } else {
      assert.ok(info.isFile(), `Unexpected bundle entry: ${file}`);
      const contents = createHash("sha256");
      let bytes = 0;
      const fd = openSync(path, "r");
      try {
        for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
          contents.update(buffer.subarray(0, count));
          bytes += count;
        }
      } finally {
        closeSync(fd);
      }
      assert.equal(BigInt(bytes), info.size, `Incomplete bundle read: ${file}`);
      hash.update(contents.digest());
    }
  }
  visit("");
  return hash.digest("hex");
}

const before = bundleDigest();
if (previousDigest !== undefined) assert.equal(before, previousDigest, "The app bundle changed during the runtime session");
execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
const signature = spawnSync("codesign", ["-d", "--verbose=4", app], { encoding: "utf8" });
assert.equal(signature.status, 0, signature.stderr);
assert.match(signature.stderr, /^Signature=adhoc$/mu);
assert.equal(existsSync(join(resources, "app.asar.unpacked")), false, "Only the JavaScript shell belongs in the Electron archive");

const electron = join(app, "Contents", "MacOS", "Relay");
assert.equal(execFileSync("lipo", ["-archs", electron], { encoding: "utf8" }).trim(), architecture === "x64" ? "x86_64" : "arm64");
process.stdout.write("Ad-hoc signature and shell architecture verified\n");
const env = { ...process.env };
delete env.NODE_OPTIONS;
delete env.NODE_COMPILE_CACHE;
const probe = `
  import assert from "node:assert/strict";
  import { randomUUID } from "node:crypto";
  import { readFileSync, realpathSync } from "node:fs";
  import { join } from "node:path";
  assert.equal(process.arch, ${JSON.stringify(architecture)});
  assert.match(process.version, /^v26\\./u);
  const generation = readFileSync("dist/backend/current", "utf8").trim();
  assert.match(generation, /^[a-f0-9]{64}$/u);
  await import("./dist/backend/" + generation + "/relay-backend.js");
  process.stdout.write("Packaged Node " + process.version + " " + process.arch + " loaded the backend\\n");

  const { Entry } = await import("@napi-rs/keyring");
  assert.equal(new Entry("relay-package-proof", randomUUID()).getPassword(), null);
  process.stdout.write("Keychain read succeeded\\n");

  const { default: koffi } = await import("koffi");
  const libc = koffi.load("/usr/lib/libSystem.B.dylib");
  try { assert.equal(libc.func("int getpid()")(), process.pid); } finally { libc.unload(); }
  process.stdout.write("Koffi native call succeeded\\n");

  const { PDFDocument } = await import("@cantoo/pdf-lib");
  const { pdf } = await import("pdf-to-img");
  const document = await PDFDocument.create();
  document.addPage([72, 72]);
  const pages = await pdf(Buffer.from(await document.save()));
  try {
    const png = await pages.getPage(1);
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.equal(png.readUInt32BE(16), 72);
    assert.equal(png.readUInt32BE(20), 72);
  } finally { await pages.destroy(); }
  process.stdout.write("PDF rasterization succeeded\\n");

  const { chromium } = await import("playwright");
  const manifest = JSON.parse(readFileSync("node_modules/playwright-core/browsers.json", "utf8"));
  const pinned = manifest.browsers.find(browser => browser.name === "chromium");
  assert.ok(pinned?.browserVersion);
  const executable = realpathSync(chromium.executablePath());
  assert.ok(executable.startsWith(join(process.cwd(), "node_modules/playwright-core/.local-browsers/")));
  assert.ok(executable.includes("/chromium-" + pinned.revision + "/"));
  assert.ok(executable.includes("/chrome-mac-" + process.arch + "/"));
  const browser = await chromium.launch({ channel: "chromium", headless: true, args: ["--use-mock-keychain"] });
  try {
    const page = await browser.newPage();
    await page.goto("data:text/html,<title>Relay package proof</title>");
    assert.equal(await page.title(), "Relay package proof");
    assert.equal(browser.version(), pinned.browserVersion);
    process.stdout.write("Packaged Chromium " + browser.version() + " launched\\n");
  } finally { await browser.close(); }
`;
execFileSync(join(resources, "node", "bin", "node"), ["--input-type=module", "-"], {
  cwd: runtime, env, input: probe, stdio: ["pipe", "inherit", "inherit"], timeout: 120_000,
});
assert.equal(bundleDigest(), before, "Native operations changed the app bundle");
process.stdout.write(`${architecture} bundle digest ${before}\n`);
