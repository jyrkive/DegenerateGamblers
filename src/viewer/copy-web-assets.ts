import { cpSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Copies the static files of the viewer page into dist/viewer-web. tsc has already compiled the page's scripts there.
export function copyWebAssets(root: string): string {
  const webSource = `${root}src/viewer/web`;
  const webOutput = `${root}dist/viewer-web`;
  mkdirSync(`${webOutput}/assets/viewer/web`, { recursive: true });
  cpSync(`${webSource}/index.html`, `${webOutput}/index.html`);
  cpSync(`${webSource}/memories.html`, `${webOutput}/memories.html`);
  cpSync(`${webSource}/memories.css`, `${webOutput}/assets/viewer/web/memories.css`);
  cpSync(`${webSource}/styles.css`,`${webOutput}/assets/viewer/web/styles.css`);
  return webOutput;
}

// This file sits in src/viewer, so two levels up is the repository root.
const output = copyWebAssets(fileURLToPath(new URL("../../", import.meta.url)));
console.log(`viewer page copied to ${output}`);
