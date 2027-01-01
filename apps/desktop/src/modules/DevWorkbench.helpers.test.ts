import { describe, expect, it } from "vitest";
import {
  buildCmSchema,
  formatCompactServerVersion,
  parseRedisKeyspace,
} from "./DevWorkbench";
import type { DbSchemaTree } from "../types/oxihelm";
import {
  buildBatchRowInsertStatements,
  buildBatchRowUpdateStatements,
  buildRowWhereClause,
  buildTableDeleteSql,
  buildTableInsertSql,
  buildTableUpdateSql,
  columnHasAutoDefault,
  formatRowCellAsSqlLiteral,
  formatSqlInputLiteral,
  formatSqlStringLiteral,
  isBinaryPlaceholder,
  isCellDraftEqual,
  isNumericSqlType,
  rowCellToEditorDraft,
  rowCellToInlineDraft,
} from "./devSqlMutation";
import type { DbColumnMeta, DbTableStructure } from "../types/oxihelm";

describe("P0-7 占位符不得误伤 0x 文本主键的行定位", () => {
  it("文本主键值为 0xDEADBEEF / 0xAB / 0x 时仍优先用主键定位，不回落全列匹配", () => {
    expect(isBinaryPlaceholder("0xDEADBEEF")).toBe(false);
    expect(isBinaryPlaceholder("0xAB")).toBe(false);
    expect(isBinaryPlaceholder("0x")).toBe(false);
    // 带 (N B) 标注的真实二进制占位符仍被识别
    expect(isBinaryPlaceholder("0xDEADBEEF (4 B)")).toBe(true);
    expect(isBinaryPlaceholder("0x (0 B)")).toBe(true);
    const structure: DbTableStructure = {
      database: "app",
      table: "flags",
      columns: [
        { name: "code", dataType: "nvarchar(32)", nullable: false, isPrimaryKey: true },
        { name: "status", dataType: "nvarchar(16)", nullable: false, isPrimaryKey: false },
      ],
      indexes: [],
      foreignKeys: [],
      ddl: null,
    };
    for (const key of ["0xDEADBEEF", "0xAB", "0x"]) {
      const where = buildRowWhereClause(
        "sqlserver",
        ["code", "status"],
        [key, "active"],
        structure,
      );
      expect(where).toEqual({
        clause: `[code] = '${key}'`,
        usedPrimaryKey: true,
        pkColumns: ["code"],
        skippedColumns: [],
      });
      const updateSql = buildTableUpdateSql(
        "sqlserver",
        "app",
        "flags",
        [{ column: "status", value: "done", isNull: false, meta: structure.columns[1] }],
        where!.clause,
        where!.usedPrimaryKey,
      );
      expect(updateSql).toBe(`UPDATE [flags] SET [status] = 'done' WHERE [code] = '${key}';`);
    }
  });
});

describe("DevWorkbench 版本精简与 Redis keyspace 解析", () => {
  it("能够把 PostgreSQL 完整编译横幅与主流数据库版本提炼为短版本徽标", () => {
    expect(
      formatCompactServerVersion(
        "PostgreSQL 18.6 (Debian 18.6-1.pgdg13+2) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit",
      ),
    ).toBe("v18.6");
    expect(formatCompactServerVersion("8.4.3-MySQL")).toBe("v8.4.3");
    expect(formatCompactServerVersion("11.4.2-MariaDB-ubu2404")).toBe("v11.4.2");
    expect(formatCompactServerVersion("8.10.2")).toBe("v8.10.2");
    expect(formatCompactServerVersion("v3.46.1")).toBe("v3.46.1");
    expect(formatCompactServerVersion("")).toBe("");
  });

  it("能够解析 Redis INFO keyspace 各逻辑库键数并忽略注释与空行", () => {
    const raw = [
      "# Keyspace",
      "db0:keys=0,expires=0,avg_ttl=0",
      "db1:keys=42,expires=3,avg_ttl=1200",
      "db7:keys=5,expires=0,avg_ttl=0",
      "",
    ].join("\r\n");
    expect(parseRedisKeyspace(raw)).toEqual({
      0: 0,
      1: 42,
      7: 5,
    });
    expect(parseRedisKeyspace(null)).toEqual({});
    expect(parseRedisKeyspace("# Keyspace\n")).toEqual({});
  });
});

