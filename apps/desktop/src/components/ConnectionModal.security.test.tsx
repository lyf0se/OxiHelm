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

const CA_PEM = "-----BEGIN CERTIFICATE-----\nCA-ROOT-DATA\n-----END CERTIFICATE-----";
const CERT_PEM = "-----BEGIN CERTIFICATE-----\nCLIENT-CERT-DATA\n-----END CERTIFICATE-----";
const KEY_PEM = "DUMMY-PKCS8-KEY-FOR-TEST";

describe("P0-6 SSL PEM 驱动能力清单：不支持引擎不展示静默忽略字段", () => {
  it("MongoDB 现已接线自定义 CA 与 mTLS：展示全部 PEM 输入框并随保存载荷提交", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ConnectionModal
        initial={{
          id: "mongo-1",
          name: "文档库",
          kind: "mongodb",
          env: "dev",
          host: "127.0.0.1",
          port: 27017,
          username: null,
          database: "app",
          color: "#13AA52",
          notes: null,
          hasSecret: true,
          sslMode: "verify_ca",
          sslCaPem: CA_PEM,
          sslCertPem: CERT_PEM,
          createdAt: "2026-12-30T00:00:00Z",
          updatedAt: "2026-12-30T00:00:00Z",
        }}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    expect(screen.getByLabelText("CA 证书")).toHaveValue(CA_PEM);
    expect(screen.getByLabelText("客户端证书")).toHaveValue(CERT_PEM);
    const keyInput = screen.getByLabelText("客户端私钥") as HTMLInputElement;
    expect(keyInput).toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();

    fireEvent.change(keyInput, { target: { value: KEY_PEM } });
    fireEvent.click(screen.getByRole("button", { name: "加密保存连接" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "mongo-1",
          sslCaPem: CA_PEM,
          sslCertPem: CERT_PEM,
          sslKeyPem: KEY_PEM,
        }),
      );
    });
  });

  it("MySQL 补齐 mTLS 后展示 CA + 客户端证书/私钥全部字段并随保存提交", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ConnectionModal
        initial={{
          id: "mysql-ca",
          name: "MySQL 自签库",
          kind: "mysql",
          env: "dev",
          host: "127.0.0.1",
          port: 3306,
          username: "root",
          database: "app",
          color: "#00618A",
          notes: null,
          hasSecret: true,
          sslMode: "verify_ca",
          sslCaPem: CA_PEM,
          sslCertPem: CERT_PEM,
          createdAt: "2026-12-30T00:00:00Z",
          updatedAt: "2026-12-30T00:00:00Z",
        }}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    expect(screen.getByLabelText("CA 证书")).toHaveValue(CA_PEM);
    expect(screen.getByLabelText("客户端证书")).toHaveValue(CERT_PEM);
    const keyInput = screen.getByLabelText("客户端私钥");
    expect(keyInput).toHaveAttribute(
      "placeholder",
      expect.stringContaining("MySQL / MariaDB"),
    );
    fireEvent.change(keyInput, { target: { value: KEY_PEM } });
    expect(screen.queryByRole("note")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "加密保存连接" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "mysql-ca",
          sslCaPem: CA_PEM,
          sslCertPem: CERT_PEM,
          sslKeyPem: KEY_PEM,
        }),
      );
    });
  });

  it("ClickHouse 补齐接线后展示 CA + 客户端证书/私钥全部字段", () => {
    render(
      <ConnectionModal
        initial={{
          id: "ch-1",
          name: "分析库",
          kind: "clickhouse",
          env: "dev",
          host: "127.0.0.1",
          port: 8443,
          username: "default",
          database: "default",
          color: "#D97706",
          notes: null,
          hasSecret: true,
          sslMode: "verify_ca",
          createdAt: "2026-12-30T00:00:00Z",
          updatedAt: "2026-12-30T00:00:00Z",
        }}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("CA 证书")).toBeInTheDocument();
    expect(screen.getByLabelText("客户端证书")).toBeInTheDocument();
    expect(screen.getByLabelText("客户端私钥")).toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });
});

