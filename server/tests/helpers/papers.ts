import { readFileSync } from "node:fs";
import type { PaperV2 } from "../../src/questions/model.js";

/** contracts/v1/examples/paper__all-types.json: a v2 paper with every question type and paper rule. */
export const ALL_TYPES: PaperV2 = JSON.parse(readFileSync(new URL("../../../contracts/v1/examples/paper__all-types.json", import.meta.url), "utf8"));