describe("devSqlMutation 多方言表数据增删改 SQL 构造器", () => {
  const mkCol = (overrides: Partial<DbColumnMeta> & { name: string }): DbColumnMeta => ({
    dataType: "varchar(64)",
    nullable: true,
    isPrimaryKey: false,
    defaultValue: null,
    extra: null,
    comment: null,
    ...overrides,
  });

  it("区分 PostgreSQL / SQLite 与 MySQL / MariaDB 的字符串转义规则", () => {
    expect(formatSqlStringLiteral("postgres", "O'Reilly C:\\data")).toBe("'O''Reilly C:\\data'");
    expect(formatSqlStringLiteral("sqlite", "it's \\raw")).toBe("'it''s \\raw'");
    expect(formatSqlStringLiteral("mysql", "O'Reilly C:\\data")).toBe("'O''Reilly C:\\\\data'");
    expect(formatSqlStringLiteral("mariadb", 'a\\"b')).toBe("'a\\\\\"b'");
  });

  it("精准识别数值与布尔类型并保留大整数与 DECIMAL 精度", () => {
    expect(isNumericSqlType("bigint unsigned")).toBe(true);
    expect(isNumericSqlType("DECIMAL(18,4)")).toBe(true);
    expect(isNumericSqlType("double precision")).toBe(true);
    expect(isNumericSqlType("integer[]")).toBe(false);
    expect(isNumericSqlType("interval")).toBe(false);
    expect(isNumericSqlType("uuid")).toBe(false);

    expect(
      formatSqlInputLiteral("postgres", "1864293847261923456", false, mkCol({ name: "id", dataType: "bigint" })),
    ).toBe("1864293847261923456");
    expect(
      formatSqlInputLiteral("mysql", "12345.60", false, mkCol({ name: "amount", dataType: "decimal(10,2)" })),
    ).toBe("12345.60");
    expect(
      formatSqlInputLiteral("postgres", "true", false, mkCol({ name: "enabled", dataType: "boolean" })),
    ).toBe("TRUE");
    expect(
      formatSqlInputLiteral("postgres", "ignored", true, mkCol({ name: "note", dataType: "text" })),
    ).toBe("NULL");
    expect(
      formatRowCellAsSqlLiteral("postgres", { ok: true }, mkCol({ name: "meta", dataType: "jsonb" })),
    ).toBe("'{\"ok\":true}'");
  });

  it("正确识别自增与默认值列并构造 INSERT 语句（含全默认插入）", () => {
    const idMeta = mkCol({ name: "id", dataType: "bigint", isPrimaryKey: true, extra: "auto_increment" });
    const sqlitePk = mkCol({ name: "id", dataType: "INTEGER", isPrimaryKey: true });
    const nameMeta = mkCol({ name: "name", dataType: "varchar(64)", nullable: false });
    const noteMeta = mkCol({ name: "note", dataType: "text", nullable: true });

    expect(columnHasAutoDefault("mysql", idMeta)).toBe(true);
    expect(columnHasAutoDefault("sqlite", sqlitePk)).toBe(true);
    expect(columnHasAutoDefault("postgres", nameMeta)).toBe(false);

    const mysqlInsert = buildTableInsertSql("mysql", "shop", "users", [
      { column: "id", value: "", isNull: false, useDefault: true, meta: idMeta },
      { column: "name", value: "Alice's", isNull: false, useDefault: false, meta: nameMeta },
      { column: "note", value: "", isNull: true, useDefault: false, meta: noteMeta },
    ]);
    expect(mysqlInsert.sql).toBe(
      "INSERT INTO `shop`.`users` (`name`, `note`) VALUES ('Alice''s', NULL);",
    );
    expect(mysqlInsert.includedCount).toBe(2);

    expect(
      buildTableInsertSql("postgres", "app", "audit.logs", [
        { column: "id", value: "", isNull: false, useDefault: true, meta: idMeta },
      ]).sql,
    ).toBe('INSERT INTO "audit"."logs" DEFAULT VALUES;');

    expect(
      buildTableInsertSql("mysql", "shop", "logs", [
        { column: "id", value: "", isNull: false, useDefault: true, meta: idMeta },
      ]).sql,
    ).toBe("INSERT INTO `shop`.`logs` (`id`) VALUES (DEFAULT);");
  });

  it("优先使用单列或联合主键生成 UPDATE / DELETE 的 WHERE 条件", () => {
    const structure: DbTableStructure = {
      database: "app",
      table: "agent_resume_checkpoints",
      columns: [
        mkCol({ name: "tenant_id", dataType: "uuid", isPrimaryKey: true, nullable: false }),
        mkCol({ name: "id", dataType: "uuid", isPrimaryKey: true, nullable: false }),
        mkCol({ name: "status", dataType: "varchar(32)", nullable: false }),
      ],
      ddl: null,
    };

    const where = buildRowWhereClause(
      "postgres",
      ["tenant_id", "id", "status"],
      ["t-1", "u-9", "pending"],
      structure,
    );
    expect(where).toEqual({
      clause: `"tenant_id" = 't-1' AND "id" = 'u-9'`,
      usedPrimaryKey: true,
      pkColumns: ["tenant_id", "id"],
      skippedColumns: [],
    });

    const updateSql = buildTableUpdateSql(
      "postgres",
      "app",
      "agent_resume_checkpoints",
      [{ column: "status", value: "done", isNull: false, meta: structure.columns[2] }],
      where!.clause,
      where!.usedPrimaryKey,
    );
    expect(updateSql).toBe(
      `UPDATE "agent_resume_checkpoints" SET "status" = 'done' WHERE "tenant_id" = 't-1' AND "id" = 'u-9';`,
    );

    const deleteSql = buildTableDeleteSql(
      "postgres",
      "app",
      "agent_resume_checkpoints",
      where!.clause,
      where!.usedPrimaryKey,
    );
    expect(deleteSql).toBe(
      `DELETE FROM "agent_resume_checkpoints" WHERE "tenant_id" = 't-1' AND "id" = 'u-9';`,
    );
  });

  it("无主键表自动回落全列比对、跳过二进制与 PG json，并在 MySQL 附加 LIMIT 1", () => {
    const pgStruct: DbTableStructure = {
      database: "app",
      table: "events",
      columns: [
        mkCol({ name: "kind", dataType: "varchar(32)" }),
        mkCol({ name: "raw_json", dataType: "json" }),
        mkCol({ name: "payload", dataType: "bytea" }),
        mkCol({ name: "note", dataType: "text", nullable: true }),
      ],
      ddl: null,
    };

    const pgWhere = buildRowWhereClause(
      "postgres",
      ["kind", "raw_json", "payload", "note"],
      ["click", { a: 1 }, "<BINARY 12 bytes>", null],
      pgStruct,
    );
    expect(pgWhere).toEqual({
      clause: `"kind" = 'click' AND "note" IS NULL`,
      usedPrimaryKey: false,
      pkColumns: [],
      skippedColumns: ["raw_json", "payload"],
    });

    const mysqlUpdate = buildTableUpdateSql(
      "mysql",
      "demo",
      "events",
      [{ column: "kind", value: "view", isNull: false }],
      "`kind` = 'click' AND `note` IS NULL",
      false,
    );
    expect(mysqlUpdate).toBe(
      "UPDATE `demo`.`events` SET `kind` = 'view' WHERE `kind` = 'click' AND `note` IS NULL LIMIT 1;",
    );

    const mysqlDelete = buildTableDeleteSql(
      "mysql",
      "demo",
      "events",
      "`kind` = 'click'",
      false,
    );
    expect(mysqlDelete).toBe("DELETE FROM `demo`.`events` WHERE `kind` = 'click' LIMIT 1;");

    // 严禁生成无 WHERE 或无变更语句
    expect(buildTableUpdateSql("mysql", "demo", "events", [], "`id` = 1", true)).toBeNull();
    expect(
      buildTableUpdateSql("mysql", "demo", "events", [{ column: "a", value: "1", isNull: false }], "", true),
    ).toBeNull();
    expect(buildTableDeleteSql("postgres", "app", "events", "   ", true)).toBeNull();

    // 单元格草稿转换保留对象格式化与 NULL 区分
    expect(rowCellToEditorDraft(null)).toEqual({ value: "", isNull: true });
    expect(rowCellToEditorDraft({ a: 1 })).toEqual({
      value: '{\n  "a": 1\n}',
      isNull: false,
    });
    expect(rowCellToInlineDraft({ a: 1 })).toEqual({ value: '{"a":1}', isNull: false });
    expect(isCellDraftEqual({ value: "", isNull: true }, { value: "x", isNull: true })).toBe(true);
    expect(isCellDraftEqual({ value: "", isNull: false }, { value: "", isNull: true })).toBe(false);
  });

  it("支持多行行内修改合并为逐行 UPDATE，并支持多条行内新增记录生成 INSERT 计划", () => {
    const structure: DbTableStructure = {
      database: "temporal",
      table: "cluster_membership",
      columns: [
        mkCol({ name: "membership_partition", dataType: "integer", isPrimaryKey: true, nullable: false }),
        mkCol({ name: "host_id", dataType: "bytea", isPrimaryKey: true, nullable: false }),
        mkCol({ name: "rpc_address", dataType: "character varying(128)", nullable: false }),
        mkCol({ name: "rpc_port", dataType: "smallint", nullable: false }),
        mkCol({ name: "role", dataType: "smallint", nullable: false }),
      ],
      ddl: null,
    };

    const rows = [
      [0, "<BINARY 16 bytes>", "172.18.0.2", 6934, 2],
      [0, "<BINARY 16 bytes>", "172.18.0.2", 6935, 3],
    ];
    const cols = ["membership_partition", "host_id", "rpc_address", "rpc_port", "role"];

    // 主键包含 bytea 占位列时自动回落全列安全定位，且同行多列修改合并为单条 UPDATE
    const plan = buildBatchRowUpdateStatements(
      "postgres",
      "temporal",
      "cluster_membership",
      cols,
      rows,
      {
        0: {
          rpc_port: { value: "6999", isNull: false },
          role: { value: "5", isNull: false },
        },
        1: {
          rpc_address: { value: "10.0.0.8", isNull: false },
        },
      },
      structure,
    );
    expect(plan.errors).toEqual([]);
    expect(plan.totalChanges).toBe(3);
    expect(plan.hasNonPkFallback).toBe(true);
    expect(plan.items).toHaveLength(2);
    expect(plan.items[0].sql).toBe(
      `UPDATE "cluster_membership" SET "rpc_port" = 6999, "role" = 5 WHERE "membership_partition" = 0 AND "rpc_address" = '172.18.0.2' AND "rpc_port" = 6934 AND "role" = 2;`,
    );
    expect(plan.items[1].sql).toBe(
      `UPDATE "cluster_membership" SET "rpc_address" = '10.0.0.8' WHERE "membership_partition" = 0 AND "rpc_address" = '172.18.0.2' AND "rpc_port" = 6935 AND "role" = 3;`,
    );

    // 批量行内新增记录生成 INSERT 计划
    const pgUsersStruct: DbTableStructure = {
      database: "app",
      table: "users",
      columns: [
        mkCol({ name: "id", dataType: "bigint", isPrimaryKey: true, defaultValue: "nextval('users_id_seq')" }),
        mkCol({ name: "name", dataType: "varchar(64)", nullable: false }),
        mkCol({ name: "note", dataType: "text", nullable: true }),
      ],
      ddl: null,
    };
    const inserts = buildBatchRowInsertStatements(
      "postgres",
      "app",
      "users",
      ["id", "name", "note"],
      [
        {
          tempId: "new-1",
          fields: {
            id: { value: "", isNull: false, useDefault: true },
            name: { value: "alice", isNull: false, useDefault: false },
            note: { value: "", isNull: true, useDefault: false },
          },
        },
        {
          tempId: "new-2",
          fields: {
            id: { value: "99", isNull: false, useDefault: false },
            name: { value: "bob", isNull: false, useDefault: false },
            note: { value: "vip", isNull: false, useDefault: false },
          },
        },
      ],
      pgUsersStruct,
    );
    expect(inserts.map((x) => x.sql)).toEqual([
      `INSERT INTO "users" ("name", "note") VALUES ('alice', NULL);`,
      `INSERT INTO "users" ("id", "name", "note") VALUES (99, 'bob', 'vip');`,
    ]);
  });
});

