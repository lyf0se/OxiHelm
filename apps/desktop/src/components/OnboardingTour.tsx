import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Sparkles, X } from "lucide-react";
import { ModalBackdrop } from "./ModalBackdrop";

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
    description: "在首页左侧点击「新建」即可添加 MySQL、PostgreSQL、SQLite、Redis、SSH 或 HTTP 环境，也支持通过 URI 一键导入。",
    hint: "双击任意连接可直接跳转对应工作台",
  },
  {
    title: "一站式多模块切换",
    description: "通过导航栏在开发、运维、测试、软件服务、工具箱与设置之间快速切换；随时按 Ctrl+K 可全局搜索跳转。",
    hint: "在「设置 → 外观主题」可切换顶部或侧边导航",
  },
  {
    title: "AI 安全助手与确认护栏",
    description: "支持自带 Key 接入 DeepSeek、OpenAI、通义千问或本地 Ollama。所有非只读操作与生产变更都会在本地弹窗确认。",
    hint: "点击右上角「AI 助手」可在任意页面唤起侧栏抽屉",
  },
  {
    title: "外观与编辑器偏好",
    description: "可自由切换亮色/暗色/跟随系统、11 种强调色色卡与 SQL 编辑器字号、行号及格式化风格。",
    hint: "后续可随时在「设置 → 常规与托盘」重新打开引导",
  },
];

interface OnboardingTourProps {
  open: boolean;
  onClose: () => void;
}

/**
 * 非阻塞式分步新手引导卡片：位于右下角悬浮展示，不锁死背景操作。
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-[1px]"
      onClose={onClose}
    >
      <div
        role="dialog"
        aria-label="新手引导"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[380px] rounded-2xl border border-slate-800 bg-surface p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <Sparkles className="h-4 w-4" />
            </span>
            <div>
              <div className="text-sm font-bold text-slate-100">{current.title}</div>
              <div className="text-[10px] font-medium text-slate-500">
                {stepIndex + 1} / {TOUR_STEPS.length}
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭新手引导"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 transition hover:bg-elevated hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-slate-300">{current.description}</p>
        <div className="mt-2.5 rounded-lg border border-slate-800 bg-elevated/50 px-2.5 py-1.5 text-[11px] text-slate-400">
          {current.hint}
        </div>

        <div className="mt-4 flex items-center justify-between">
          <div className="flex items-center gap-1">
            {TOUR_STEPS.map((_, idx) => (
              <span
                key={idx}
                className={`h-1.5 rounded-full transition-all ${
                  idx === stepIndex ? "w-4 bg-accent" : "w-1.5 bg-slate-700"
                }`}
              />
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            {!isFirst && (
              <button
                type="button"
                onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-panel px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-elevated"
              >
                <ArrowLeft className="h-3 w-3" />
                上一步
              </button>
            )}
            {isLast ? (
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                完成
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setStepIndex((i) => Math.min(TOUR_STEPS.length - 1, i + 1))}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                下一步
                <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
