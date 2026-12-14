import { expect, it } from "vite-plus/test";

import { formatMacMemory, formatMacPeriod, formatMacPrice } from "./macFormat";

it("formats the catalog price and period for the confirm dialog", () => {
  expect(formatMacPrice(4800, "usd", "en-US")).toBe("$48.00");
  expect(formatMacPeriod(86_400, "en-US")).toBe("24 hours");
  expect(formatMacPeriod(7 * 86_400, "en-US")).toBe("7 days");
  expect(formatMacPeriod(3600, "en-US")).toBe("1 hour");
  expect(formatMacMemory(16_384)).toBe(16);
});
