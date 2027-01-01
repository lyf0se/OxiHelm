import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TableDesignerIndexesTab } from "./TableDesignerIndexesTab";
import type { DesignerIndexDraft } from "./ddlBuilder";

function Harness({ onUpdate }: { onUpdate: (id: string, patch: Partial<DesignerIndexDraft>) => void }) {
  const [index, setIndex] = useState<DesignerIndexDraft>({
    id: "i1",
    name: "idx_orders",
    columns: ["status"],
    isUnique: false,
    includeColumns: [],
    filter: "",
  });
  return (
    <TableDesignerIndexesTab
      dialect="postgres"
      indexes={[index]}
      activeColNames={["id", "status", "tenant_id"]}
      onUpdate={(id, patch) => {
        onUpdate(id, patch);
        setIndex((prev) => ({ ...prev, ...patch }));
      }}
      onRemoveOrToggle={vi.fn()}
    />
  );
}

describe("表设计器索引页签 INCLUDE 包含列输入", () => {
  it("输入逗号与中间空格时不被受控值回写清掉，同时解析为列数组", () => {
    const onUpdate = vi.fn();
    render(<Harness onUpdate={onUpdate} />);
    const input = screen.getByLabelText("索引 1 INCLUDE 包含列") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "tenant_id, " } });
    expect(input.value).toBe("tenant_id, ");
    expect(onUpdate).toHaveBeenLastCalledWith("i1", { includeColumns: ["tenant_id"] });

    fireEvent.change(input, { target: { value: "tenant_id, created_at" } });
    expect(input.value).toBe("tenant_id, created_at");
    expect(onUpdate).toHaveBeenLastCalledWith("i1", {
      includeColumns: ["tenant_id", "created_at"],
    });
  });
});
