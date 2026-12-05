"use client";

import React from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
} from "lucide-react";
import type { UserProfile } from "@/lib/types";

export function Card({
  title,
  subtitle,
  action,
  children,
  className = "",
}: {
  title?: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`rounded-2xl border border-white/10 bg-slate-900/65 backdrop-blur-md p-5 shadow-xl shadow-black/25 ${className}`}
    >
      {(title || action) && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            {title && <h2 className="text-base font-semibold text-white">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-slate-400">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
      <div>
        <h1 className="text-xl font-bold tracking-tight text-white">{title}</h1>
        {description && <p className="mt-0.5 text-xs text-slate-400">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function RolePills({ user }: { user: UserProfile }) {
  const pills: Array<{ label: string; cls: string }> = [];
  if (user.is_owner === 1) pills.push({ label: "Owner", cls: "bg-amber-500/20 text-amber-300 border-amber-400/30" });
  if (user.is_super_admin === 1) pills.push({ label: "Super Admin", cls: "bg-rose-500/20 text-rose-300 border-rose-400/30" });
  if (user.is_admin === 1) pills.push({ label: "Admin", cls: "bg-purple-500/20 text-purple-300 border-purple-400/30" });
  if (user.is_mod === 1) pills.push({ label: "Moderator", cls: "bg-emerald-500/20 text-emerald-300 border-emerald-400/30" });
  if (user.is_app_owner === 1) pills.push({ label: "Developer", cls: "bg-sky-500/20 text-sky-300 border-sky-400/30" });
  if (pills.length === 0) pills.push({ label: "User", cls: "bg-slate-700/60 text-slate-300 border-slate-600/50" });

  return (
    <div className="flex flex-wrap gap-1.5">
      {pills.map((p) => (
        <span
          key={p.label}
          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${p.cls}`}
        >
          {p.label}
        </span>
      ))}
    </div>
  );
}

export function CopyBox({ label, value }: { label?: string; value: string }) {
  const [copied, setCopied] = React.useState(false);

  const onCopy = async () => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="rounded-xl border border-white/10 bg-slate-950/80 p-3">
      {label && <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-slate-400">{label}</div>}
      <div className="flex items-center justify-between gap-2">
        <code className="overflow-x-auto text-xs text-emerald-300">{value}</code>
        <button
          type="button"
          onClick={onCopy}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-slate-200 hover:bg-white/10"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

export function SecretTokenField({
  label = "X-Api-Token",
  token,
  fallbackPreview,
}: {
  label?: string;
  token?: string;
  fallbackPreview?: string;
}) {
  const [visible, setVisible] = React.useState(false);
  const [copied, setCopied] = React.useState(false);

  const hasFull = Boolean(token && token.trim());
  const masked = hasFull
    ? `${token!.slice(0, 10)}${"•".repeat(Math.max(12, Math.min(24, token!.length - 10)))}`
    : fallbackPreview || "Rotate token to generate a key";

  const onCopy = async () => {
    if (!hasFull) return;
    await navigator.clipboard.writeText(token!);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="rounded-xl border border-white/10 bg-slate-950/85 p-3">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">{label}</span>
        {!hasFull && (
          <span className="text-[10px] text-amber-300/80">Preview only — rotate to view full key</span>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <code className="min-w-0 flex-1 overflow-x-auto font-mono text-xs text-emerald-300">
          {visible && hasFull ? token : masked}
        </code>
        {hasFull && (
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setVisible((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-slate-200 hover:bg-white/10"
            >
              {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              {visible ? "Hide" : "Show"}
            </button>
            <button
              type="button"
              onClick={onCopy}
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-slate-200 hover:bg-white/10"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function PaginationBar({
  page,
  limit,
  total,
  onPageChange,
  onLimitChange,
}: {
  page: number;
  limit: number;
  total: number;
  onPageChange: (nextPage: number) => void;
  onLimitChange?: (nextLimit: number) => void;
}) {
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, limit)));
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3 text-xs text-slate-400">
      <div>
        Showing page <span className="font-semibold text-white">{page}</span> of{" "}
        <span className="font-semibold text-white">{totalPages}</span> ({total.toLocaleString()} total)
      </div>
      <div className="flex items-center gap-2">
        {onLimitChange && (
          <select
            value={limit}
            onChange={(e) => onLimitChange(Number(e.target.value))}
            className="rounded-lg border border-white/10 bg-slate-950 px-2 py-1 text-xs text-white"
          >
            {[10, 20, 50, 100].map((n) => (
              <option key={n} value={n}>
                {n} / page
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-slate-200 hover:bg-white/10 disabled:opacity-40"
        >
          <ChevronLeft className="h-3.5 w-3.5" /> Prev
        </button>
        <button
          type="button"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
          className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-slate-200 hover:bg-white/10 disabled:opacity-40"
        >
          Next <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

export function BannerMessage({
  type,
  message,
  onClose,
}: {
  type: "error" | "success";
  message: string;
  onClose?: () => void;
}) {
  if (!message) return null;
  const isErr = type === "error";
  return (
    <div
      className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
        isErr
          ? "border-rose-500/35 bg-rose-500/10 text-rose-200"
          : "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
      }`}
    >
      <div className="flex items-center gap-2.5">
        {isErr ? (
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
        ) : (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
        )}
        <span>{message}</span>
      </div>
      {onClose && (
        <button type="button" onClick={onClose} className="text-xs opacity-70 hover:opacity-100">
          Dismiss
        </button>
      )}
    </div>
  );
}

export function InputField({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  required = false,
}: {
  label: string;
  value: string;
  onChange: (val: string) => void;
  placeholder?: string;
  type?: string;
  required?: boolean;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-medium text-slate-300">{label}</span>
      <input
        type={type}
        required={required}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-xl border border-white/10 bg-slate-950/75 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-indigo-400 focus:outline-none"
      />
    </label>
  );
}
