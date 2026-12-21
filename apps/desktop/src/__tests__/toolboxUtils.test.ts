import { describe, expect, it } from "vitest";
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  computeLineDiff,
  parseCronExpression,
  removeImageBackgroundPixels,
} from "../lib/toolboxUtils";

describe("toolboxUtils 纯离线算法测试", () => {
  it("Cron 表达式解析：支持 */15 与非法表达式报错，未来 10 次触发严格递增", () => {
    const base = new Date(2026, 11, 21, 21, 50, 0);
    const res = parseCronExpression("*/15 * * * *", 10, base);
    expect(res.fields).toHaveLength(5);
    expect(res.nextRuns).toHaveLength(10);
    expect(res.nextRuns[0].getMinutes()).toBe(0);
    expect(res.nextRuns[1].getMinutes()).toBe(15);
    for (let i = 1; i < res.nextRuns.length; i++) {
      expect(res.nextRuns[i].getTime()).toBeGreaterThan(res.nextRuns[i - 1].getTime());
    }
    expect(() => parseCronExpression("*/15 * *")).toThrow();
    expect(() => parseCronExpression("99 * * * *")).toThrow();
  });

  it("Diff 行级对比：正确计算新增、删除与未变化行统计", () => {
    const summary = computeLineDiff("a\nb\nc", "a\nB\nc\nd");
    expect(summary.unchanged).toBe(2);
    expect(summary.removed).toBe(1);
    expect(summary.added).toBe(2);
    expect(summary.rows.some((r) => r.type === "remove" && r.text === "b")).toBe(true);
    expect(summary.rows.some((r) => r.type === "add" && r.text === "B")).toBe(true);
    expect(summary.rows.some((r) => r.type === "add" && r.text === "d")).toBe(true);
  });

  it("AES-256-GCM 加解密闭环：正确密钥可还原，错误密钥拒绝解密", async () => {
    const secret = "oxihelm-test-key";
    const plain = "敏感配置：db_pass=123456 中文测试";
    const cipher = await aesGcmEncrypt(plain, secret);
    expect(cipher).not.toContain(plain);
    const restored = await aesGcmDecrypt(cipher, secret);
    expect(restored).toBe(plain);
    await expect(aesGcmDecrypt(cipher, "wrong-key")).rejects.toThrow();
  });

  it("边缘 BFS 抠图：移除四周白色背景但保护被黑框包围的内部白色像素", () => {
    // 构造 5x5 像素：最外圈为白色背景，中间 3x3 外环为黑色边界，中心 (2,2) 为白色主体
    const width = 5;
    const height = 5;
    const data = new Uint8ClampedArray(width * height * 4);
    const setPx = (x: number, y: number, r: number, g: number, b: number, a = 255) => {
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    };
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const isBorder = x === 0 || y === 0 || x === 4 || y === 4;
        const isCenter = x === 2 && y === 2;
        if (isBorder || isCenter) {
          setPx(x, y, 255, 255, 255);
        } else {
          setPx(x, y, 0, 0, 0);
        }
      }
    }

    const res = removeImageBackgroundPixels(data, width, height, {
      bgRgb: [255, 255, 255],
      tolerance: 15,
      feather: 0,
      autoCrop: false,
      fillColor: null,
    });
    // 左上角背景像素应被设为透明
    expect(res.pixels[3]).toBe(0);
    // 右下角背景像素应被设为透明
    expect(res.pixels[((4 * width + 4) * 4) + 3]).toBe(0);
    // 中心 (2,2) 白色像素被黑色边界隔离，必须保留不透明
    expect(res.pixels[((2 * width + 2) * 4) + 3]).toBe(255);
  });
});
