// deploy.config.json is what the orchestrator installs with kit's deploy-launchd: keep it valid.
import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { serviceSpecOf, validateConfig } from "@treycausey/kit/deploy";
import { renderPlist } from "@treycausey/kit/launchd";
import { SHELF_DIR } from "./helpers.ts";

test("deploy.config.json validates, runs under varlock, and gives launchd a HOME", async () => {
  const config = validateConfig(await Bun.file(join(SHELF_DIR, "deploy.config.json")).json());
  expect(config.label).toBe("com.treycausey.airship-shelf");
  const spec = serviceSpecOf(config, SHELF_DIR);
  expect(spec.workingDirectory).toBe(SHELF_DIR);
  const plist = renderPlist(spec);
  // launchd daemons get no HOME unless the plist sets it.
  expect(plist).toMatch(new RegExp(`<key>HOME</key>\\s*<string>${homedir()}</string>`));
  expect(plist).toContain("<string>run</string>");
  expect(plist).toMatch(/varlock<\/string>\s*<string>run<\/string>\s*<string>--<\/string>/);
  expect(plist).toContain(`<string>${homedir()}/.bun/bin/bun</string>`);
});
