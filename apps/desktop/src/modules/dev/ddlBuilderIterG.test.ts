import { describe, expect, it } from "vitest";
import {
  buildAlterTableDdl,
  buildCreateTableDdl,
  buildForeignKeyDdl,
  hasBlockingDdlWarning,
  structureToDesignerDraft,
} from "./ddlBuilder";
import { buildPartitionTableClause } from "./ddlBuilderPartition";
import { buildDropTriggerSql, partitionStrategiesFor, supportsTriggerDrop } from "./triggerUi";
import type { DesignerColumnDraft, DesignerIndexDraft, DesignerPartitionDraft } from "./ddlBuilder";

const columns: DesignerColumnDraft[] = [
  { id: "1", name: "id", dataType: "BIGINT", nullable: false, isPrimaryKey: true, autoIncrement: true, defaultValue: "", comment: "" },
  { id: "2", name: "tenant_id", dataType: "BIGINT", nullable: false, isPrimaryKey: false, autoIncrement: false, defaultValue: "", comment: "" },
  { id: "3", name: "status", dataType: "VARCHAR(32)", nullable: true, isPrimaryKey: false, autoIncrement: false, defaultValue: "", comment: "" },
];

const index = (patch: Partial<DesignerIndexDraft> = {}): DesignerIndexDraft => ({
  id: "i1",
  name: "idx_orders_status",
  columns: ["status"],
  isUnique: false,
  includeColumns: [],
  filter: "",
  ...patch,
});

const partition = (patch: Partial<DesignerPartitionDraft> = {}): DesignerPartitionDraft => ({
  enabled: true,
  strategy: "hash",
  column: "tenant_id",
  count: 4,
  definitions: "",
  ...patch,
});

