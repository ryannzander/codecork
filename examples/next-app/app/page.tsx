import { Button } from "@/components/ui/button";
import { Counter } from "@/components/counter";

const features = [
  { title: "Circle it", body: "Hold Alt and draw around anything on the page." },
  { title: "Say it", body: "Type the change. Enter sends it." },
  { title: "Watch it", body: "The edit lands in your editor and the preview." },
];

export default function Home() {
  return (
    <main className="mx-auto max-w-3xl px-6 py-16">
      <h1 className="text-4xl font-bold tracking-tight">Edit what you see</h1>
      <p className="mt-4 text-lg text-slate-600">
        A small page for trying circle-to-edit on a real Next.js app.
      </p>
      <div className="mt-8 flex gap-3">
        <Button>Get started</Button>
        <Button variant="ghost">Read the docs</Button>
      </div>
      <ul className="mt-12 grid gap-4 sm:grid-cols-3">
        {features.map((f) => (
          <li key={f.title} className="rounded-lg border border-slate-200 p-4">
            <h2 className="font-semibold">{f.title}</h2>
            <p className="mt-1 text-sm text-slate-600">{f.body}</p>
          </li>
        ))}
      </ul>
      <Counter />
    </main>
  );
}
