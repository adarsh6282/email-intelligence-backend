import assert from "node:assert/strict";

import {
  extractTableUnit,
  isNoteReference,
  isDescriptiveHeader,
  isDescriptivePercentage,
  hasExplicitGBP,
} from "../utils/financial-context-v6";

assert.deepEqual(
  extractTableUnit("£'000²5"),
  {
    currency: "GBP",
    scale: "1000",
    footnote: "25",
  }
);

assert.equal(
  extractTableUnit("In £m")?.scale,
  "1000000"
);

assert.equal(
  extractTableUnit("£bn")?.scale,
  "1000000000"
);

assert.equal(
  extractTableUnit("Revenue was £50m"),
  null
);

assert.equal(
  isNoteReference("Note to the Accounts"),
  true
);

assert.equal(
  isNoteReference("Bank notes"),
  false
);

assert.equal(
  isDescriptiveHeader("Relates to"),
  true
);

assert.equal(
  isDescriptivePercentage("Lower Quartile (25%)"),
  true
);

assert.equal(
  isDescriptivePercentage("Movement (%)"),
  false
);

assert.equal(
  hasExplicitGBP("£39,040"),
  true
);

console.log("All financial V6 context tests passed");