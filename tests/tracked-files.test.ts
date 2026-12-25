import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("tracks no file that .gitignore excludes", () => {
  const tracked = execFileSync(
    "git",
    ["ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore"],
    { encoding: "utf8" },
  );
  expect(tracked.split("\n").filter(Boolean)).toEqual([]);
});
