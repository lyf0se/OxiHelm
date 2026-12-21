import { useState } from "react";
import { Copy, RefreshCw } from "lucide-react";
import {
  ADDRESS_COUNTRIES,
  generateRandomAddress,
  type AddressCountryCode,
  type GeneratedAddressRecord,
} from "../../lib/addressGen";

interface AddressGenPanelProps {
  onNotify: (msg: string) => void;
}

/**
 * 纯离线随机地址生成器面板（10 个国家/地区，含合规提示、全部复制与单项复制）。
 */
export function AddressGenPanel({ onNotify }: AddressGenPanelProps) {
  const [country, setCountry] = useState<AddressCountryCode>("us");
  const [record, setRecord] = useState<GeneratedAddressRecord>(() => generateRandomAddress("us"));

  const regenerate = (nextCountry?: AddressCountryCode) => {
    const target = nextCountry ?? country;
    setRecord(generateRandomAddress(target));
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`已复制${label}`);
    } catch {
      onNotify("复制失败，请手动复制");
    }
  };

  const copyAll = () => {
    const lines = [
      `国家/地区：${record.countryName}`,
      ...record.basicFields.map((f) => `${f.label}：${f.value}`),
      ...record.addressFields.map((f) => `${f.label}：${f.value}`),
    ];
    void copyText(lines.join("\n"), "全部测试资料");
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-100">地址生成器</h2>
      </div>

      {/* 合规用途提示条 */}
      <div className="rounded-xl border border-slate-800 bg-panel px-4 py-2.5 text-sm text-slate-400">
        该地址生成器的目的只是为了大家学习、了解各国地址格式与表单测试，请不要用于非法用途（所有数据均为纯离线随机生成）。
      </div>

      {/* 工具操作栏 */}
      <div className="flex flex-wrap items-center gap-2.5">
        <select
          aria-label="选择国家或地区"
          value={country}
          onChange={(e) => {
            const next = e.target.value as AddressCountryCode;
            setCountry(next);
            regenerate(next);
          }}
          className="min-w-44 rounded-lg border border-slate-700 bg-surface px-3 py-2 text-sm font-medium text-slate-100 outline-none focus:border-accent"
        >
          {ADDRESS_COUNTRIES.map((item) => (
            <option key={item.code} value={item.code}>
              {item.label}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={() => regenerate()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg hover:bg-accent-hover"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          随机
        </button>

        <button
          type="button"
          onClick={copyAll}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-surface px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-elevated"
        >
          <Copy className="h-3.5 w-3.5" />
          复制全部
        </button>
      </div>

      {/* 左右双卡：基本资料 / 地址 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface">
          <div className="border-b border-slate-800 px-5 py-3 text-base font-bold text-slate-100">
            基本资料
          </div>
          <div className="divide-y divide-slate-800/70">
            {record.basicFields.map((field) => (
              <div
                key={field.label}
                className="flex items-center gap-3 px-5 py-3 text-sm"
              >
                <span className="w-20 shrink-0 text-slate-500">{field.label}</span>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="truncate font-semibold text-slate-100">{field.value}</span>
                  <button
                    type="button"
                    onClick={() => void copyText(field.value, field.label)}
                    className="shrink-0 text-xs font-medium text-slate-400 hover:text-accent"
                  >
                    复制
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="overflow-hidden rounded-2xl border border-slate-800 bg-surface">
          <div className="border-b border-slate-800 px-5 py-3 text-base font-bold text-slate-100">
            地址
          </div>
          <div className="divide-y divide-slate-800/70">
            {record.addressFields.map((field) => (
              <div
                key={field.label}
                className="flex items-center gap-3 px-5 py-3 text-sm"
              >
                <span className="w-20 shrink-0 text-slate-500">{field.label}</span>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="truncate font-semibold text-slate-100">{field.value}</span>
                  <button
                    type="button"
                    onClick={() => void copyText(field.value, field.label)}
                    className="shrink-0 text-xs font-medium text-slate-400 hover:text-accent"
                  >
                    复制
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
