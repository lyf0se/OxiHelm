import { describe, expect, it } from "vitest";
import { extractTerminalCwd, inferDefaultHomeDir } from "./termCwd";

describe("termCwd 终端工作目录解析器", () => {
  it("优先解析标准 OSC 7 序列并支持 URL 解码与连续切换", () => {
    const out =
      "\x1b]7;file://prod-1/var/log\x07some output\x1b]7;file://prod-1/srv/my%20app/dist/\x1b\\";
    expect(extractTerminalCwd(out)).toBe("/srv/my app/dist");
  });

  it("支持剥离 ANSI 色彩后解析 Ubuntu/Debian 风格提示符并展开波浪号", () => {
    const colored = "\x1b[01;32mubuntu@web-01\x1b[00m:\x1b[01;34m~/deploy/api\x1b[00m$ ";
    expect(extractTerminalCwd(colored, inferDefaultHomeDir("ubuntu"))).toBe(
      "/home/ubuntu/deploy/api",
    );

    const rootPrompt = "root@iZwz9h:/etc/nginx/conf.d# ";
    expect(extractTerminalCwd(rootPrompt, "/root")).toBe("/etc/nginx/conf.d");
  });

  it("支持解析 CentOS/RHEL 方括号提示符并在普通命令输出中返回 null", () => {
    expect(extractTerminalCwd("[root@centos7 /var/www]# ", "/root")).toBe("/var/www");
    expect(extractTerminalCwd("total 48\ndrwxr-xr-x 2 root root 4096 index.html\n")).toBeNull();
  });
});
