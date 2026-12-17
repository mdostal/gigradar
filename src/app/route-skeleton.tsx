/** Shared loading state for the slower routes: the page's shape, shimmering, with a spoken status. */
export function RouteSkeleton({ title, rows = 4 }: { title: string; rows?: number }) {
  return (
    <main className="mx-auto max-w-6xl p-4 sm:p-6" aria-busy="true">
      <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">{title}</h1>
      <p role="status" className="sr-only">
        Loading {title}…
      </p>
      <div className="skeleton mt-3 h-4 w-72 max-w-full" aria-hidden="true" />
      <div className="mt-6 flex flex-col gap-3" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="skeleton h-20" style={{ animationDelay: `${i * 90}ms` }} />
        ))}
      </div>
    </main>
  );
}
