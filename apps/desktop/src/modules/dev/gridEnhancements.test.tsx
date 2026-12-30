import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TableVisualFilterBar } from "./TableVisualFilterBar";
import { CellInspectorDrawer } from "./CellInspectorDrawer";
import type { VisualFilterCombinator, VisualFilterRule } from "./gridFormatters";

function VisualFilterHarness({
  onApplyWhere,
}: {
  onApplyWhere: (whereClause: string) => void;
}) {
  const [rules, setRules] = useState<VisualFilterRule[]>([
    { id: "r1", column: "status", operator: "eq", value: "active", enabled: true },
  ]);
  const [comb, setComb] = useState<VisualFilterCombinator>("AND");
  return (
    <TableVisualFilterBar
      kind="mysql"
      columns={["id", "status", "email"]}
      colMetaMap={new Map()}
      rules={rules}
      combinator={comb}
      loading={false}
      onChangeRules={setRules}
      onChangeCombinator={setComb}
      onApplyWhere={onApplyWhere}
      onClose={vi.fn()}
    />
  );
}

describe("M1.1 数据网格增强组件交互", () => {
  it("TableVisualFilterBar 支持组合规则并一键应用到服务端 WHERE 查询", () => {
    const onApplyWhere = vi.fn();
    render(<VisualFilterHarness onApplyWhere={onApplyWhere} />);
    fireEvent.click(screen.getByRole("button", { name: /添加条件/ }));
    fireEvent.change(screen.getByLabelText("条件 2 字段"), { target: { value: "email" } });
    fireEvent.change(screen.getByLabelText("条件 2 运算符"), { target: { value: "contains" } });
    fireEvent.change(screen.getByLabelText("条件 2 值"), { target: { value: "oxihelm" } });
    fireEvent.click(screen.getByRole("button", { name: /应用到查询/ }));

    expect(onApplyWhere).toHaveBeenCalledWith(
      "`status` = 'active' AND `email` LIKE '%oxihelm%'",
    );
  });

  it("CellInspectorDrawer 支持格式化 JSON 并暂存修改至行内草稿", () => {
    const onStageEdit = vi.fn();
    render(
      <CellInspectorDrawer
        cell={{
          tabId: "t-1",
          rowIndex: 0,
          colIndex: 2,
          colName: "payload",
          originalRaw: '{"a":1}',
          currentValue: '{"a":1}',
          currentIsNull: false,
          meta: {
            name: "payload",
            dataType: "json",
            nullable: true,
            isPrimaryKey: false,
            defaultValue: null,
            extra: null,
            comment: "扩展配置",
          },
        }}
        isView={false}
        onClose={vi.fn()}
        onCopyText={vi.fn().mockResolvedValue(undefined)}
        onStageEdit={onStageEdit}
      />,
    );

    expect(screen.getByText("注释：扩展配置")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /格式化 JSON/ }));
    const textarea = screen.getByLabelText("单元格详情内容") as HTMLTextAreaElement;
    expect(textarea.value).toBe('{\n  "a": 1\n}');

    fireEvent.click(screen.getByRole("button", { name: /暂存修改/ }));
    expect(onStageEdit).toHaveBeenCalledWith(
      "t-1",
      0,
      "payload",
      '{"a":1}',
      '{\n  "a": 1\n}',
      false,
    );
  });
});