describe("迭代 G 表设计器：索引 INCLUDE / WHERE 过滤 / 分区 / 触发器", () => {
  it("PostgreSQL / SQL Server 生成 INCLUDE 与 WHERE；SQLite 仅支持 WHERE；其余引擎阻断", () => {
    const pg = buildCreateTableDdl("postgres", "app", "orders", columns, [
      index({ includeColumns: ["tenant_id"], filter: "status = 'pending'" }),
    ]);
    expect(hasBlockingDdlWarning(pg.warnings)).toBe(false);
    expect(pg.statements[1]).toBe(
      'CREATE INDEX "idx_orders_status" ON "orders" ("status") INCLUDE ("tenant_id") WHERE status = \'pending\';',
    );

    const mssql = buildCreateTableDdl("sqlserver", "app", "orders", columns, [
      index({ includeColumns: ["tenant_id"], filter: "[status] IS NOT NULL" }),
    ]);
    expect(mssql.statements[1]).toContain("INCLUDE ([tenant_id]) WHERE [status] IS NOT NULL;");

    const sqlite = buildCreateTableDdl("sqlite", "main", "orders", columns, [
      index({ filter: "status = 'pending'" }),
    ]);
    expect(sqlite.statements[1]).toBe(
      'CREATE INDEX "idx_orders_status" ON "orders" ("status") WHERE status = \'pending\';',
    );

    const sqliteInclude = buildCreateTableDdl("sqlite", "main", "orders", columns, [
      index({ includeColumns: ["tenant_id"] }),
    ]);
    expect(hasBlockingDdlWarning(sqliteInclude.warnings)).toBe(true);
    expect(sqliteInclude.warnings[0]).toContain("INCLUDE");

    const mysqlFilter = buildCreateTableDdl("mysql", "shop", "orders", columns, [
      index({ filter: "status = 'pending'" }),
    ]);
    expect(hasBlockingDdlWarning(mysqlFilter.warnings)).toBe(true);
    expect(mysqlFilter.warnings[0]).toContain("过滤索引");
  });

  it("MySQL / PostgreSQL / Oracle 分区 DDL 生成与不支持策略阻断", () => {
    const mysqlHash = buildCreateTableDdl("mysql", "shop", "orders", columns, [], [], partition());
    expect(mysqlHash.statements[0]).toContain("ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 PARTITION BY HASH (`tenant_id`) PARTITIONS 4;");

    const mysqlRange = buildCreateTableDdl(
      "mysql",
      "shop",
      "orders",
      columns,
      [],
      [],
      partition({ strategy: "range", definitions: "p0 VALUES LESS THAN (100)\np1 VALUES LESS THAN MAXVALUE" }),
    );
    expect(mysqlRange.statements[0]).toContain(
      "PARTITION BY RANGE (`tenant_id`) (PARTITION p0 VALUES LESS THAN (100), PARTITION p1 VALUES LESS THAN MAXVALUE);",
    );

    const mysqlKey = buildCreateTableDdl("mariadb", "shop", "orders", columns, [], [], partition({ strategy: "key", count: 8 }));
    expect(mysqlKey.statements[0]).toContain("PARTITION BY KEY (`tenant_id`) PARTITIONS 8;");

    const pgHash = buildCreateTableDdl("postgres", "app", "orders", columns, [], [], partition({ count: 3 }));
    expect(pgHash.statements[0]).toContain("PARTITION BY HASH (\"tenant_id\");");
    expect(pgHash.statements).toHaveLength(4);
    expect(pgHash.statements[3]).toBe(
      'CREATE TABLE "orders_p2" PARTITION OF "orders" FOR VALUES WITH (MODULUS 3, REMAINDER 2);',
    );

    // PostgreSQL RANGE/LIST 父表不内联 MySQL/Oracle 风格分区定义，也不强制要求 definitions
    const pgRange = buildCreateTableDdl(
      "postgres",
      "app",
      "orders",
      columns,
      [],
      [],
      partition({ strategy: "range", definitions: "p0 VALUES LESS THAN (100)" }),
    );
    expect(pgRange.statements[0]).toContain("PARTITION BY RANGE (\"tenant_id\");");
    expect(pgRange.statements[0]).not.toContain("(PARTITION");
    expect(pgRange.warnings.some((w) => w.includes("手动创建子分区"))).toBe(true);
    expect(hasBlockingDdlWarning(pgRange.warnings)).toBe(false);
    const pgListNoDefs = buildCreateTableDdl(
      "postgres",
      "app",
      "orders",
      columns,
      [],
      [],
      partition({ strategy: "list", definitions: "" }),
    );
    expect(pgListNoDefs.statements[0]).toContain("PARTITION BY LIST (\"tenant_id\");");
    expect(hasBlockingDdlWarning(pgListNoDefs.warnings)).toBe(false);

    const oracleHash = buildCreateTableDdl("oracle", "HR", "ORDERS", columns, [], [], partition({ count: 2 }));
    expect(oracleHash.statements[0]).toContain("PARTITION BY HASH (\"tenant_id\") PARTITIONS 2;");

    const oracleKey = buildCreateTableDdl("oracle", "HR", "ORDERS", columns, [], [], partition({ strategy: "key" }));
    expect(hasBlockingDdlWarning(oracleKey.warnings)).toBe(true);

    const missingDefs = buildCreateTableDdl("mysql", "shop", "orders", columns, [], [], partition({ strategy: "range" }));
    expect(hasBlockingDdlWarning(missingDefs.warnings)).toBe(true);
    expect(missingDefs.warnings[0]).toContain("分区定义");

    const badCount = buildPartitionTableClause("mysql", "shop", "orders", ["id"], partition({ count: 0 }), []);
    expect(badCount.clause).toBe("");
    const warnings: string[] = [];
    buildPartitionTableClause("sqlite", "main", "orders", ["id"], partition(), warnings);
    expect(hasBlockingDdlWarning(warnings)).toBe(true);
    const chWarnings: string[] = [];
    buildPartitionTableClause("clickhouse", "analytics", "orders", ["id"], partition(), chWarnings);
    expect(chWarnings[0]).toContain("ORDER BY");
  });

  it("既有索引带 INCLUDE / WHERE 时编辑草稿保留元数据并在变更时重建索引", () => {
    const structure = {
      database: "app",
      table: "orders",
      columns: [
        { name: "id", dataType: "BIGINT", nullable: false, isPrimaryKey: true },
        { name: "status", dataType: "TEXT", nullable: true, isPrimaryKey: false },
        { name: "tenant_id", dataType: "BIGINT", nullable: true, isPrimaryKey: false },
      ],
      indexes: [
        {
          name: "idx_orders_status",
          columns: ["status"],
          isUnique: false,
          isPrimary: false,
          includeColumns: ["tenant_id"],
          filter: "status = 'pending'",
        },
      ],
      foreignKeys: [],
      ddl: null,
    };
    const draft = structureToDesignerDraft(structure);
    expect(draft.indexes[0].includeColumns).toEqual(["tenant_id"]);
    expect(draft.indexes[0].filter).toBe("status = 'pending'");

    const unchanged = buildAlterTableDdl(
      "postgres",
      "app",
      "orders",
      structure,
      draft.columns,
      draft.indexes,
      [],
    );
    expect(unchanged.statements).toEqual([]);

    const changedIndexes = draft.indexes.map((idx) =>
      idx.id === draft.indexes[0].id
        ? { ...idx, includeColumns: ["tenant_id", "id"], filter: "status = 'done'" }
        : idx,
    );
    const changed = buildAlterTableDdl(
      "postgres",
      "app",
      "orders",
      structure,
      draft.columns,
      changedIndexes,
      [],
    );
    expect(changed.statements).toHaveLength(2);
    expect(changed.statements[0]).toBe('DROP INDEX "idx_orders_status";');
    expect(changed.statements[1]).toBe(
      'CREATE INDEX "idx_orders_status" ON "orders" ("status") INCLUDE ("tenant_id", "id") WHERE status = \'done\';',
    );
  });

  it("Oracle 方言建表 / 修改列 / 加列 / 外键阻断与注释语句", () => {
    const cols: DesignerColumnDraft[] = [
      { id: "1", name: "ID", dataType: "NUMBER(19)", nullable: false, isPrimaryKey: true, autoIncrement: true, defaultValue: "", comment: "主键" },
      { id: "2", name: "NAME", dataType: "VARCHAR2(255)", nullable: true, isPrimaryKey: false, autoIncrement: false, defaultValue: "'x'", comment: "名称" },
    ];
    const out = buildCreateTableDdl("oracle", "", "EMPLOYEES", cols, [], []);
    expect(out.warnings).toEqual([]);
    expect(out.statements[0]).toContain('"ID" NUMBER(19) GENERATED BY DEFAULT AS IDENTITY NOT NULL');
    expect(out.statements[0]).toContain('"NAME" VARCHAR2(255) DEFAULT \'x\'');
    expect(out.statements[1]).toBe("COMMENT ON COLUMN \"EMPLOYEES\".\"ID\" IS '主键';");

    const fk = buildForeignKeyDdl("oracle", "", "EMPLOYEES", {
      id: "f1",
      name: "FK_EMP_DEPT",
      columns: ["DEPT_ID"],
      referencedTable: "DEPT",
      referencedColumns: ["ID"],
      onDelete: "CASCADE",
      onUpdate: "NO ACTION",
    });
    expect(hasBlockingDdlWarning(fk.warnings)).toBe(true);
    expect(fk.warnings[0]).toContain("ON UPDATE");
  });

  it("触发器删除 SQL 与分区策略支持矩阵", () => {
    expect(buildDropTriggerSql("postgres", "public", "orders", "trg_audit")).toBe(
      'DROP TRIGGER "trg_audit" ON "orders";',
    );
    expect(buildDropTriggerSql("mysql", "shop", "orders", "trg_audit")).toBe(
      "DROP TRIGGER `shop`.`trg_audit`;",
    );
    expect(buildDropTriggerSql("mysql", "", "orders", "trg_audit")).toBe(
      "DROP TRIGGER `trg_audit`;",
    );
    expect(buildDropTriggerSql("sqlserver", "app", "orders", "trg_audit")).toBe(
      "DROP TRIGGER [dbo].[trg_audit];",
    );
    expect(buildDropTriggerSql("sqlserver", "app", "sales.orders", "trg_audit")).toBe(
      "DROP TRIGGER [sales].[trg_audit];",
    );
    expect(buildDropTriggerSql("oracle", "HR", "ORDERS", "TRG_AUDIT")).toBe(
      'DROP TRIGGER "HR"."TRG_AUDIT";',
    );
    expect(buildDropTriggerSql("oracle", "", "ORDERS", "TRG_AUDIT")).toBe(
      'DROP TRIGGER "TRG_AUDIT";',
    );
    expect(buildDropTriggerSql("clickhouse", "", "t", "trg")).toBeNull();
    expect(supportsTriggerDrop("sqlite")).toBe(true);
    expect(supportsTriggerDrop("mongodb")).toBe(false);
    expect(partitionStrategiesFor("mysql")).toEqual(["hash", "key", "range", "list"]);
    expect(partitionStrategiesFor("postgres")).toEqual(["hash", "range", "list"]);
    expect(partitionStrategiesFor("oracle")).toEqual(["hash", "range", "list"]);
    expect(partitionStrategiesFor("sqlserver")).toEqual([]);
  });

  it("Oracle 修改列仅在可空性变化时输出 NULL/NOT NULL，清空默认值输出 DEFAULT NULL，自增变更阻断", () => {
    const structure = {
      database: "",
      table: "EMP",
      columns: [
        { name: "NAME", dataType: "VARCHAR2(255)", nullable: true, isPrimaryKey: false, defaultValue: "'x'" },
      ],
      indexes: [],
      foreignKeys: [],
      ddl: null,
    };
    const baseCol: DesignerColumnDraft = {
      id: "c1",
      originalName: "NAME",
      name: "NAME",
      dataType: "VARCHAR2(255)",
      nullable: true,
      isPrimaryKey: false,
      autoIncrement: false,
      defaultValue: "'x'",
      comment: "",
    };
    const typeOnly = buildAlterTableDdl("oracle", "", "EMP", structure, [
      { ...baseCol, dataType: "VARCHAR2(100)" },
    ], [], []);
    expect(typeOnly.statements).toEqual(['ALTER TABLE "EMP" MODIFY ("NAME" VARCHAR2(100));']);
    expect(typeOnly.statements[0]).not.toContain("NULL");

    const clearDefault = buildAlterTableDdl("oracle", "", "EMP", structure, [
      { ...baseCol, defaultValue: "" },
    ], [], []);
    expect(clearDefault.statements).toEqual([
      'ALTER TABLE "EMP" MODIFY ("NAME" VARCHAR2(255) DEFAULT NULL);',
    ]);

    const nullableOnly = buildAlterTableDdl("oracle", "", "EMP", structure, [
      { ...baseCol, nullable: false },
    ], [], []);
    expect(nullableOnly.statements).toEqual(['ALTER TABLE "EMP" MODIFY ("NAME" VARCHAR2(255) NOT NULL);']);

    const autoInc = buildAlterTableDdl("oracle", "", "EMP", structure, [
      { ...baseCol, autoIncrement: true },
    ], [], []);
    expect(autoInc.statements).toEqual([]);
    expect(hasBlockingDdlWarning(autoInc.warnings)).toBe(true);
    expect(autoInc.warnings[0]).toContain("IDENTITY");

    const fkBase = {
      id: "f1",
      name: "FK_EMP_DEPT",
      columns: ["DEPT_ID"],
      referencedTable: "DEPT",
      referencedColumns: ["ID"],
      onDelete: "RESTRICT",
      onUpdate: "",
    };
    const restrict = buildForeignKeyDdl("oracle", "", "EMP", fkBase);
    expect(hasBlockingDdlWarning(restrict.warnings)).toBe(true);
    expect(restrict.warnings[0]).toContain("ON DELETE RESTRICT");
    const noAction = buildForeignKeyDdl("oracle", "", "EMP", { ...fkBase, onDelete: "NO ACTION" });
    expect(hasBlockingDdlWarning(noAction.warnings)).toBe(true);
    const cascade = buildForeignKeyDdl("oracle", "", "EMP", { ...fkBase, onDelete: "CASCADE" });
    expect(hasBlockingDdlWarning(cascade.warnings)).toBe(false);
    expect(cascade.statements[0]).toContain("ON DELETE CASCADE");
  });
});
