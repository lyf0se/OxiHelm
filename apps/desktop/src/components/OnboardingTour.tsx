import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Sparkles, X } from "lucide-react";
import { ModalBackdrop } from "./ModalBackdrop";
import { Button, IconButton } from "./ui";

export const TOUR_STORAGE_KEY = "oxihelm.tourDone";

interface TourStep {
  title: string;
  description: string;
  hint: string;
}

const TOUR_STEPS: TourStep[] = [
  {
    title: "欢迎使用 OxiHelm",
    description: "开源、本地优先的跨平台开发、运维与测试工作台，所有连接凭证均在本地加密保存。",
    hint: "无云端订阅、无连接数限制、零遥测上报",
  },
  {
    title: "统一管理加密连接",
    description:
      "在首页左侧点击「新建」即可添加 MySQL、PostgreSQL、SQLite、Redis、SSH 或 HTTP 环境，也支持通过 URI 一键导入。",
    hint: "双击任意连接可直接跳转对应工作台",
  },
  {
    title: "一站式多模块切换",
    description:
      "通过导航栏在开发、运维、测试、软件服务、工具箱与设置之间快速切换；随时按 Ctrl+K 可全局搜索跳转。",
    hint: "在「设置 → 外观主题」可切换顶部或侧边导航",
  },
  {
    title: "AI 安全助手与确认护栏",
    description:
      "支持自带 Key 接入 DeepSeek、OpenAI、通义千问或本地 Ollama。所有非只读操作与生产变更都会在本地弹窗确认。",
    hint: "点击右上角「AI 助手」可在任意页面唤起侧栏抽屉",
  },
  {
    title: "外观与编辑器偏好",
    description:
      "可自由切换亮色/暗色/跟随系统、12 种强调色色卡与 SQL 编辑器字号、行号及格式化风格。",
    hint: "后续可随时在「设置 → 常规与托盘」重新打开引导",
  },
];

interface OnboardingTourProps {
  open: boolean;
  onClose: () => void;
}

/**
 * 分步新手引导弹窗：按 Esc 或点击外部可随时退出。
 */
export function OnboardingTour({ open, onClose }: OnboardingTourProps) {
  const [stepIndex, setStepIndex] = useState(0);

  useEffect(() => {
    if (open) setStepIndex(0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const current = TOUR_STEPS[stepIndex] ?? TOUR_STEPS[0];
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === TOUR_STEPS.length - 1;

  return (
    <ModalBackdrop
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]"
      onClose={onClose}
    >
      <div
        role="dialog"
        aria-label="新手引导"
        onClick={(e) => e.stopPropagation()}
        className="oxi-shadow-popover w-full max-w-[400px] rounded-2xl border border-slate-800 bg-surface p-5"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <Sparkles className="h-4 w-4" />
            </span>
            <div>
              <div className="text-ui-base font-bold text-slate-100">{current.title}</div>
              <div className="font-mono text-2xs font-medium tabular-nums text-slate-500">
                {stepIndex + 1} / {TOUR_STEPS.length}
              </div>
            </div>
          </div>
          <IconButton aria-label="关闭新手引导" size="sm" onClick={onClose}>
            <X className="h-4 w-4" />
          </IconButton>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-slate-300">{current.description}</p>
        <div className="mt-3 rounded-xl border border-slate-800 bg-elevated/55 px-3 py-2 text-2xs text-slate-400">
          {current.hint}
        </div>

        <div className="mt-4 flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            {TOUR_STEPS.map((_, idx) => (
              <span
                key={idx}
                className={`h-1.5 rounded-full transition-[width,background-color] duration-200 ${
                  idx === stepIndex ? "w-5 bg-accent" : "w-1.5 bg-slate-700"
                }`}
              />
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            {!isFirst && (
              <Button
                variant="secondary"
                size="xs"
                icon={<ArrowLeft className="h-3 w-3" />}
                onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              >
                上一步
              </Button>
            )}
            {isLast ? (
              <Button variant="primary" size="xs" onClick={onClose}>
                完成
              </Button>
            ) : (
              <Button
                variant="primary"
                size="xs"
                onClick={() => setStepIndex((i) => Math.min(TOUR_STEPS.length - 1, i + 1))}
              >
                <span>下一步</span>
                <ArrowRight className="h-3 w-3" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
