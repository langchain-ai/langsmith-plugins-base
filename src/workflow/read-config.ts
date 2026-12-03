import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const CONFIG = process.env.CONFIG as string;
const GITHUB_OUTPUT = process.env.GITHUB_OUTPUT as string;

const config = JSON.parse(readFileSync(CONFIG, "utf8"));
const targets = config.publishedTargets ?? { darwin: ["arm64", "x64"] };
const { linux, ...macOS } = targets;
if (
  JSON.stringify(macOS) !== JSON.stringify({ darwin: ["arm64", "x64"] }) ||
  (linux !== undefined && JSON.stringify(linux) !== JSON.stringify(["x64"]))
) {
  console.error(
    `This workflow builds macOS arm64 and x64, plus Linux x64 when asked. ${CONFIG} asks for ${JSON.stringify(targets)}.`,
  );
  process.exit(1);
}
const executable = config.executableName;
const directory = join(dirname(CONFIG), config.build.outputDirectory);
appendFileSync(
  GITHUB_OUTPUT,
  [
    `executable=${executable}`,
    `output-directory=${directory}`,
    `host-binary=${directory}/${executable}`,
    `cross-binary=${directory}/darwin-x64/${executable}`,
    `linux=${linux !== undefined}`,
    "",
  ].join("\n"),
);