describe("P0-5 / P0-6 只读连接与自定义 SSL PEM 配置", () => {
  it("真实编辑流程：后端不返回私钥（输入为空提示留存），填写新私钥可替换且不打印日志", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const onSave = vi.fn().mockResolvedValue(undefined);

    try {
      render(
        <ConnectionModal
          initial={{
            id: "pg-prod-ro",
            name: "生产分析库",
            kind: "postgres",
            env: "prod",
            host: "10.20.0.8",
            port: 5432,
            username: "analyst",
            database: "analytics",
            color: "#336791",
            notes: null,
            hasSecret: true,
            readOnly: true,
            sslMode: "verify_ca",
            sslCaPem: CA_PEM,
            sslCertPem: CERT_PEM,
            // 后端 ConnectionSummary 跳过私钥序列化：真实编辑页拿不到 sslKeyPem
            createdAt: "2026-12-30T00:00:00Z",
            updatedAt: "2026-12-30T00:00:00Z",
          }}
          onClose={vi.fn()}
          onSave={onSave}
        />,
      );

      const readOnlyToggle = screen.getByLabelText("只读连接") as HTMLInputElement;
      expect(readOnlyToggle.checked).toBe(true);
      expect(screen.getByText("开启后服务端强制禁止写入与 DDL，保护生产/分析库")).toBeInTheDocument();
      expect(screen.getByLabelText("CA 证书")).toHaveValue(CA_PEM);
      expect(screen.getByLabelText("客户端证书")).toHaveValue(CERT_PEM);
      const keyInput = screen.getByLabelText("客户端私钥") as HTMLInputElement;
      expect(keyInput).toHaveAttribute("type", "password");
      expect(keyInput).toHaveValue("");
      expect(keyInput.placeholder).toContain("留空保留已保存私钥");
      expect(screen.getByLabelText("清除已保存的客户端私钥")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "显示客户端私钥" }));
      expect(keyInput).toHaveAttribute("type", "text");
      fireEvent.click(screen.getByRole("button", { name: "隐藏客户端私钥" }));
      expect(keyInput).toHaveAttribute("type", "password");

      // 填写新私钥 → 保存载荷提交新私钥替换
      fireEvent.change(keyInput, { target: { value: KEY_PEM } });
      fireEvent.click(screen.getByRole("button", { name: "加密保存连接" }));

      await waitFor(() => {
        expect(onSave).toHaveBeenCalledWith(
          expect.objectContaining({
            id: "pg-prod-ro",
            readOnly: true,
            sslMode: "verify_ca",
            sslCaPem: CA_PEM,
            sslCertPem: CERT_PEM,
            sslKeyPem: KEY_PEM,
          }),
        );
      });
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(KEY_PEM);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("编辑已有 PostgreSQL 连接可显式勾选清除已保存私钥并提交空串清除信号", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ConnectionModal
        initial={{
          id: "pg-clear-key",
          name: "待清除私钥库",
          kind: "postgres",
          env: "dev",
          host: "127.0.0.1",
          port: 5432,
          username: "postgres",
          database: "app",
          color: "#336791",
          notes: null,
          hasSecret: true,
          sslMode: "verify_ca",
          sslCaPem: CA_PEM,
          sslCertPem: CERT_PEM,
          createdAt: "2026-12-30T00:00:00Z",
          updatedAt: "2026-12-30T00:00:00Z",
        }}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );
    const clearBox = screen.getByLabelText("清除已保存的客户端私钥") as HTMLInputElement;
    expect(clearBox.checked).toBe(false);
    fireEvent.click(clearBox);
    expect(screen.getByLabelText("客户端私钥")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "加密保存连接" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "pg-clear-key",
          sslKeyPem: "",
        }),
      );
    });
  });

  it("编辑 MySQL 连接勾选清除已保存客户端私钥时显式提交空串", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ConnectionModal
        initial={{
          id: "mysql-clear",
          name: "旧版 MySQL",
          kind: "mysql",
          env: "dev",
          host: "127.0.0.1",
          port: 3306,
          username: "root",
          database: "app",
          color: "#00618A",
          notes: null,
          hasSecret: true,
          sslMode: "verify_ca",
          sslCaPem: CA_PEM,
          createdAt: "2026-12-30T00:00:00Z",
          updatedAt: "2026-12-30T00:00:00Z",
        }}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );
    // MySQL 现已支持 mTLS：编辑态展示客户端私钥与「清除已保存的客户端私钥」入口
    expect(screen.getByLabelText("客户端私钥")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("清除已保存的客户端私钥"));
    fireEvent.click(screen.getByRole("button", { name: "加密保存连接" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "mysql-clear",
          sslKeyPem: "",
        }),
      );
    });
  });

  it("新建连接时可开启只读开关并填写 3 个 PEM 字段随保存提交", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <ConnectionModal
        defaultKind="postgres"
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "下一步" }));

    const readOnlyToggle = screen.getByLabelText("只读连接") as HTMLInputElement;
    expect(readOnlyToggle.checked).toBe(false);
    expect(screen.getByLabelText("CA 证书")).toHaveValue("");
    expect(screen.getByLabelText("客户端证书")).toHaveValue("");
    expect(screen.getByLabelText("客户端私钥")).toHaveValue("");

    fireEvent.click(readOnlyToggle);
    fireEvent.change(screen.getByLabelText("CA 证书"), { target: { value: CA_PEM } });
    fireEvent.change(screen.getByLabelText("客户端证书"), { target: { value: CERT_PEM } });
    fireEvent.change(screen.getByLabelText("客户端私钥"), { target: { value: KEY_PEM } });
    fireEvent.change(screen.getByPlaceholderText("例如：本地测试 MySQL / 线上香港节点"), {
      target: { value: "只读分析库" },
    });
    fireEvent.click(screen.getByRole("button", { name: "加密保存连接" }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "只读分析库",
          kind: "postgres",
          readOnly: true,
          sslCaPem: CA_PEM,
          sslCertPem: CERT_PEM,
          sslKeyPem: KEY_PEM,
        }),
      );
    });
  });
});
