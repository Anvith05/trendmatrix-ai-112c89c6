// PostgREST caps every response at 1,000 rows by default (db.max_rows), so any
// query that can exceed that must be paged explicitly. This helper drives a
// supabase-js query builder through `.range()` pages until exhaustion.

export async function selectAllPages<T = any>(
  build: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: { message: string } | null }>,
  pageSize = 1000,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < pageSize) return out;
  }
}
