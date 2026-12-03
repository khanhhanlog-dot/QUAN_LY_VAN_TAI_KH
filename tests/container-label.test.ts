import { describe, expect, it } from "vitest";
import { isContainerLabel } from "@/lib/shipments";

describe("isContainerLabel", () => {
  it("nhận trường Số cont / Số container (cả của đơn)", () => {
    expect(isContainerLabel("Số cont")).toBe(true);
    expect(isContainerLabel("Số container")).toBe(true);
    expect(isContainerLabel("So cont")).toBe(true);
    expect(isContainerLabel("Số cont (đơn)")).toBe(true);
    expect(isContainerLabel("Số cont")).toBe(true); // chữ tổ hợp (NFD)
  });
  it("không nhầm Số lượng cont, Loại cont", () => {
    expect(isContainerLabel("Số lượng cont")).toBe(false);
    expect(isContainerLabel("Loại cont")).toBe(false);
    expect(isContainerLabel("Số continuous")).toBe(false);
  });
});
