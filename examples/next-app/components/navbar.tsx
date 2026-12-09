import Link from "next/link";

export function Navbar() {
  return (
    <nav className="flex items-center justify-between border-b border-slate-200 px-6 py-3">
      <Link href="/" className="font-semibold text-brand">
        CodeCork
      </Link>
      <div className="flex gap-4 text-sm text-slate-600">
        <Link href="/">Home</Link>
        <Link href="/about">About</Link>
      </div>
    </nav>
  );
}
