import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConnectionModal } from "./ConnectionModal";
import type { ConnectionSummary } from "../types/oxihelm";

const sampleBastion: ConnectionSummary = {
  id: "ssh-bastion-prod",
  name: "生产跳板机",
  kind: "ssh",
  env: "prod",
  host: "10.0.0.10",
  port: 22,
  username: "ops",
  database: null,
  color: "#0F172A",
  notes: null,
  hasSecret: true,
  createdAt: "2026-12-30T00:00:00Z",
  updatedAt: "2026-12-30T00:00:00Z",
};

describe("M1.3 ConnectionModal SSH 跳板机隧道与 SSL 模式配置", () => {
  it("支持为 MySQL 连接选择已有 SSH 跳板机与 SSL 模式并随保存载荷提交", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <ConnectionModal
        initial={{
          id: "mysql-1",
          name: "内网订单库",
          kind: "mysql",
          env: "prod",
          host: "10.10.1.50",
          port: 3306,
          username: "root",
          database: "orders",
          color: "#DC2626",
          notes: null,
          hasSecret: true,
          createdAt: "2026-12-30T00:00:00Z",
          updatedAt: "2026-12-30T00:00:00Z",
        }}
        existingConnections={[sampleBastion]}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    const tunnelSelect = screen.getByLabelText("SSH 跳板机隧道");
    const sslSelect = screen.getByLabelText("SSL / TLS 模式");

    fireEvent.change(tunnelSelect, { target: { value: "ssh-bastion-prod" } });
    fireEvent.change(sslSelect, { target: { value: "required" } });
    fireEvent.click(screen.getByRole("button", { name: "加密保存连接" }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "mysql-1",
          sshTunnelConnectionId: "ssh-bastion-prod",
          sslMode: "required",
        }),
      );
    });
  });
});