describe("DevWorkbench CodeMirror Schema 合并全库列目录", () => {
  const mkCol = (overrides: Partial<DbColumnMeta> & { name: string }): DbColumnMeta => ({
    dataType: "TEXT",
    nullable: true,
    isPrimaryKey: false,
    defaultValue: null,
    extra: null,
    comment: null,
    ...overrides,
  });

  const schema: DbSchemaTree = {
    databases: [
      {
        name: "main",
        tables: [
          { name: "users", tableType: "TABLE", rowEstimate: null, comment: null },
          { name: "orders", tableType: "TABLE", rowEstimate: null, comment: null },
        ],
      },
      {
        name: "analytics",
        tables: [{ name: "events", tableType: "VIEW", rowEstimate: null, comment: null }],
      },
    ],
  };

  it("未打开的表也能通过批量列目录补全字段并携带类型提示", () => {
    const ns = buildCmSchema(
      schema,
      [],
      "main",
      {
        main: {
          users: [mkCol({ name: "id", dataType: "INTEGER" })],
          orders: [
            mkCol({ name: "order_id", dataType: "BIGINT", isPrimaryKey: true }),
            mkCol({ name: "amount", dataType: "DECIMAL(10,2)", comment: "金额" }),
          ],
        },
        analytics: { events: [mkCol({ name: "event_type", dataType: "VARCHAR(32)" })] },
      },
    );

    const root = ns as Record<
      string,
      Record<string, { label: string; detail?: string; info?: string }[]>
    >;
    const main = root.main;
    expect(main.orders.map((c) => c.label)).toEqual(["order_id", "amount"]);
    expect(main.orders[1].detail).toBe("DECIMAL(10,2)");
    expect(main.orders[1].info).toContain("注释: 金额");
    expect(main.orders[0].info).toContain("主键 PK");
    expect(root.orders).toEqual(main.orders);
    expect(root.users).toEqual(main.users);
    expect(root.events).toBeUndefined();
    expect(root.analytics.events.map((c) => c.label)).toEqual(["event_type"]);
  });

  it("已打开表结构优先，并合并批量列目录中新增字段", () => {
    const tabs = [
      {
        id: "t-users",
        kind: "table" as const,
        title: "users",
        database: "main",
        tableName: "users",
        whereClause: "",
        orderByClause: "",
        page: 1,
        pageSize: 100,
        viewMode: "data" as const,
        result: null,
        structure: {
          database: "main",
          table: "users",
          columns: [mkCol({ name: "id", dataType: "INTEGER", isPrimaryKey: true })],
          ddl: null,
        },
        loading: false,
        loadingStructure: false,
        lastSql: "",
      },
    ];
    const ns = buildCmSchema(schema, tabs, "main", {
      main: {
        users: [
          mkCol({ name: "id", dataType: "TEXT" }),
          mkCol({ name: "email", dataType: "VARCHAR(255)" }),
        ],
      },
    });
    const root = ns as Record<string, Record<string, { label: string; detail?: string }[]>>;
    const main = root.main;
    expect(main.users.map((c) => c.label)).toEqual(["id", "email"]);
    expect(main.users[0].detail).toBe("INTEGER");
    expect(main.users[1].detail).toBe("VARCHAR(255)");
    expect(main.orders).toEqual([]);
  });
});
