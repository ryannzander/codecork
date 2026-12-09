import type { ButtonHTMLAttributes } from "react";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "solid" | "ghost" };

export function Button({ variant = "solid", className = "", ...props }: Props) {
  const base = "rounded-md px-4 py-2 text-sm font-medium transition-colors";
  const look =
    variant === "solid"
      ? "bg-slate-900 text-white hover:bg-slate-700"
      : "text-slate-700 hover:bg-slate-100";
  return <button className={`${base} ${look} ${className}`} {...props} />;
}
