import { describe, expect, it } from "vitest";
import {
  buildMongoBulkRiskSql,
  buildMongoCollectionRiskSql,
  buildMongoRestoreRiskSql,
  validateBulkDocumentsJson,
  validateNonEmptyObjectJson,
  validateUpdateOperatorJson,
} from "./mongoCrudUi";

describe("MongoDB 集合 / 批量 CRUD / BSON 恢复纯函数", () => {
  it("集合管理风控伪 SQL 覆盖 create / drop / rename 与覆盖目标", () => {
    expect(buildMongoCollectionRiskSql("create", " shop ", " orders ")).toBe(
      "CREATE TABLE shop.orders (doc TEXT)",
    );
    expect(buildMongoCollectionRiskSql("drop", "shop", "orders")).toBe("DROP TABLE shop.orders");
    expect(
      buildMongoCollectionRiskSql("rename", "shop", "orders", { newName: "orders_old" }),
    ).toBe("ALTER TABLE shop.orders RENAME TO shop.orders_old");
    expect(
      buildMongoCollectionRiskSql("rename", "shop", "orders", {
        newName: "orders_old",
        dropTarget: true,
      }),
    ).toBe("DROP TABLE shop.orders_old\nALTER TABLE shop.orders RENAME TO shop.orders_old");
  });

  it("批量操作风控伪 SQL 按筛选条件决定是否带 WHERE", () => {
    expect(buildMongoBulkRiskSql("insert", "shop", "orders")).toBe(
      "INSERT INTO shop.orders (doc) VALUES ('mongo_document')",
    );
    expect(buildMongoBulkRiskSql("update", "shop", "orders", '{"status":"pending"}')).toContain(
      "WHERE _id = 'filter'",
    );
    expect(buildMongoBulkRiskSql("update", "shop", "orders", "{}")).toBe(
      "UPDATE shop.orders SET doc = 'mongo_doc'",
    );
    expect(buildMongoBulkRiskSql("delete", "shop", "orders", '{"_id": 1}')).toContain("WHERE");
    expect(buildMongoBulkRiskSql("delete", "shop", "orders", "")).toBe(
      "DELETE FROM shop.orders",
    );
  });

  it("BSON 恢复风控伪 SQL 在 dropBefore 时升格为 DROP + INSERT", () => {
    expect(buildMongoRestoreRiskSql("shop", "orders", false)).toBe(
      "INSERT INTO shop.orders (doc) VALUES ('mongo_document')",
    );
    expect(buildMongoRestoreRiskSql("shop", "orders", true)).toBe(
      "DROP TABLE shop.orders\nINSERT INTO shop.orders (doc) VALUES ('mongo_document')",
    );
  });

  it("批量插入 JSON 数组校验拒绝空数组、非数组与非对象元素", () => {
    expect(validateBulkDocumentsJson('[{"a":1},{"b":2}]').ok).toBe(true);
    expect(validateBulkDocumentsJson("[]").ok).toBe(false);
    expect(validateBulkDocumentsJson('{"a":1}').ok).toBe(false);
    expect(validateBulkDocumentsJson("[1,2]").ok).toBe(false);
    expect(validateBulkDocumentsJson("[null]").ok).toBe(false);
    expect(validateBulkDocumentsJson("not json").ok).toBe(false);
    expect(validateBulkDocumentsJson("").ok).toBe(false);
  });

  it("非空对象 / 更新操作符校验阻断全集合无条件写入", () => {
    expect(validateNonEmptyObjectJson('{"_id": 1}', "筛选条件").ok).toBe(true);
    expect(validateNonEmptyObjectJson("{}", "筛选条件").ok).toBe(false);
    expect(validateNonEmptyObjectJson("[]", "筛选条件").ok).toBe(false);
    expect(validateNonEmptyObjectJson("", "筛选条件").ok).toBe(false);
    expect(validateUpdateOperatorJson('{"$set": {"status": "done"}}').ok).toBe(true);
    const replace = validateUpdateOperatorJson('{"status": "done"}');
    expect(replace.ok).toBe(false);
    expect(replace.error).toContain("更新操作符");
    expect(validateUpdateOperatorJson("{}").ok).toBe(false);
  });
});
